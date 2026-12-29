'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { Server, executable } = require('./lsp.cjs');
const clean = (p) =>
  process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
function materialize(folder, f) {
  // Git can contain path names that alias parent paths on another OS.
  if (
    path.isAbsolute(f.path) ||
    f.path
      .split(/[\\/]/)
      .some(
        (s) =>
          !s ||
          s === '.' ||
          s === '..' ||
          /[:\0]/.test(s) ||
          (process.platform === 'win32' &&
            (/[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))),
      )
  )
    throw Error('unsafe path');
  f.local = path.join(folder, f.path);
  fs.mkdirSync(path.dirname(f.local), { recursive: true });
  fs.writeFileSync(f.local, f.text, { flag: 'wx' });
  f.uri = pathToFileURL(f.local).href;
  f.lines = [0];
  for (let i = 0; i < f.text.length; i++) if (f.text[i] === '\n') f.lines.push(i + 1);
  // Convert byte offsets from the snapshot to LSP UTF-16 once per file.
  const positions = [...f.sites, ...f.anchors, ...f.receivers].sort((a, b) => a[0] - b[0]);
  const bytes = Buffer.from(f.text);
  let byte = 0,
    unit = 0;
  for (const entry of positions) {
    unit += bytes.toString('utf8', byte, entry[0]).length;
    byte = entry[0];
    entry[0] = unit;
  }
  f.anchors = new Map(f.anchors);
  f.receivers = new Map(f.receivers.map(([p, id]) => [id, p]));
}
function position(f, offset) {
  let l = 0,
    r = f.lines.length;
  while (l + 1 < r) {
    const m = (l + r) >> 1;
    if (f.lines[m] <= offset) l = m;
    else r = m;
  }
  return { line: l, character: offset - f.lines[l] };
}
function rustOptions(files, packages) {
  const paths = new Map(files.map((f) => [f.path, f]));
  const crates = [],
    packageIds = new Map(),
    origins = [];
  function add(file, name, edition, pkg) {
    if (!file || file.path.endsWith('/build.rs')) return;
    if (!/^[a-zA-Z_]\w*$/.test(name)) name = 'snapshot_' + crates.length;
    origins.push(pkg);
    crates.push({
      root_module: file.local,
      display_name: name,
      edition: ['2015', '2018', '2021', '2024'].includes(edition) ? edition : '2021',
      deps: [],
      cfg: process.platform === 'win32' ? ['windows'] : ['unix'],
      env: {},
      is_workspace_member: true,
    });
  }
  for (const [dir, pkg] of Object.entries(packages)) {
    const lib = paths.get(pkg.lib);
    if (lib) packageIds.set(dir, crates.length);
    add(lib, pkg.name, pkg.edition, dir);
    add(paths.get(path.posix.join(dir, 'src/main.rs')), pkg.name + '_bin', pkg.edition, dir);
  }
  if (!crates.length) {
    for (const entry of files.filter((f) => /(^|\/)(main|lib)\.rs$/.test(f.path)))
      add(entry, 'snapshot_' + crates.length, '2021', null);
    if (!crates.length)
      for (const f of files.slice(0, 128))
        if (f.path !== 'build.rs') add(f, 'unit_' + crates.length, '2021', null);
  }
  for (let index = 0; index < crates.length; index++) {
    const dir = origins[index];
    if (dir === null) continue;
    const pkg = packages[dir],
      deps = { ...pkg.deps };
    if (packageIds.has(dir) && packageIds.get(dir) !== index) deps[pkg.name] = dir;
    for (const [name, target] of Object.entries(deps)) {
      const id = packageIds.get(target);
      if (id !== undefined && id !== index && /^[a-zA-Z_]\w*$/.test(name))
        crates[index].deps.push({ crate: id, name });
    }
  }
  return {
    linkedProjects: crates.length ? [{ crates }] : [],
    checkOnSave: false,
    cargo: { buildScripts: { enable: false }, sysroot: null },
    procMacro: { enable: false },
    diagnostics: { enable: false },
    files: { watcher: 'client' },
    numThreads: 2,
  };
}
// Parse data, never invoke a shell or the executable in a compilation database.
// Reconstruct arguments from a small allow-list with snapshot-local include roots.
function compileCommands(folder, files, configs, root, stats) {
  const known = new Map(files.map((f) => [clean(f.local), f]));
  const remap = (base, x) => {
    if (!x || typeof x !== 'string' || x.includes('\0')) return;
    const rel = path.relative(root, path.resolve(base, x));
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return;
    return path.join(folder, rel);
  };
  const db = new Map();
  for (const [p, source] of Object.entries(configs)) {
    if (path.basename(p) !== 'compile_commands.json') continue;
    let entries;
    try {
      entries = JSON.parse(source);
    } catch {
      stats.ignored++;
      continue;
    }
    if (!Array.isArray(entries)) {
      stats.ignored++;
      continue;
    }
    for (const row of entries) {
      if (!row || typeof row.file !== 'string') {
        stats.ignored++;
        continue;
      }
      const dir = path.resolve(
        root,
        path.dirname(p),
        typeof row.directory === 'string' ? row.directory : '.',
      );
      const target = remap(dir, row.file);
      if (!target || !known.has(clean(target)) || db.has(clean(target))) {
        stats.ignored++;
        continue;
      }
      const args = Array.isArray(row.arguments)
        ? row.arguments
        : typeof row.command === 'string'
          ? (row.command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((t) =>
              t.replace(/["']/g, ''),
            )
          : [];
      if (!args.length || !args.every((a) => typeof a === 'string')) {
        stats.ignored++;
        continue;
      }
      const selected = [];
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (
          /^(-std=(gnu|c)\+\+(98|03|11|14|17|20|23|26|2a|2b|2c)|-f(no-)?(exceptions|rtti))$/.test(a)
        ) {
          selected.push(a);
          continue;
        }
        const flag = /^(-I|-iquote|-isystem|\/I|-D|\/D|-U)(.*)$/.exec(a);
        if (!flag) {
          if (a !== row.file && a !== '-c') stats.ignored++;
          continue;
        }
        const val = flag[2] || args[++i];
        if (!val) {
          stats.ignored++;
          continue;
        }
        if (/^[/-][DU]$/.test(flag[1])) {
          if (/^[A-Za-z_]\w*(=[\w.+-]{1,128})?$/.test(val))
            selected.push('-' + flag[1].slice(1) + val);
          else stats.ignored++;
        } else {
          const include = remap(dir, val);
          if (include && fs.statSync(include, { throwIfNoEntry: false })?.isDirectory())
            selected.push(flag[1] === '/I' ? '-I' : flag[1], include);
          else stats.ignored++;
        }
      }
      db.set(clean(target), selected);
    }
  }
  stats.configured = db.size;
  const rows = files.map((f) => {
    const params = db.get(clean(f.local)) || [];
    return {
      directory: folder,
      file: f.local,
      arguments: ['clang++', '-x', 'c++', '-std=c++20', '-I', folder, ...params, f.local],
    };
  });
  fs.writeFileSync(path.join(folder, 'compile_commands.json'), JSON.stringify(rows), {
    flag: 'wx',
  });
}
function markdown(h) {
  const value = h?.contents;
  return String(value?.value ?? value ?? '');
}
function evidence(rust, hover, receiver, dest, offset) {
  const md = markdown(hover),
    obj = markdown(receiver);
  const blocks = (s) =>
    [...s.matchAll(/\x60{3}(?:rust|cpp|c\+\+)?\s*\n([\s\S]*?)\x60{3}/g)].map((m) => m[1].trim());
  const record = blocks(md).find((x) => !rust || /\bfn\s/.test(x)) || '';
  const fallback = dest.text.slice(offset, offset + 320).split(/[;{\n]/)[0];
  const signature =
    record
      .split('\n')
      .filter((l) => !l.startsWith('//'))
      .join(' ')
      .trim() || fallback;
  const targetLine = dest.text.slice(dest.text.lastIndexOf('\n', offset - 1) + 1, offset);
  const owner = rust
    ? blocks(obj)[0]?.match(/:\s*(.+)$/)?.[1]
    : obj.match(/Type:\s*\x60([^\x60]+)\x60/)?.[1];
  const result = rust
    ? signature.includes('->')
      ? signature.split('->').pop().trim().split(' where ')[0]
      : /\bfn\s/.test(signature)
        ? '()'
        : '?'
    : md.match(/→\s*\x60([^\x60]+)\x60/)?.[1] || '?';
  return {
    signature: signature.slice(0, 320),
    receiver: (owner || '').slice(0, 180),
    result: result.slice(0, 180),
    contract: rust
      ? /\bdyn\s/.test(owner || '') || /\btrait\s/.test(signature)
      : /\b(virtual|override)\b/.test(signature + ' ' + targetLine),
  };
}
function declaration(raw, docs) {
  const locations = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (locations.length !== 1) return;
  const hit = locations[0],
    pos = (hit.targetSelectionRange || hit.range)?.start;
  if (!pos) return;
  const file = docs.get(clean(fileURLToPath(hit.targetUri || hit.uri)));
  if (!file) return;
  const offset = file.lines[pos.line] + pos.character;
  const id = file.anchors.get(offset);
  if (id === undefined) return;
  return { id, file, offset };
}
async function scan(server, file, docs, rust) {
  const found = [],
    imports = [];
  let cursor = 0;
  async function worker() {
    while (cursor < file.sites.length) {
      const [offset, site] = file.sites[cursor++];
      const pos = position(file, offset);
      const def = declaration(await server.lookup('definition', file, pos), docs);
      if (!def) continue;
      const recv = file.receivers.get(site);
      const [h, r] = await Promise.all([
        server.lookup('hover', file, pos),
        recv == null ? null : server.lookup('hover', file, position(file, recv)),
      ]);
      const types = evidence(rust, h, r, def.file, def.offset);
      types.contract = Boolean(types.contract);
      found.push({ site, b: def.id, ...types });
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, file.sites.length) }, worker));
  if (!rust) {
    for (const m of file.text.matchAll(/^\s*#\s*include\s*["<]([^">]+)[">]/gm)) {
      const offset = m.index + m[0].indexOf(m[1]);
      const pos = position(file, offset);
      const result = await server.lookup('definition', file, pos);
      const dest =
        Array.isArray(result) && result.length === 1
          ? docs.get(clean(fileURLToPath(result[0].uri || result[0].targetUri)))
          : null;
      if (dest && dest !== file) imports.push([file.id, pos.line + 1, dest.id]);
    }
  }
  return { found: found.sort((a, b) => a.site - b.site), imports };
}
async function language(input, out, advance, rust) {
  const files = input.files.filter((f) => f.lang === (rust ? 'Rust' : 'C++'));
  if (!files.length) return;
  const name = rust ? 'rust-analyzer' : 'clangd',
    bin = executable(name);
  const stats = {
    name,
    status: 'missing',
    files: 0,
    total: files.length,
    hits: 0,
    configured: 0,
    ignored: 0,
  };
  out.engines.push(stats);
  if (!bin) return;
  const folder = fs.realpathSync.native(
    fs.mkdtempSync(path.join(process.env.SCOPE_SCRATCH, name + '-')),
  );
  if (process.env.SCOPE_ENGINE_DEBUG) console.error('Starting', name);
  let server;
  try {
    for (const f of files) materialize(folder, f);
    const docs = new Map(files.map((f) => [clean(f.local), f]));
    const opts = rust ? rustOptions(files, input.crates) : {};
    if (!rust) compileCommands(folder, files, input.configs, input.sourceRoot, stats);
    const args = rust
      ? []
      : [
          '--enable-config=0',
          '--clang-tidy=0',
          '--background-index=0',
          '--log=error',
          '-j=2',
          '--compile-commands-dir=' + folder,
        ];
    server = new Server(bin, args, folder, opts);
    await server.start(folder, rust);
    const start = Date.now();
    const queue = files
      .slice()
      .sort(
        (a, b) =>
          Number(b.changed) - Number(a.changed) ||
          Number(/\.[hi]/.test(a.path)) - Number(/\.[hi]/.test(b.path)),
      );
    for (const f of queue) {
      if (Date.now() - start > 90000) {
        stats.status = 'budget';
        return;
      }
      if (!f.sites.length && rust) {
        out.checked.push(f.id);
        stats.files++;
        advance();
        continue;
      }
      await server.open(f, rust);
      const { found, imports } = await scan(server, f, docs, rust);
      out.hits.push(...found);
      out.imports.push(...imports);
      out.checked.push(f.id);
      stats.hits += found.length;
      stats.files++;
      advance();
      if (!rust) server.notify('textDocument/didClose', { textDocument: { uri: f.uri } });
    }
    stats.status = 'ok';
  } catch (e) {
    stats.status = 'failed';
    if (process.env.SCOPE_ENGINE_DEBUG) console.error(name, e.message);
  } finally {
    if (server) await server.stop();
    // The Rust owner retries deletion once the LSP process releases file handles.
    try {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
    } catch (e) {
      if (process.env.SCOPE_ENGINE_DEBUG) console.error(name, e.message);
    }
  }
}
exports.analyze = async (input, out, advance) => {
  out.engines = [];
  await language(input, out, advance, true);
  await language(input, out, advance, false);
};

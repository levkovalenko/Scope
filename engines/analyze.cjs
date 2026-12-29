'use strict';
// Consume an immutable snapshot. No project packages, configuration code or language plugins are loaded.
const fs = require('node:fs'),
  path = require('node:path').posix;
const { files, configs, crates, root: sourceRoot } = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = { references: [], hits: [], imports: [], checked: [], errors: 0 };
const native = [],
  py = [],
  web = [];
for (const f of files) {
  if (f.lang === 'Rust' || f.lang === 'C++') {
    native.push(f);
    continue;
  }
  f.path = '/repo/' + f.path;
  // Tree-sitter uses UTF-8 bytes, both language engines address UTF-16 code units.
  const positions = [...f.sites, ...f.anchors].sort((a, b) => a[0] - b[0]);
  let bytes = 0,
    units = 0;
  if (positions.length) {
    const data = Buffer.from(f.text);
    for (const entry of positions) {
      units += data.toString('utf8', bytes, entry[0]).length;
      bytes = entry[0];
      entry[0] = units;
    }
  }
  for (const k of ['anchors', 'sites']) f[k] = new Map(f[k]);
  if (/\.pyi?$/i.test(f.path)) py.push(f);
  else if (!/@flow\b/.test(f.text.slice(0, 2048))) web.push(f);
}
function emit(f, start, b, receiver, signature, result, contract = false) {
  out.hits.push({ site: f.sites.get(start), b, receiver, signature, result, contract });
}
let processed = 0;
function advance() {
  if (++processed <= 32 || processed % 32 === 0) process.stderr.write('files ' + processed + '\n');
}
if (py.length) {
  require('./python.cjs').analyze(py, emit, out, advance);
  for (const f of py) out.checked.push(f.id);
}

function checkWeb() {
  const ts = require('./ts/typescript.js');
  const root = '/repo',
    texts = new Map(),
    byPath = new Map(),
    libs = __dirname + '/ts';
  for (const f of web) {
    texts.set(f.path, f.text);
    byPath.set(f.path, f);
  }
  for (const [name, text] of Object.entries(configs)) texts.set(root + '/' + name, text);
  for (const name of fs.readdirSync(libs))
    if (/^lib\..*d\.ts$/.test(name)) {
      texts.set('/std/' + name, fs.readFileSync(libs + '/' + name, 'utf8'));
    }
  const opts = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: true,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    resolveJsonModule: false,
    types: [],
    allowImportingTsExtensions: true,
    jsx: ts.JsxEmit.Preserve,
    // Classic scripts share globals. ES modules keep their own bindings.
    moduleDetection: ts.ModuleDetectionKind.Auto,
  };
  const host = {
    getDefaultLibFileName: () => '/std/lib.esnext.full.d.ts',
    getCurrentDirectory: () => root,
    getCanonicalFileName: (p) => p,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (p) => texts.has(p),
    readFile: (p) => texts.get(p),
    writeFile() {},
    getSourceFile(p, ver) {
      const t = texts.get(p);
      if (t !== undefined) return ts.createSourceFile(p, t, ver, true);
    },
  };
  // Only baseUrl and paths are interpreted. Relative extends stays inside the snapshot.
  const configCache = new Map();
  function config(name, depth = 0) {
    if (depth > 10 || !texts.has(name)) return {};
    if (configCache.has(name)) return configCache.get(name);
    const raw = ts.parseConfigFileTextToJson(name, texts.get(name)).config || {};
    const dir = path.dirname(name);
    let inherited = {};
    if (typeof raw.extends === 'string' && raw.extends.startsWith('.')) {
      const base = path.resolve(dir, raw.extends);
      inherited = config(base.endsWith('.json') ? base : base + '.json', depth + 1);
    }
    const c = raw.compilerOptions || {};
    const options = { ...inherited };
    if (typeof c.baseUrl === 'string') options.baseUrl = path.resolve(dir, c.baseUrl);
    if (c.paths && typeof c.paths === 'object' && !Array.isArray(c.paths)) {
      options.paths = Object.fromEntries(
        Object.entries(c.paths).filter(
          ([k, v]) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
        ),
      );
      options.pathsBasePath = dir;
    }
    configCache.set(name, options);
    return options;
  }
  const cache = new Map();
  function resolve(spec, from) {
    let dir = path.dirname(from);
    while (
      dir.startsWith(root) &&
      !texts.has(dir + '/tsconfig.json') &&
      !texts.has(dir + '/jsconfig.json')
    )
      dir = path.dirname(dir);
    if (!cache.has(dir)) {
      const configFile =
        dir + (texts.has(dir + '/tsconfig.json') ? '/tsconfig.json' : '/jsconfig.json');
      const o = { ...opts, ...config(configFile) };
      cache.set(dir, [o, ts.createModuleResolutionCache(root, (p) => p, o)]);
    }
    const [o, c] = cache.get(dir);
    return ts.resolveModuleName(spec, from, o, host, c).resolvedModule;
  }
  host.resolveModuleNames = (names, from) => names.map((n) => resolve(n, from));
  const program = ts.createProgram(
    web.map((f) => f.path),
    opts,
    host,
  );
  const checker = program.getTypeChecker();
  const displays = new WeakMap(),
    signatures = new WeakMap();
  function show(t) {
    if (!displays.has(t)) displays.set(t, checker.typeToString(t).slice(0, 200));
    return displays.get(t);
  }
  function signature(sig) {
    if (!signatures.has(sig)) signatures.set(sig, checker.signatureToString(sig).slice(0, 240));
    return signatures.get(sig);
  }
  function anchor(d) {
    if (!d) return;
    if (ts.isArrowFunction(d) || ts.isFunctionExpression(d)) d = d.parent;
    if (ts.isConstructorDeclaration(d)) d = d.parent;
    const dest = byPath.get(d.getSourceFile().fileName);
    return d.name && dest?.anchors.get(d.name.getStart());
  }
  for (const file of web) {
    const sf = program.getSourceFile(file.path);
    if (!sf || sf.parseDiagnostics?.length) continue;
    out.checked.push(file.id);
    function call(n) {
      const start = n.end;
      if (!file.sites.has(start)) return;
      const expr = n.expression;
      const sig = checker.getResolvedSignature(n);
      let d = sig?.getDeclaration();
      if (!sig) return;
      if (ts.isNewExpression(n) && !d)
        d = checker.getTypeAtLocation(expr).getSymbol()?.valueDeclaration;
      if (!d) return;
      // A selected overload's signature and executable body can have distinct declarations.
      if (!d.body && d.name && (ts.isMethodDeclaration(d) || ts.isFunctionDeclaration(d))) {
        const implementations = checker
          .getSymbolAtLocation(d.name)
          ?.declarations?.filter((x) => x.body);
        if (implementations?.length === 1) d = implementations[0];
      }
      const b = anchor(d);
      if (b == null) return;
      let receiver = '';
      if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
        const t = checker.getTypeAtLocation(expr.expression);
        if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
        // Don't turn one alternative of an ambiguous union into a definitive target.
        if (
          t.isUnion() &&
          t.types.filter((x) => !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))).length >
            1
        )
          return;
        receiver = show(t);
      }
      emit(
        file,
        start,
        b,
        receiver,
        signature(sig),
        show(checker.getReturnTypeOfSignature(sig)),
        ts.isMethodSignature(d) ||
          ts.isInterfaceDeclaration(d.parent) ||
          !!d.getSourceFile().isDeclarationFile ||
          !!(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Abstract),
      );
    }
    function reference(n, owner, proof) {
      const target = ts.isTypeReferenceNode(n) ? n.typeName : n.expression;
      let symbol = checker.getSymbolAtLocation(target);
      if (!symbol) return;
      if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declarations = (symbol.declarations ?? []).filter(
        (d) =>
          ts.isClassDeclaration(d) ||
          ts.isInterfaceDeclaration(d) ||
          ts.isTypeAliasDeclaration(d) ||
          ts.isEnumDeclaration(d),
      );
      if (declarations.length !== 1) return;
      const b = anchor(declarations[0]);
      if (b != null && owner !== b)
        out.references.push([
          owner,
          b,
          sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          proof,
        ]);
    }
    function visit(n, owner = file.id) {
      if (
        n.name &&
        (ts.isClassDeclaration(n) ||
          ts.isFunctionDeclaration(n) ||
          ts.isMethodDeclaration(n) ||
          ts.isMethodSignature(n) ||
          ts.isVariableDeclaration(n) ||
          ts.isPropertyDeclaration(n) ||
          ts.isTypeAliasDeclaration(n) ||
          ts.isInterfaceDeclaration(n))
      )
        owner = file.anchors.get(n.name.getStart(sf)) ?? owner;
      if (
        ts.isTypeReferenceNode(n) ||
        (ts.isExpressionWithTypeArguments(n) && ts.isHeritageClause(n.parent))
      ) {
        const proof = ts.isTypeReferenceNode(n)
          ? 'annotation'
          : n.parent.token === ts.SyntaxKind.ImplementsKeyword
            ? 'implements'
            : 'extends';
        try {
          reference(n, owner, proof);
        } catch {
          out.errors++;
        }
      }

      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        try {
          call(n);
        } catch {
          out.errors++;
        }
      } else if (
        (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
        ts.isStringLiteralLike(n.moduleSpecifier ?? n)
      ) {
        const dest = byPath.get(resolve(n.moduleSpecifier.text, file.path)?.resolvedFileName);
        if (dest && dest !== file)
          out.imports.push([
            file.id,
            sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            dest.id,
          ]);
      }
      ts.forEachChild(n, (child) => visit(child, owner));
    }
    visit(sf);
    advance();
  }
}
if (web.length) checkWeb();
async function finish() {
  if (native.length)
    await require('./native.cjs').analyze(
      { files: native, configs, crates, sourceRoot },
      out,
      advance,
    );
  process.stdout.write(JSON.stringify(out));
}
finish().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});

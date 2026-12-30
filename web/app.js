'use strict';
const $ = (id) => document.getElementById(id),
  esc = (v) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x],
    );
const canvas = $('map'),
  ctx = canvas.getContext('2d'),
  panel = $('panel'),
  source = $('source');
const colors = ['#76d8be', '#80acff', '#be9af7', '#e7b66f', '#eb8eaa', '#77cbdc', '#b9ce7a'];
const langs = {
  Python: ['Py', '#82b6fa'],
  Rust: ['Rs', '#efa078'],
  JavaScript: ['JS', '#efd373'],
  TypeScript: ['TS', '#73a3f3'],
  'C++': ['C+', '#cb96ee'],
  Blood: ['Bl', '#f18090'],
};
const names = {
  dir: 'Модуль',
  component: 'Компонента',
  islands: 'Вне групп',
  file: 'Файл',
  class: 'Класс',
  method: 'Метод',
  function: 'Функция',
  interface: 'Интерфейс',
  type: 'Тип',
  struct: 'Структура',
  enum: 'Перечисление',
  module: 'Пространство имён',
  impl: 'Реализация',
  group: 'Группа',
};
const fmt = (n) => n.toLocaleString('ru-RU'),
  label = (id) => names[N[id].kind] || N[id].kind;
let G,
  F,
  N,
  E,
  roots,
  chosen,
  reviewMode = false,
  opened = new Set(),
  notes = [],
  W,
  H,
  dpr,
  view = { x: 0, y: 0, k: 1 },
  bounds,
  rects = [],
  lines = [],
  drag,
  hover,
  frame;
let wasm,
  metrics,
  storage,
  storageOK = true,
  sourceId,
  sourceFile,
  detail,
  sel,
  seq = 0;
function notify(s) {
  $('toast').hidden = false;
  $('toast').textContent = s;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => ($('toast').hidden = true), 3200);
}
const btn = (txt, act, cl = '') =>
  '<button class="' + cl + '" data-act="' + act + '">' + txt + '</button>';
function modal(title, body) {
  panel.innerHTML =
    '<div class="row"><h2 class="trim">' +
    esc(title) +
    '</h2>' +
    btn('✕', 'close') +
    '</div>' +
    body;
  if (!panel.open) panel.showModal();
}
async function request(path, data) {
  const headers = data ? { 'Content-Type': 'application/json' } : {};
  if (browserHost) {
    headers.Authorization = 'Bearer ' + browserSession.key;
    headers['X-Scope-View'] = String(browserSession.view);
  }
  const r = await fetch(path, {
    method: data ? 'POST' : 'GET',
    headers,
    body: data ? JSON.stringify(data) : undefined,
    redirect: 'error',
  });
  const json = await r.json();
  if (!r.ok) throw Error(json.error || r.status);
  return json;
}
async function scan(opts = {}) {
  if (switching) return;
  if (!savePlace() && $('compose')) return;
  switching = true;
  const remoteLoad = opts.remote || (opts.refresh && G?.meta.remote) || opts.fromServer;
  const timer = remoteLoad ? sourceProgress() : null;
  if (opts.pick) panel.close();
  $('busy').hidden = false;
  try {
    if (!wasm) {
      const bytes = Uint8Array.from(binary.match(/../g), (x) => parseInt(x, 16));
      wasm = (await WebAssembly.instantiate(bytes, {})).instance.exports;
      wasm.__wasm_call_ctors?.();
    }
    if (checking) {
      await request('/types/cancel', {});
      while (checking) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const g = snapshot ? snapshot.graph : await request('/scan', opts);
    ++seq;
    $('compose')?.remove();
    source.close();
    sourceId = sourceFile = sel = detail = null;
    document.body.classList.remove('landing');
    pendingGraph = null;
    typeError = '';
    const place = desktop ? readPlace(g.meta.key) : null;
    reviewContext = !!place?.context;
    rawGraph = g;
    layers = { ...defaultLayers(), ...place?.layers };
    if (desktop) {
      $('type').value = place?.type || '';
      $('near').checked = false;
      density = place?.density || 'auto';
      for (const b of $('density').children)
        b.setAttribute('aria-pressed', String(b.dataset.density === density));
      await updateTabs(g.meta.key);
    }
    setOrbit(false);
    const changes =
      place?.review ?? (!snapshot && g.meta.git && g.files.some((f) => f.diff.status));
    load(filteredGraph(g, layers, changes && !reviewContext));
    if (changes) mode(true);
    panel.close();
    if (place) await restorePlace(place);
    if (desktop) showLooseDraft();
    $('busy').hidden = true;
    if (!snapshot && !g.semantic && autoCheck() && g.files.some((f) => supportsTypes(f, g.meta)))
      runTypes();
  } catch (e) {
    $('busy').hidden = true;
    applyPending();
    if (opts.resume && !opts.warm) {
      const row = recentItems.find((i) => i.key === opts.resume);
      if (row?.link) {
        sourcePicker({ ...row, revision: row.head }, e.message);
        return;
      }
    }
    if (browserHost && opts.pick && opts.path) {
      chooseFolder(opts.path, e.message);
      return;
    }
    if (opts.remote || opts.pick) {
      sourcePicker(opts.remote || {}, e.message);
      return;
    }
    modal(
      'Не удалось открыть проект',
      '<p>' +
        esc(e.message) +
        '</p>' +
        (!snapshot ? btn('Открыть проект', 'choose', 'accent') : '') +
        (G ? ' ' + btn('Настроить сравнение', 'settings', 'border') : ''),
    );
  } finally {
    switching = false;
    clearInterval(timer);
    if (opts.remote) opts.remote.token = '';
  }
}
// The Blood module accepts typed slices. Reuse an allocation for each graph query.
let arena = 0,
  capacity = 0;
function kernel(size, pairs, start = -1) {
  const n = size + (Array.isArray(start) ? 1 : 0),
    count = pairs.length + (n - size ? start.length : 0);
  const bytes = 8 * Math.ceil((4 * (n + 1 + count)) / 8) + 16 * n;
  if (bytes > capacity) {
    if (arena) wasm.blood_free(arena, capacity);
    capacity = bytes;
    arena = wasm.blood_alloc(bytes, 16) >>> 0;
    if (!arena) throw Error('Недостаточно памяти для графа');
  }
  const buf = wasm.memory.buffer,
    o = new Uint32Array(buf, arena, n + 1),
    ep = arena + 4 * (n + 1),
    v = new Uint32Array(buf, ep, count);
  o.fill(0);
  for (const [a] of pairs) o[a + 1]++;
  if (n > size) o[n] = start.length;
  for (let i = 1; i <= n; i++) o[i] += o[i - 1];
  const at = o.slice();
  for (const [a, b] of pairs) v[at[a]++] = b;
  if (n > size) for (const id of start) v[at[size]++] = id;
  const p = arena + bytes - 16 * n,
    q = p + 8 * n;
  if (start === -1) {
    if (!wasm.pagerank(arena, n + 1, ep, count, p, n, q, n)) throw Error('PageRank');
    return new Float64Array(buf, p, n).slice();
  }
  const len = wasm.bfs(arena, n + 1, ep, count, n > size ? size : start, p, n, q, n);
  return {
    parent: new Uint32Array(buf, p, n).slice(),
    order: new Uint32Array(buf, q, len).slice(1),
  };
}
function pairsOf(edges, project) {
  const seen = new Set(),
    out = [];
  for (const e of edges) {
    let a = project(e.a),
      b = project(e.b);
    if (a === b || a == null || b == null) continue;
    let key = a + ':' + b;
    if (!seen.has(key)) {
      out.push([a, b]);
      seen.add(key);
    }
  }
  return out;
}
function analyze() {
  const f = pairsOf(E, (x) => N[x].file),
    s = pairsOf(
      E.filter((e) => e.kind === 'call'),
      (x) => x,
    );
  const rank = kernel(F.length, f),
    symbol = kernel(G.nodes.length, s);
  metrics = {
    rank,
    symbol,
    rev: f.map(([a, b]) => [b, a]),
    calls: s,
    back: s.map(([a, b]) => [b, a]),
  };
}
function load(g) {
  seq++;
  G = g;
  F = g.files;
  E = g.edges;
  searchLimit = 120;
  orbitPage = [0, 0];
  N = g.nodes.map((n, id) => ({
    ...n,
    id,
    kids: [],
    nf: 0,
    change: 0,
    adds: 0,
    dels: 0,
    churn: 0,
  }));
  roots = [];
  opened.clear();
  reviewMode = false;
  const dirs = new Map(),
    add = (p, id) => (p == null ? roots : N[p].kids).push(id);
  function group(name, path, parent, kind = 'dir') {
    let id = N.length;
    N.push({
      id,
      name,
      path,
      parent,
      kids: [],
      kind,
      nf: 0,
      change: 0,
      adds: 0,
      dels: 0,
      complexity: 0,
      churn: 0,
    });
    return id;
  }
  for (let i = 0; i < F.length; i++) {
    const f = F[i],
      n = N[i];
    let p = null,
      path = '';
    for (const name of layers.architecture ? [] : f.path.split('/').slice(0, -1)) {
      path += name + '/';
      if (!dirs.has(path)) {
        let id = group(name, path, p);
        dirs.set(path, id);
        add(p, id);
      }
      p = dirs.get(path);
    }
    Object.assign(n, {
      parent: p,
      file: i,
      path: f.path,
      nf: 1,
      change: +!!f.diff.status,
      adds: f.diff.added.length,
      dels: f.diff.removed.length,
      churn: f.churn,
    });
    add(p, i);
  }
  for (let i = F.length; i < g.nodes.length; i++) {
    const n = N[i],
      p = N[n.parent];
    n.file = p.file;
    n.path = N[n.file].path;
    n.churn = F[n.file].churn;
    const d = F[n.file].diff;
    function lower(a, v, old) {
      let l = 0,
        r = a.length;
      while (l < r) {
        const m = (l + r) >>> 1;
        if ((old ? a[m][0] : a[m]) < v) l = m + 1;
        else r = m;
      }
      return l;
    }
    n.adds = lower(d.added, n.end + 1, false) - lower(d.added, n.start, false);
    n.dels = lower(d.removed, n.end + 1, true) - lower(d.removed, n.start, true);
    n.change = +(n.adds + n.dels > 0);
    p.kids.push(i);
  }
  while (roots.length === 1 && N[roots[0]].kind === 'dir' && N[roots[0]].kids.length > 1) {
    let old = N[roots[0]];
    roots = old.kids.slice();
    old.kids = [];
    for (let i of roots) N[i].parent = null;
  }
  function fold(ids, parent, depth = 0) {
    if (ids.length > 18) {
      const next = [],
        step = Math.ceil(ids.length / Math.min(12, Math.ceil(Math.sqrt(ids.length))));
      for (let j = 0; j < ids.length; j += step) {
        const chunk = ids.slice(j, j + step),
          name = N[chunk[0]].name + ' … ' + N[chunk.at(-1)].name;
        const k = group(name, (N[parent]?.path || '') + name, parent, 'group');
        N[k].kids = chunk;
        next.push(k);
        for (const c of chunk) N[c].parent = k;
      }
      ids.splice(0, ids.length, ...next);
    }
    for (const id of ids) {
      const n = N[id];
      n.depth = depth;
      n.top = parent == null ? id : N[parent].top;
      if (n.kids.length) fold(n.kids, id, depth + 1);
      if (n.file == null)
        for (let k of n.kids)
          for (let field of ['nf', 'change', 'adds', 'dels', 'complexity', 'churn'])
            n[field] += N[k][field];
    }
  }
  if (layers.architecture) roots = architectureRoots(group);
  if (load.architecture !== layers.architecture)
    $('near').checked = layers.architecture && roots.length > 7;
  load.architecture = layers.architecture;
  const partial = g.semantic?.engines?.some((s) => s.status !== 'ok');
  $('types').textContent = g.semantic
    ? partial
      ? 'Типы · частично'
      : 'Типы ✓'
    : checking
      ? 'Типы …'
      : 'Типы';
  $('types').classList.toggle('amber', !!partial);
  $('types').classList.toggle('green', !!g.semantic && !partial);
  $('modeMap').classList.toggle('selectedMode', !orbit && !layers.architecture);
  $('modeComponents').classList.toggle('selectedMode', !orbit && layers.architecture);

  fold(roots, null);
  searchIndex();
  analyze();
  rankBins = [metrics.rank.slice().sort(), metrics.symbol.slice(F.length).sort()];
  let traffic = new Map(roots.map((i) => [i, 0]));
  for (const e of E) {
    const a = N[e.a].top,
      b = N[e.b].top;
    if (a !== b) {
      traffic.set(a, traffic.get(a) + 1);
      traffic.set(b, traffic.get(b) - 1);
    }
  }
  roots.sort((a, b) => traffic.get(b) - traffic.get(a));
  roots.forEach((id, j) => (N[id].color = colors[j % colors.length]));
  storage = 'scope.review.v1.' + g.meta.key;
  loadReview();
  try {
    notes = JSON.parse(localStorage.getItem(storage) || '[]');
    if (!Array.isArray(notes)) notes = [];
  } catch {
    notes = [];
    storageOK = false;
  }
  if (desktop) followRenames();
  if (!storageOK) notify('Хранилище недоступно. Экспортируйте замечания перед выходом.');
  const m = g.meta;
  $('layers').title = 'Состав карты · ' + F.length + ' из ' + rawGraph.files.length + ' файлов';
  $('layers').classList.toggle('applied', Object.values(layers).some(Boolean));
  $('layers').textContent = Object.values(layers).some(Boolean) ? 'Слои •' : 'Слои';
  document.title = 'Scope · ' + m.title;
  $('project').textContent = m.title + (snapshot ? '' : '  ⌄');
  $('branch').title = m.remote ? m.remote.link + ' · ' + m.head : 'База сравнения';
  $('branch').textContent = m.remote
    ? '⑂  ' + m.branch + ' · ' + m.head.slice(0, 8)
    : m.git
      ? '⑂  ' +
        (m.branch || m.head.slice(0, 7)) +
        '   ↔   ' +
        (m.reference === 'HEAD' && !m.committed ? 'рабочая копия' : m.reference)
      : 'Без Git';
  $('status').textContent =
    fmt(F.length) +
    (rawGraph.files.length !== F.length ? ' из ' + fmt(rawGraph.files.length) : '') +
    ' файлов   ·   ' +
    fmt(g.nodes.length - F.length) +
    ' символов   ·   ' +
    fmt(E.length) +
    ' связей   ·   ' +
    fmt(m.elapsed) +
    ' мс';
  if (layers.architecture)
    $('status').textContent =
      fmt(g.architecture.groups) + ' групп   ·   ' + $('status').textContent;
  updateCycles();
  $('diag').textContent = 'Весь проект · ' + fmt(g.unresolved) + ' без адресата ↗';
  $('num').textContent = notes.filter((n) => !n.done).length;
  $('changes').textContent = 'Изменения ' + F.filter((f) => f.diff.status).length;
  $('find').value = '';
  $('all').className = 'on';
  $('changes').className = '';
  const counts = {};
  for (const f of F) counts[f.lang] = (counts[f.lang] || 0) + 1;
  const stats = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  $('summary').innerHTML =
    '<h3>Языки проекта</h3><div class="bar">' +
    stats
      .map(([l, n]) => '<i style="flex:' + n + ';background:' + langs[l][1] + '"></i>')
      .join('') +
    '</div><div class="langs">' +
    stats
      .map(
        ([l, n]) =>
          '<span><i class="dot" style="background:' +
          langs[l][1] +
          '"></i>' +
          l +
          ' ' +
          n +
          '</span>',
      )
      .join('') +
    '</div>';
  badges();
  const start = (
    layers.architecture && roots.some((id) => N[id].kind === 'component')
      ? roots.filter((id) => N[id].kind === 'component')
      : roots.slice()
  ).sort((a, b) => N[b].change - N[a].change || sumRank(b) - sumRank(a))[0];
  startMap(start);
}
function members(id) {
  let result = [],
    q = [id];
  while (q.length) {
    const n = N[q.pop()];
    if (n.file != null) result.push(n.file);
    else q.push(...n.kids);
  }
  return [...new Set(result)];
}
function sumRank(id) {
  return members(id).reduce((a, i) => a + metrics.rank[i], 0);
}
function within(id, ancestor) {
  while (id != null) {
    if (id === ancestor) return true;
    id = N[id].parent;
  }
  return false;
}
function color(n) {
  return N[n.top].color;
}
function icon(n) {
  if (n.kind === 'group' && !n.nf) return '<span class="icon">ƒ</span>';
  if (n.kind === 'component') return '<span class="icon" style="color:' + color(n) + '">◈</span>';
  if (n.file == null) return '<i class="folder" style="color:' + color(n) + '"></i>';
  const [short, c] = langs[F[n.file].lang];
  return (
    '<span class="icon" style="color:' +
    c +
    '">' +
    (n.kind === 'file'
      ? short
      : n.kind === 'function' || n.kind === 'method'
        ? 'ƒ'
        : n.kind === 'class'
          ? 'C'
          : '◇') +
    '</span>'
  );
}
function select(id, zoom = false) {
  if (zoom) remember();
  orbitPage = [0, 0];
  chosen = id;
  if (zoom) {
    let a = N[id].parent;
    while (a != null) {
      opened.add(a);
      a = N[a].parent;
    }
    focus(id, false);
  }
  tree();
  inspect();
  if (orbit) neighborhood();
  render();
}
$('find').oninput = () => {
  searchLimit = 120;
  tree();
  $('tree').scrollTop = 0;
};
$('tree').onclick = (e) => {
  if (e.target.closest('[data-more]')) {
    searchLimit += 150;
    tree();
    return;
  }
  const b = e.target.closest('[data-node]');
  if (!b) return;
  let id = +b.dataset.node;
  if (e.target.dataset.expand != null) {
    if (opened.has(id)) opened.delete(id);
    else opened.add(id);
    tree();
    return;
  }
  select(id, true);
  if (N[id].file != null) showCode(id);
};
function mode(changes) {
  if (!changes) reviewContext = false;
  const only = changes && !reviewContext && rawGraph.files.some((f) => f.diff.status);
  if (!!G.changesOnly !== only) load(filteredGraph(rawGraph, layers, only));
  reviewMode = changes;
  searchLimit = 120;
  $('find').value = '';
  setOrbit(false);
  $('all').className = changes ? '' : 'on';
  $('changes').className = changes ? 'on' : '';
  const first = F.findIndex((f) => f.diff.status);
  if (changes && first !== -1) select(first);
  else {
    tree();
    render();
  }
  if (changes && first < 0) {
    $('tree').innerHTML =
      '<div class="block"><p>Нет изменений. Выберите ветку, MR или PR для сравнения.</p>' +
      btn('Выбрать базу', 'settings', 'border') +
      '</div>';
    notify(G.meta.git ? 'Изменений в выбранном сравнении нет' : 'Откройте проект с историей Git');
  }
  fit();
}
$('all').onclick = () => mode(false);
$('changes').onclick = () => mode(true);

let impact = [];
function inspect() {
  const id = chosen,
    n = N[id],
    files = members(id),
    symbol = id >= F.length && id < G.nodes.length;
  const src = new Set(files);
  const hops = kernel(
    symbol ? G.nodes.length : F.length,
    symbol ? metrics.back : metrics.rev,
    symbol ? id : files,
  );
  impact = Array.from(hops.order).filter((k) => symbol || !src.has(k));
  const centrality = rankText(id, symbol);
  inspect.hops = hops;
  inspect.symbol = symbol;
  let incoming = [],
    outgoing = [],
    local = [];
  E.forEach((e, i) => {
    const a = within(e.a, id),
      b = within(e.b, id);
    if (a && b) local.push(i);
    else if (a) outgoing.push(i);
    else if (b) incoming.push(i);
  });
  const linkSection = (title, list, from) =>
    !list.length
      ? ''
      : '<div class="block"><div class="row"><h3>' +
        title +
        '</h3><span class="space"></span>' +
        btn('Все ' + list.length + ' ›', from ? 'in' : 'out', 'muted') +
        '</div><div class="links">' +
        list
          .slice(0, 5)
          .map((i) => {
            const e = E[i],
              other = N[from ? e.a : e.b];
            return btn(
              '<span>' +
                (from ? '↙' : '↗') +
                '</span><span class="trim">' +
                esc(other.name) +
                '</span><small style="color:' +
                edgeStyles[edgeFamily(e)].color +
                '">' +
                (e.types ? '✓ ' : guess(e) ? '≈ ' : '') +
                edgeStyles[edgeFamily(e)].short +
                ' · ' +
                e.line +
                '</small>',
              'edge-' + i,
              'list',
            );
          })
          .join('') +
        '</div></div>';
  inspect.lists = { in: incoming, out: outgoing, local };
  function stat(value, desc, action) {
    return btn('<strong>' + value + '</strong><small>' + desc + '</small>', action, 'metric');
  }
  const diff = n.change
    ? '<p><span class="green">+' +
      n.adds +
      '</span> &nbsp; <span class="red">−' +
      n.dels +
      '</span> <small> &nbsp; строк в сравнении</small></p>'
    : '';
  let kids = n.kids;
  $('right').innerHTML =
    '<div class="block"><div class="row">' +
    icon(n) +
    '<h3>' +
    label(id) +
    '</h3><span class="space"></span>' +
    btn(
      glyph('fit') + (n.file != null && kids.length ? ' Раскрыть' : ''),
      'focus',
      'muted center-node',
    ) +
    '</div><h1>' +
    esc(n.name) +
    '</h1><div class="sub">' +
    (n.stats ? nodeInfo(n) + ' · по зависимостям' : esc(n.path)) +
    (n.file != null ? ' · L' + n.start + '–' + n.end : '') +
    '</div>' +
    diff +
    (n.file != null && F[n.file].errors
      ? '<p class="amber">Разбор неполный · ' + F[n.file].errors + ' ошибок</p>'
      : '') +
    (n.file != null
      ? btn('Открыть код  ↗', 'code', 'accent wide')
      : btn('Приблизить модуль', 'focus', 'accent wide')) +
    (!n.stats && n.kind !== 'group' ? btn('＋  Замечание', 'annotate', 'border wide') : '') +
    btn('⇄  Сравнить с…', 'compare', 'border wide') +
    (n.file != null && F[n.file].diff.status ? reviewBtn(n.file) : '') +
    '</div>' +
    componentInfo(n) +
    '<div class="block"><h3>Важность и риск</h3><div class="metrics">' +
    stat(centrality, 'PageRank ↗', 'rank') +
    stat(fmt(impact.length), symbol ? 'Зависимых узлов ↗' : 'Зависимых файлов ↗', 'impact') +
    stat(fmt(n.complexity), 'Сложность ↗', 'help') +
    stat(G.meta.git && !G.meta.remote ? fmt(n.churn) : '—', 'Правки файлов ↗', 'help') +
    '</div>' +
    (symbol ? btn('Цепочки вызовов →', 'trace', 'border wide') : '') +
    '</div>' +
    riskBadge([...incoming, ...outgoing]) +
    linkSection('Кто использует', incoming, true) +
    linkSection('Зависит от', outgoing, false) +
    (local.length
      ? '<div class="block">' +
        btn('Внутренние связи · ' + local.length + '  ›', 'local', 'border wide') +
        '</div>'
      : '') +
    (kids.length
      ? '<div class="block"><h3>Состав · ' +
        kids.length +
        '</h3><div class="links">' +
        kids
          .map((i) =>
            btn(
              icon(N[i]) + '<span class="trim">' + esc(N[i].name) + '</span>',
              'goto-' + i,
              'list',
            ),
          )
          .join('') +
        '</div></div>'
      : '');
  $('right').scrollTop = 0;
  updateCrumbs();
}
function help() {
  modal(
    'Как читать карту',
    '<p>Перетаскивайте карточки или заголовки внутри одного блока. Перенос на соседа меняет карточки местами. Для сравнения выберите первый блок и нажмите на второй с Shift. Или нажмите «Сравнить с…» справа.</p><p><kbd>O</kbd> окружение на расстоянии от одного до трёх шагов. Клик по счётчику открывает соответствующие обращения. Знак ≈ отмечает предположительные связи. Слои позволяют исключить их и пересчитать метрики.</p><p><kbd>Ctrl Shift F</kbd> поиск точного текста. Для поиска символов используйте «Класс.метод» или «файл:метод». Стрелки в заголовке файла переключают участки Diff.</p><p>Колесо плавно приближает блок под курсором. В раскрытом блоке нажмите на заголовок, чтобы выбрать его. Обзор в углу позволяет перемещаться по карте. Стрелка в углу карточки приближает блок. Нажмите G для режима без боковых панелей. Alt + ← возвращает к предыдущему виду. Потяните фон для перемещения. Двойной щелчок по папке приближает её, по файлу или классу открывает исходник. Стрелка ведёт от использующего к используемому.</p><p><kbd>F</kbd> вся карта &nbsp; <kbd>/</kbd> поиск &nbsp; <kbd>Esc</kbd> закрыть</p><p><b>PageRank</b> — доля центральности в графе файлов или вызовов. У папки это сумма долей файлов. 25 итераций, коэффициент 0,85.</p><p><b>Зависимости</b> — сколько других файлов или символов достижимо по обратным рёбрам. Возможная область влияния, без прогноза поломки.</p><p><b>Сложность</b> — функции плюс узлы ветвления, циклов и обработчиков в синтаксическом дереве. Приближённая оценка.</p><p><b>Правки</b> — число появлений файла в последних 100 коммитах Git. Для папки сумма по файлам, для функции история её файла.</p><p>Оранжевая точка помечает изменения. Стрелка показывает направление, два наконечника — взаимную связь. Цвет и штрих соответствуют виду связи. Для смешанных линий видны основной цвет и дополнительные цветовые метки у счётчика. Наведите курсор для разбивки. «Обзор» сокращает плотные участки, «Все» возвращает отдельные направления, «Ещё» открывает список остальных связей.</p>',
  );
}
$('help').onclick = help;
$('diag').onclick = () =>
  modal(
    'Диагностика',
    '<p>' +
      fmt(G.unresolved) +
      ' вызовов без однозначной цели, включая внешние зависимости. Статические связи по именам возможны и при совпадении имён разных методов.</p><p>' +
      G.meta.warnings.length +
      ' предупреждений обхода.</p>' +
      G.meta.warnings
        .slice(0, 60)
        .map((x) => '<p>' + esc(x) + '</p>')
        .join('') +
      F.map((f, i) =>
        f.errors ? btn(esc(f.path) + ' · ' + f.errors, 'goto-' + i, 'list') : '',
      ).join(''),
  );
function settings() {
  if (!G) return sourcePicker();
  const m = G.meta;
  if (m.remote) return sourceSettings(m);
  if (desktop) return compareVersions(m);
  modal(
    'Сравнение Git',
    '<p>' +
      esc(m.branch || 'Проект') +
      ' · ' +
      esc(m.head.slice(0, 12)) +
      '</p>' +
      '<p class="sub">База ' +
      esc(m.reference) +
      ' · ' +
      esc(m.base.slice(0, 12)) +
      (m.committed ? ' → HEAD' : ' → рабочая копия') +
      '</p>' +
      (snapshot
        ? '<p>Это автономный снимок. Для другого сравнения заново откройте проект в Scope.</p>'
        : '<p>HEAD — все локальные правки. Укажите main, origin/main или другую локальную ссылку для сравнения с общей базой веток.</p><input id="base" placeholder="main" value="' +
          esc(m.reference) +
          '"><p><label><input id="committed" type="checkbox" ' +
          (m.committed ? 'checked' : '') +
          '> Только коммиты ветки, без локальных правок</label></p>' +
          btn('Перестроить карту', 'rescan', 'accent wide') +
          '<p><b>GitLab MR или GitHub PR</b></p><input id="url" type="url" placeholder="https://gitlab.com/group/repo/-/merge_requests/42"><p class="muted">Укажите локальную целевую ветку в поле базы выше. Кнопка запросит изменения через git fetch из origin этого проекта. Текущая ветка и рабочие файлы сохранятся.</p>' +
          btn('Получить MR / PR и сравнить', 'fetch', 'border wide')),
  );
}
$('branch').onclick = settings;
$('project').onclick = () => (snapshot ? settings() : sourcePicker());
function tokenLines(data) {
  const bytes = new TextEncoder().encode(data.source),
    decoder = new TextDecoder(),
    out = [''];
  let end = 0;
  function add(start, stop, style) {
    if (start >= stop) return;
    const lines = decoder.decode(bytes.subarray(start, stop)).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i) out.push('');
      let s = esc(lines[i].replace(/\r$/, ''));
      out[out.length - 1] += style ? '<span class="' + style + '">' + s + '</span>' : s;
    }
  }
  for (const [a, b, style] of data.tokens) {
    add(end, a);
    add(a, b, style);
    end = b;
  }
  add(end, bytes.length);
  return out;
}
function codeRange(a, b = a, old = false) {
  const first = Math.min(a, b),
    last = Math.max(a, b);
  sel = { first, last, old, anchor: a };
  $('code')
    .querySelectorAll('.selected')
    .forEach((el) => el.classList.remove('selected'));
  for (let i = first; i <= last; i++) $('l' + (old ? 'o' : 'n') + i)?.classList.add('selected');
  $('range').textContent = (old ? 'До · ' : '') + 'L' + first + (last > first ? '–' + last : '');
}
function jump(line, old = false) {
  let el = $('l' + (old ? 'o' : 'n') + line);
  if (el)
    $('code').scrollTop = Math.max(
      0,
      el.offsetTop - $('code').offsetTop - $('code').clientHeight * 0.27,
    );
}
async function showCode(id, line = null, old = false, last = null, note = null) {
  if (source.open && !dropDraft()) return;
  const n = N[id];
  if (n.file == null) {
    select(id, true);
    return;
  }
  panel.close();
  const req = ++seq;
  const f = F[n.file];
  sourceId = id;
  sourceFile = f;
  try {
    const original = f.origin ?? n.file;
    const loaded = snapshot ? snapshot.details[original] : await request('/file/' + original);
    if (req !== seq) return;
    detail = loaded;
  } catch (e) {
    modal('Ошибка чтения', esc(e.message));
    return;
  }
  if (req !== seq) return;
  const previousLine = note?.start;
  if (note) {
    const shift = resolveAnchor(note, detail, f);
    if (!shift) {
      stale(note, id);
      return;
    }
    updateLocation(note, shift, f);
    if (shift.first !== line) {
      line = shift.first;
      last = shift.last;
    }
  }
  const html = tokenLines(detail),
    added = new Set(f.diff.added),
    rem = new Map();
  for (const [at, l, s] of f.diff.removed) {
    if (!rem.has(at)) rem.set(at, []);
    rem.get(at).push([l, s]);
  }
  const changed = f.diff.status;
  if (f.diff.status === 'D') old = true;
  if (
    line == null &&
    n.kind === 'file' &&
    reviewMode &&
    changed &&
    !added.size &&
    f.diff.removed.length
  )
    old = true;
  line =
    line ??
    (old ? f.diff.removed[0]?.[1] : reviewMode && n.kind === 'file' ? f.diff.added[0] : n.start) ??
    1;

  $('codehead').innerHTML =
    '<div class="trim"><strong>' +
    esc(f.path) +
    '</strong> <span class="muted"> / ' +
    esc(n.name) +
    '</span></div><small>' +
    f.lang +
    '</small>' +
    (changed
      ? '<label><input id="delta" type="checkbox" ' +
        (reviewMode || old || note?.diff ? 'checked' : '') +
        '> Diff</label>'
      : '') +
    (changed ? btn('↑', 'hprev', 'border') + btn('↓', 'hnext', 'border') + reviewBtn(n.file) : '') +
    (reviewMode && changed ? btn('Далее →', 'nextChanged', 'border') : '') +
    btn('AST', 'ast', 'border') +
    btn('✕', 'closeCode');
  $('codefoot').innerHTML =
    '<strong class="green" id="range"></strong><small>Протяните + или выделите строки с Shift</small><span class="space"></span>' +
    (note && line !== previousLine
      ? '<span class="amber">Перенесено с L' + Number(previousLine) + '</span>'
      : '') +
    btn('Окружение', 'around') +
    btn('На карту', 'map') +
    btn('Обсудить строки', 'lineNote', 'accent');
  const typedLines = new Map();
  E.forEach((e, i) => {
    if (
      N[e.a].file !== n.file ||
      (!e.types &&
        ![
          'wasm-export',
          'ffi-call',
          'clang-include',
          'ffi',
          'native-type',
          'rust-path',
          'command-arg',
          'include',
          'source-pair',
        ].includes(e.proof))
    )
      return;
    if (!typedLines.has(e.line)) typedLines.set(e.line, []);
    typedLines.get(e.line).push(i);
  });
  // A signature and a call can occupy one line. Lead with the resolved call.
  for (const ids of typedLines.values())
    if (ids.length > 1) ids.sort((a, b) => Number(!!E[b].types) - Number(!!E[a].types));
  const unknown = new Set(
    (G.semantic?.unknown_native || [])
      .filter(([id]) => id === (f.origin ?? n.file))
      .map(([, line]) => line),
  );
  function evidence(line) {
    const unresolved = unknown.has(line)
      ? '<small class="muted missingType" title="Один из вызовов не удалось связать с объявлением в снимке. Возможна внешняя зависимость.">? цель не найдена</small>'
      : '';
    const ids = typedLines.get(line);
    if (!ids) return unresolved;
    const e = E[ids[0]],
      types = e.types;
    const label = types
      ? (types.receiver ? types.receiver + '.' : '') + N[e.b].name + ' → ' + types.result
      : (guess(e) ? '≈ ' : '') +
        (e.proof === 'wasm-export' ? 'WASM → ' : '') +
        N[e.b].name +
        ' · ' +
        N[e.b].path.split('/').pop();
    return (
      unresolved +
      `<button class="typeLink" data-typed="${line}" title="${esc(label)}">↗ ${esc(label)}${ids.length > 1 ? '  +' + (ids.length - 1) : ''}</button>`
    );
  }
  $('code').typeLines = typedLines;
  function fill() {
    const diff = $('delta')?.checked;
    let rows = [];
    const max = Math.max(f.lines, diff ? 1 : 0);
    for (let l = 1; l <= max + 1; l++) {
      if (diff)
        for (const [v, s] of rem.get(l) || [])
          rows.push(
            '<div id="lo' +
              v +
              '" class="line removed">' +
              gutter(v, true) +
              '<button data-old="' +
              v +
              '">− ' +
              v +
              '</button><span>' +
              esc(s) +
              '</span></div>',
          );
      if (l <= f.lines)
        rows.push(
          '<div id="ln' +
            l +
            '" class="line ' +
            (n.kind !== 'file' && l >= n.start && l <= n.end ? 'focus ' : '') +
            (diff && added.has(l) ? 'added' : '') +
            '">' +
            gutter(l, false) +
            '<button data-line="' +
            l +
            '">' +
            (diff && added.has(l) ? '+ ' : '') +
            l +
            '</button><span>' +
            html[l - 1] +
            '</span>' +
            evidence(l) +
            '</div>',
        );
    }
    $('code').innerHTML = rows.join('') || '<p class="block">Файл пуст</p>';
    drawThreads();
  }
  $('ast').hidden = true;
  $('ast').replaceChildren();
  $('ast').onscroll = null;
  fill();
  if (!source.open) source.showModal();
  $('code').scrollLeft = 0;
  codeRange(line, last ?? line, old);
  jump(line, old);
  if ($('delta'))
    $('delta').onchange = () => {
      if (!dropDraft()) {
        $('delta').checked = !$('delta').checked;
        return;
      }
      fill();
      let prev = sel;
      if (prev.old && !$('delta').checked) prev = { first: 1, last: 1, old: false };
      codeRange(prev.first, prev.last, prev.old);
      jump(prev.first, prev.old);
    };
}
$('code').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.typed != null) {
    connections($('code').typeLines.get(+b.dataset.typed));
    return;
  }
  if (e.detail !== 0) return; // pointer selection is handled in threads.js
  if (b.dataset.plus) {
    const { old, line } = readRow(b.closest('.line'));
    codeRange(line, line, old);
    openComposer(sel);
    return;
  }
  if (b.dataset.old == null && b.dataset.line == null) return;
  const old = b.dataset.old != null,
    l = +(b.dataset.old || b.dataset.line);
  codeRange(e.shiftKey && sel.old === old ? sel.anchor : l, l, old);
};
$('ast').onclick = (e) => {
  let b = e.target.closest('button');
  if (!b) return;
  const [, , a, z] = detail.ast[+b.dataset.ast];
  codeRange(a, Math.min(z, sourceFile.lines));
  jump(a);
};

let draft;
function target(id, range, edge) {
  const n = N[id],
    f = F[n.file],
    line = range?.first ?? n.start ?? null,
    end = range?.last ?? (edge ? line : (n.end ?? null)),
    side = range?.old ? 'old' : 'new';
  let snippet = '';
  if (range && !edge && detail && sourceId === id) {
    snippet = (
      range.old
        ? f.diff.removed.filter(([, i]) => i >= line && i <= end).map(([, i, s]) => s)
        : detail.source.split(/\r?\n/).slice(line - 1, end)
    )
      .slice(0, 20)
      .join('\n')
      .slice(0, 1800);
  }
  return {
    kind: edge ? 'edge' : range ? 'lines' : n.kind,
    path: n.path,
    symbol: n.name,
    qualified: n.qual,
    revision: f?.revision,
    start: line,
    end,
    side,
    snippet,
    ...(range && !edge && detail && sourceId === id ? makeAnchor(f, range, detail) : {}),
    ...(edge
      ? {
          relation: {
            kind: edge.kind,
            to: N[edge.b].name,
            path: N[edge.b].path,
            line: N[edge.b].start,
            proof: edge.proof,
            types: edge.types,
          },
        }
      : {}),
    base: G.meta.base,
    head: G.meta.head,
    branch: G.meta.branch,
    working_tree: !G.meta.committed,
  };
}
const locationText = (t) =>
  (t.stale ? 'Устарело · ' : '') +
  t.path +
  (t.start
    ? ' · ' + (t.side === 'old' ? 'до ' : '') + 'L' + t.start + (t.end > t.start ? '–' + t.end : '')
    : '') +
  (t.relation ? ' → ' + t.relation.to : '');
function annotate(t, note) {
  draft = { target: t, note };
  modal(
    note ? 'Изменить замечание' : 'Новое замечание',
    '<p class="sub">' +
      esc(locationText(t)) +
      '</p><select id="severity">' +
      ['Вопрос', 'Мелочь', 'Важно', 'Блокер']
        .map((s) => '<option ' + (note?.severity === s ? 'selected' : '') + '>' + s + '</option>')
        .join('') +
      '</select><textarea id="message" maxlength="8000" placeholder="Что стоит проверить и почему?">' +
      esc(note?.message || '') +
      '</textarea><div class="row"><span class="space"></span>' +
      btn('Отмена', 'close') +
      btn('Сохранить', 'save', 'accent') +
      '</div>',
  );
  $('message').focus();
}
function badges() {
  const groups = new Map();
  for (const n of N) n.badge = 0;
  for (const note of notes)
    if (!note.done) {
      const key = note.target.path;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
  for (const n of N) {
    if (n.top == null || !(n.kind === 'file' || n.kind === 'dir')) continue;
    const cnt = groups.get(n.path);
    if (!cnt) continue;
    let id = n.id;
    while (id != null) {
      N[id].badge += cnt;
      id = N[id].parent;
    }
  }
}
function persist() {
  badges();
  render();
  $('num').textContent = notes.filter((n) => !n.done).length;
  try {
    localStorage.setItem(storage, JSON.stringify(notes));
    storageOK = true;
  } catch {
    storageOK = false;
  }
  if (!storageOK)
    modal(
      'Замечания только в памяти',
      '<p>Запись недоступна. Экспортируйте замечания перед закрытием.</p>' +
        btn('Экспорт', 'export', 'accent'),
    );
}
function review() {
  modal(
    'Обсуждения · ' + notes.filter((n) => !n.done).length + ' открыто из ' + notes.length,
    (notes.length
      ? notes
          .map(
            (n, i) =>
              '<div class="note"><div class="row"><b class="' +
              (n.done ? 'green' : 'amber') +
              '">' +
              esc(n.done ? 'Готово' : n.severity) +
              '</b><span class="space"></span>' +
              btn(n.done ? 'Вернуть' : 'Решено', 'done-' + i) +
              btn('Изменить', 'edit-' + i) +
              btn('Удалить', 'delete-' + i, 'red') +
              '</div>' +
              btn(esc(locationText(n.target)), 'note-' + i, 'list green') +
              '<p>' +
              esc(n.message) +
              '</p>' +
              replies(n) +
              '</div>',
          )
          .join('')
      : '<p class="muted">Откройте код. Нажмите + у строки или протяните его до последней строки диапазона.</p>') +
      '<div class="row">' +
      btn('Импорт JSON', 'import', 'border') +
      '<input type="file" id="upload" accept=".json" hidden><span class="space"></span>' +
      btn('Экспорт ↓', 'export', 'accent') +
      '</div>',
  );
  if (desktop) reviewArchive();
  $('upload').onchange = async (e) => {
    try {
      const pack = JSON.parse(await e.target.files[0].text());
      if (
        pack.format !== 'scope-review/1' ||
        !Array.isArray(pack.notes) ||
        !pack.notes.every(
          (n) =>
            n &&
            typeof n.message === 'string' &&
            typeof n.target?.path === 'string' &&
            typeof n.id === 'string' &&
            (!('replies' in n) ||
              (Array.isArray(n.replies) &&
                n.replies.every((r) => typeof r?.message === 'string'))) &&
            (n.target.snippet == null || typeof n.target.snippet === 'string'),
        )
      )
        throw Error('Неверный формат');
      if (pack.project !== G.meta.title && !confirm('Замечания другого проекта. Импортировать?'))
        return;
      const ids = new Set(notes.map((n) => n.id));
      for (let n of pack.notes)
        if (!ids.has(n.id)) {
          notes.push(n);
          ids.add(n.id);
        }
      review();
      persist();
    } catch (e) {
      alert(e.message);
    }
  };
}
function exportPanel() {
  modal(
    'Экспорт ревью',
    '<p>' +
      notes.length +
      ' замечаний. Включены привязки к коду и Git, статус и фрагменты выделенных строк. Данные сохраняются локально.</p><div class="row">' +
      btn('Markdown ↓', 'md', 'accent') +
      btn('JSON ↓', 'json', 'border') +
      btn('Граф JSON ↓', 'graph', 'border') +
      '</div>',
  );
}
function saveAs(filename, data, type) {
  if (!snapshot && !browserHost) {
    request('/save', { name: filename, data })
      .then((ok) => {
        if (ok) panel.close();
      })
      .catch((e) => alert(e.message));
    return;
  }
  const url = URL.createObjectURL(new Blob([data], { type })),
    a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}
function download(format) {
  const m = G.meta,
    prefix = m.title.replace(/[^\w.-]+/g, '_');
  if (format === 'graph')
    return saveAs(prefix + '.graph.json', JSON.stringify(G, null, 2), 'application/json');
  const json = {
    format: 'scope-review/1',
    project: m.title,
    ...(m.remote ? { remote: m.remote } : {}),
    generated: new Date().toISOString(),
    base: m.base,
    head: m.head,
    branch: m.branch,
    notes,
  };
  if (format === 'json')
    return saveAs(prefix + '.review.json', JSON.stringify(json, null, 2), 'application/json');
  const literal = (s) =>
    String(s || '')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  const md = [
    '# Ревью · ' + literal(m.title),
    ...(m.remote ? ['', m.remote.link] : []),
    '',
    'База ' + m.base + ' → ' + m.head + (m.committed ? '' : ' + локальные изменения'),
    '',
  ];
  for (const n of notes) {
    const t = n.target;
    md.push(
      '## ' +
        (n.done ? '[x]' : '[ ]') +
        ' ' +
        literal(n.severity) +
        ' · ' +
        literal(locationText(t)),
      '',
      literal(n.message),
      '',
      'Снимок ' + t.head + ' · ' + literal(t.symbol),
      '',
    );
    for (const reply of n.replies || []) md.push('**Ответ**', '', literal(reply.message), '');
    if (t.side === 'old') md.push('До изменения', '');
    if (t.relation) md.push('Цель ' + literal(t.relation.path) + ' L' + t.relation.line, '');
    if (t.snippet) md.push(...t.snippet.split('\n').map((l) => '    ' + l), '');
  }
  saveAs(prefix + '.review.md', md.join('\n'), 'text/markdown');
}
$('review').onclick = review;
$('export').onclick = exportPanel;
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const [action, arg] = b.dataset.act.split('-'),
    i = Number(arg),
    n = notes[i];
  switch (action) {
    case 'close':
      panel.close();
      break;
    case 'closeCode':
      if (dropDraft()) source.close();
      break;
    case 'nextChanged':
      if (dropDraft()) nextFile(N[sourceId].file);
      break;
    case 'compare':
      comparePicker(chosen);
      break;
    case 'focus':
      setOrbit(false);
      focus(chosen);
      break;
    case 'code':
      showCode(chosen);
      break;
    case 'goto':
      panel.close();
      select(i, true);
      if (N[i].file != null) showCode(i);
      break;
    case 'in':
    case 'out':
    case 'local':
      connections(inspect.lists[action]);
      break;
    case 'trace':
      trace();
      break;
    case 'impact':
      pathsDialog(false);
      break;
    case 'edge':
      connections([i]);
      break;
    case 'site':
      select(E[i].a, true);
      showCode(E[i].a, E[i].line);
      break;
    case 'edgeNote':
      edgeAnnotation(i);
      break;
    case 'annotate':
      annotate(target(chosen));
      break;
    case 'lineNote':
      openComposer(sel);
      break;
    case 'save': {
      const message = $('message').value.trim();
      if (!message) {
        $('message').focus();
        return;
      }
      let note = draft.note || {
        id: Date.now() + '-' + Math.random().toString(36).slice(2),
        created: new Date().toISOString(),
        done: false,
        target: draft.target,
      };
      note.message = message;
      note.severity = $('severity').value;
      note.updated = new Date().toISOString();
      if (!draft.note) notes.push(note);
      panel.close();
      persist();
      break;
    }
    case 'around':
      if (!dropDraft()) break;
      source.close();
      select(sourceId, true);
      setOrbit(true);
      break;
    case 'map':
      if (!dropDraft()) break;
      source.close();
      setOrbit(false);
      select(sourceId, true);
      break;
    case 'ast':
      toggleAst();
      break;
    case 'done':
      n.done = !n.done;
      review();
      persist();
      break;
    case 'delete':
      if (confirm('Удалить замечание?')) {
        notes.splice(i, 1);
        review();
        persist();
      }
      break;
    case 'edit':
      annotate(n.target, n);
      break;
    case 'note': {
      const t = n.target;
      const matches = N.filter(
        (v) =>
          v.path === t.path &&
          v.name === t.symbol &&
          v.top != null &&
          (!t.qualified || v.qual === t.qualified),
      );
      let k = matches.length === 1 ? matches[0].id : -1;
      if (k === -1) k = F.findIndex((f) => f.path === t.path);
      if (k === -1 && reviewMode && rawGraph.files.some((f) => f.path === t.path)) {
        mode(false);
        k = F.findIndex((f) => f.path === t.path);
      }
      if (k === -1) {
        alert(
          rawGraph.files.some((f) => f.path === t.path)
            ? 'Файл скрыт настройками слоёв'
            : 'Файла больше нет в этом снимке',
        );
        break;
      }
      panel.close();
      select(k, true);
      if (N[k].file != null) {
        if (t.kind === 'lines' || t.kind === 'edge')
          showCode(k, t.start, t.side === 'old', t.end, t);
        else if (matches.length === 1) showCode(k);
        else stale(t, k);
      }
      break;
    }
    case 'import':
      $('upload').click();
      break;
    case 'export':
      exportPanel();
      break;
    case 'json':
    case 'md':
    case 'graph':
      download(action);
      break;
    case 'help':
      help();
      break;
    case 'settings':
      settings();
      break;
    case 'fetch': {
      const review = $('url').value.trim();
      if (!review) {
        $('url').focus();
        break;
      }
      scan({ review, base: $('base').value.trim() || 'HEAD', committed: true });
      break;
    }
    case 'rescan':
      scan({ base: $('base').value.trim() || 'HEAD', committed: $('committed').checked });
      break;
    case 'choose':
      sourcePicker();
      break;
    case 'pick':
      if (browserHost) chooseFolder();
      else scan({ pick: true });
      break;
  }
});
window.onkeydown = (e) => {
  if (
    !$('busy').hidden ||
    panel.open ||
    source.open ||
    e.target.matches('input,textarea,select') ||
    !G
  )
    return;
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
    e.preventDefault();
    textSearch();
    return;
  }
  if (e.code === 'Enter' && e.target === document.body && N[chosen]) {
    if (N[chosen].file != null) showCode(chosen);
    else focus(chosen);
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    $('find').focus();
  }
  if (e.altKey && e.key === 'ArrowLeft') {
    e.preventDefault();
    backView();
    return;
  }
  if (e.code === 'KeyG' && !e.ctrlKey && !e.metaKey && !e.altKey) toggleFull();
  if (e.key === 'Escape' && document.body.classList.contains('full')) toggleFull();
  if (e.code === 'KeyF' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    setOrbit(false);
    fit();
  }
  if (e.code === 'KeyO' && !e.ctrlKey && !e.metaKey && !e.altKey) setOrbit(!orbit);
  if (e.key === '+') zoom(1.3);
  if (e.key === '-') zoom(0.75);
};
bindWorkbench();
bindMap();
panel.addEventListener('cancel', (e) => {
  if (!G || $('remotePhase')) e.preventDefault();
});
panel.addEventListener('close', () => {
  if ($('readToken')) $('readToken').value = '';
});
if (browserHost) connectBrowser();
else if (!snapshot && chooseSource) {
  document.body.classList.add('landing');
  $('busy').hidden = true;
  if (desktop) updateTabs().then(() => sourcePicker());
  else sourcePicker();
} else scan();

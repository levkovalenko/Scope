'use strict';
// A filtered view remaps indices but always requests source by its original file ID.
let rawGraph,
  rankBins,
  searchLimit = 120,
  orbit = false,
  orbitPage = [0, 0],
  grouping = 'auto',
  depth = 1,
  reviewed = {},
  reviewKey;
const defaultLayers = () => ({
  tests: true,
  third: true,
  generated: true,
  strict: false,
  typed: false,
  architecture: false,
});
let layers = defaultLayers();
const guess = (e) =>
  [
    'member',
    'inferred',
    'namespace',
    'source-pair',
    'command-arg',
    'wasm-export',
    'ffi-call',
    'native-type',
  ].includes(e.proof);
const proofNames = {
  'ffi-call': 'Граница языков · экспорт и имя C-символа',
  'rust-analyzer': 'rust-analyzer · статическое объявление',
  clangd: 'clangd · статическое объявление',
  'clang-include': 'clangd · подключённый заголовок',
  'native-type': 'Ссылка на объявленный тип · по имени в области видимости',
  'source-pair': 'Скомпилированный модуль · одноимённый исходник TypeScript',
  'command-arg': 'Аргумент команды Rust · уникальное имя файла',
  'wasm-export': 'WebAssembly · имя экспорта Blood (статическое сопоставление)',
  ffi: 'Символ из манифеста Blood',
  include: 'Rust · встроенный исходник',
  'rust-path': 'Rust · путь к функции модуля',
  extends: 'Наследование',
  implements: 'Реализация интерфейса',
  annotation: 'Ссылка на тип',
  ts: 'TypeScript · разрешённая сигнатура',
  'ts-path': 'TypeScript · модуль',
  pyright: 'Pyright · объявление',
  path: 'путь импорта',
  import: 'имя в импорте',
  alias: 'алиас или модуль',
  owner: 'метод класса',
  member: 'эвристика по имени метода',
  inferred: 'предполагаемый тип переменной',
  local: 'имя в файле',
  namespace: 'пространство имён',
};
function filteredGraph(g, options, changes = false, reveal = null) {
  const allow = (p) =>
    !(
      options.tests &&
      /(^|\/)(__tests__|tests?|tests?-integration|testdata|fixtures|examples|benches|benchmarks|spec)(\/|$)|(^|\/)test_[^/]+|[._](spec|test|tests)\.\w+$/i.test(
        p,
      )
    ) &&
    !(
      options.third &&
      /(^|\/)(third[_-]?party|external|deps|vendored|packages_external)(\/|$)/i.test(p)
    ) &&
    !(
      options.generated &&
      /(^|\/)(__generated__|generated|gen|out)(\/|$)|\.(gen|g|pb|generated|g\.i)\.|_pb2\.py$/i.test(
        p,
      )
    );
  const ids = new Int32Array(g.nodes.length).fill(-1),
    nodes = [],
    files = [],
    edges = [];
  g.nodes.forEach((v, i) => {
    if (i < g.files.length) {
      // Changed tests and generated sources always remain reviewable.
      if (
        g.files[i].path !== reveal &&
        !g.files[i].diff.status &&
        (changes || !allow(g.files[i].path))
      )
        return;
      files.push({ ...g.files[i], origin: i });
    } else if (ids[v.parent] < 0) return;
    ids[i] = nodes.length;
    nodes.push(i < g.files.length ? v : { ...v, parent: ids[v.parent] });
  });
  for (const e of g.edges)
    if (
      ids[e.a] >= 0 &&
      ids[e.b] >= 0 &&
      (!options.strict || !guess(e)) &&
      (!options.typed || e.kind !== 'call' || e.types)
    )
      edges.push({ ...e, a: ids[e.a], b: ids[e.b] });
  if (!files.length && g.files.length && (options.tests || options.third || options.generated))
    return filteredGraph(g, { ...options, tests: false, third: false, generated: false }, false);
  const membership = files.map((f) => g.architecture.membership[f.origin]);
  const architecture = {
    membership,
    groups: new Set(membership.filter((k) => k != null)).size,
    isolated: membership.filter((k) => k == null).length,
    source: 'full-snapshot',
  };
  return { ...g, files, nodes, edges, architecture, changesOnly: changes };
}
function layerMenu() {
  const labels = {
    architecture: 'Группировать по зависимостям',
    ...(rawGraph.semantic ? { typed: 'Скрыть вызовы без типов' } : {}),
    tests: 'Скрыть тесты и примеры',
    third: 'Скрыть сторонние библиотеки',
    generated: 'Скрыть сгенерированный код',
    strict: 'Исключить предположительные связи',
  };
  modal(
    'Состав карты',
    '<p>Показано ' +
      F.length +
      ' из ' +
      rawGraph.files.length +
      ' файлов. Изменённые файлы всегда остаются в ревью. Пропущено стандартных деклараций TypeScript · ' +
      (rawGraph.meta.standard_libraries || 0) +
      '.</p>' +
      Object.entries(labels)
        .map(
          ([k, v]) =>
            `<label class="layer"><input type="checkbox" id="opt-${k}" ${layers[k] ? 'checked' : ''}> ${v}</label>`,
        )
        .join('') +
      '<p class="muted">Границы компонент рассчитаны по всем файлам исходного снимка. Фильтры скрывают файлы и связи внутри готового разбиения. Метрики пересчитываются по оставшемуся графу. Даже при строгом отборе возможны ошибки статического анализа.</p><div class="row"><button id="resetLayers">Сбросить</button><span class="space"></span><button class="accent" id="applyLayers">Применить</button></div><div class="amber" id="layerError"></div>',
  );
  $('resetLayers').onclick = () =>
    Object.keys(labels).forEach((k) => ($('opt-' + k).checked = false));
  $('applyLayers').onclick = () => {
    const next = Object.fromEntries(Object.keys(labels).map((k) => [k, $('opt-' + k).checked]));
    const g = filteredGraph(rawGraph, next, reviewMode && !reviewContext);
    if (!g.files.length) {
      $('layerError').textContent = 'Все файлы скрыты. Оставьте хотя бы один слой.';
      return;
    }
    const old = N[chosen],
      was = reviewMode,
      q = $('find').value;
    layers = next;
    panel.close();
    load(g);
    if (was) mode(true);
    const id = N.findIndex(
      (n) =>
        old && n.top != null && n.path === old.path && n.name === old.name && n.start === old.start,
    );
    $('find').value = q;
    if (id >= 0) select(id, true);
    else tree();
  };
}
// Clustering uses the full snapshot. Filters project membership onto the visible files.
function architectureRoots(group) {
  const membersById = new Map(),
    sizes = new Map(),
    namesUsed = new Set(),
    fileGroup = [];
  const idf = F.map(
    (f) =>
      new Set(
        f.path
          .split('/')
          .slice(0, -1)
          .map((s) => s.replace(/_tests$/, ''))
          .filter(
            (s) =>
              !/^(src|tests?|__tests__|packages|contrib|examples|fixtures|common|lib|include|generated|dist|thirdparty|node|browser|index|core|public|private|internal)$/i.test(
                s,
              ),
          ),
      ),
  );
  for (const set of idf) for (const key of set) sizes.set(key, (sizes.get(key) || 0) + 1);
  G.architecture.membership.forEach((gid, i) => {
    if (!membersById.has(gid)) membersById.set(gid, []);
    membersById.get(gid).push(i);
  });
  const result = [];
  const entries = [...membersById].sort(([a, f], [b, g]) =>
    a == null ? 1 : b == null ? -1 : g.length - f.length,
  );
  for (const [gid, files] of entries) {
    const freq = new Map();
    for (const i of files) for (const k of idf[i]) freq.set(k, (freq.get(k) || 0) + 1);
    const score = (k) => freq.get(k) * Math.log(1 + F.length / sizes.get(k));
    const key = [...freq.keys()]
      .sort((a, b) => score(b) - score(a))
      .find((k) => !namesUsed.has(k) && freq.get(k) > 1);
    let name = gid == null ? 'Без связей' : key || N[files[0]].name;
    if (namesUsed.has(name)) name += ' · ' + (gid + 1);
    namesUsed.add(name);
    const id = group(
      name,
      '@' + (gid == null ? 'isolated' : 'component/' + gid),
      null,
      gid == null ? 'islands' : 'component',
    );
    const n = N[id];
    n.kids = files.slice();
    n.stats = {
      files,
      internal: 0,
      incoming: 0,
      outgoing: 0,
      bridges: new Map(),
      degree: new Map(),
      pairs: new Set(),
      cross: new Set(),
    };
    for (const i of files) {
      N[i].parent = id;
      fileGroup[i] = id;
    }
    result.push(id);
  }
  E.forEach((e, i) => {
    const a = N[e.a].file,
      b = N[e.b].file;
    if (a === b || F[a].diff.status === 'D' || F[b].diff.status === 'D') return;
    const source = fileGroup[a],
      dest = fileGroup[b],
      s = N[source].stats,
      t = N[dest].stats;
    const pair = Math.min(a, b) * F.length + Math.max(a, b);
    if (source === dest) {
      s.internal++;
      if (!s.pairs.has(pair)) {
        s.pairs.add(pair);
        for (const f of [a, b]) s.degree.set(f, (s.degree.get(f) || 0) + 1);
      }
    } else {
      s.outgoing++;
      t.incoming++;
      for (const [data, other] of [
        [s, dest],
        [t, source],
      ]) {
        data.cross.add(pair);
        if (!data.bridges.has(other)) data.bridges.set(other, []);
        data.bridges.get(other).push(i);
      }
    }
  });
  // Keep the large components individually addressable on the overview.
  const isolated = N[result.at(-1)]?.kind === 'islands' ? result.pop() : null;
  if (result.length > 13) {
    const tail = result.splice(12);
    const other = group('Ещё ' + fmt(tail.length) + ' групп', '@more', null, 'group');
    N[other].kids = tail;
    for (const id of tail) N[id].parent = other;
    result.push(other);
  }
  if (isolated != null) result.push(isolated);
  return result;
}
function componentInfo(n) {
  if (n.kind === 'islands')
    return '<div class="block"><h3>Вне групп</h3><p class="muted">У файлов нет найденных межфайловых связей в активном снимке. Сюда также попадают удалённые файлы.</p></div>';
  if (n.kind !== 'component') return '';
  const s = n.stats,
    inside = s.pairs.size,
    outside = s.cross.size;
  const fraction = inside + outside ? Math.round((100 * inside) / (inside + outside)) : 0;
  const hubs = [...s.degree].sort((a, b) => b[1] - a[1]).slice(0, 3);
  const links = [...s.bridges].sort((a, b) => b[1].length - a[1].length);
  return `<div class="block archStats"><div class="row"><h3>Связи файлов</h3><span class="space"></span><button class="green" id="whyGroup">Как собрана?</button></div>
    <div class="bar"><i style="width:${fraction}%"></i></div>
    <div class="row"><span>${fmt(inside)} внутри</span><span class="space"></span><span>${fmt(outside)} наружу</span></div>
    ${hubs.length ? '<h3>Центральные файлы</h3>' : ''}
    ${hubs.map(([id, k]) => btn('<span class="trim">' + esc(N[id].path.split('/').slice(-2).join('/')) + '</span><small>' + fmt(k) + ' ↗</small>', 'goto-' + id, 'list')).join('')}
    ${links.length ? '<h3>Связи с группами</h3>' : ''}
    ${links
      .slice(0, 4)
      .map(([id, ids]) => {
        let out = 0;
        for (const j of ids) if (within(E[j].a, n.id)) out++;
        return `<button class="list" data-bridge="${id}"><span class="trim">${esc(N[id].name)}</span><small>↙ ${fmt(ids.length - out)}　↗ ${fmt(out)}</small></button>`;
      })
      .join('')}
    </div>`;
}
function explainGroup() {
  const s = N[chosen].stats;
  modal(
    'Как собрана компонента',
    `<p>Scope нашёл <b>${fmt(rawGraph.architecture.groups)}</b> групп в полном снимке. Алгоритм Лувена объединяет файлы по плотности связей. Название берётся из характерных путей уже после группировки.</p>
  <p>У выбранной группы <b>${fmt(s.files.length)}</b> видимых файлов. Между ними ${fmt(s.internal)} обращений. Извне приходит ${fmt(s.incoming)}, наружу уходит ${fmt(s.outgoing)}. Полоска показывает долю внутренних пар файлов среди всех связанных пар, касающихся группы.</p>
  <p>В разделе «Центральные файлы» указано, со сколькими соседями внутри группы связан файл. Нажмите на соседнюю группу в списке связей, чтобы увидеть места вызовов и импортов.</p>
  <p class="muted">Вызов с определённой целью весит больше импорта. Вес повторов ограничен. После анализа типов группы строятся заново. Фильтры скрывают файлы и связи внутри готового разбиения. Границы стоит сверить с кодом.</p>`,
  );
}
function refreshView(g, restore = true) {
  const wasOrbit = orbit;
  const old = N[chosen],
    was = reviewMode,
    q = $('find').value;
  load(g);
  if (was) mode(true);
  $('find').value = q;
  const id =
    restore && old?.file != null
      ? N.findIndex(
          (n) =>
            n.top != null && n.path === old.path && n.name === old.name && n.start === old.start,
        )
      : -1;
  if (id >= 0) select(id, true);
  else tree();
  if (wasOrbit) setOrbit(true);
}
function chooseMap(architecture) {
  const changed = architecture !== layers.architecture;
  layers.architecture = architecture;
  setOrbit(false);
  if (changed) refreshView(G);
}
let checking = false,
  pendingGraph = null,
  typeError = '',
  reviewContext = false;
function autoCheck() {
  if (typePolicy !== null) return typePolicy;
  try {
    return localStorage.getItem('scope.autoTypes') !== 'off';
  } catch {
    return true;
  }
}
function autoControl() {
  if (snapshot || typePolicy !== null) return;
  panel.insertAdjacentHTML(
    'beforeend',
    '<label class="layer"><input type="checkbox" id="autoTypes"> Проверять типы при открытии и обновлении проекта</label>',
  );
  $('autoTypes').checked = autoCheck();
  $('autoTypes').onchange = () => {
    try {
      localStorage.setItem('scope.autoTypes', $('autoTypes').checked ? 'on' : 'off');
    } catch {
      notify('Настройка недоступна');
    }
  };
}
function applyPending() {
  if (!pendingGraph || panel.open || source.open || !$('busy').hidden) return;
  rawGraph = pendingGraph;
  pendingGraph = null;
  refreshView(filteredGraph(rawGraph, layers, reviewMode && !reviewContext));
  notify(
    rawGraph.semantic?.engines?.some((s) => s.status !== 'ok')
      ? 'Типы проверены частично · подробности в меню «Типы»'
      : 'Типы проверены · карта обновлена',
  );
}
function staticSummary() {
  const ids = [];
  for (const [i, e] of E.entries())
    if (
      [
        'native-type',
        'wasm-export',
        'ffi-call',
        'clang-include',
        'ffi',
        'rust-path',
        'include',
        'source-pair',
        'command-arg',
      ].includes(e.proof)
    )
      ids.push(i);
  if (!ids.length) return;
  panel.insertAdjacentHTML(
    'beforeend',
    '<h3>Статические связи</h3><p class="muted">Ссылки на типы Rust, Blood и C++, встроенные файлы и межъязыковые вызовы. Знак ≈ отмечает предположительные цели.</p><button class="border wide" id="staticLinks">Посмотреть связи · ' +
      fmt(ids.length) +
      ' ↗</button>',
  );
  $('staticLinks').onclick = () => connections(ids);
}
function engineReport(r) {
  const states = { ok: 'готово', failed: 'ошибка', budget: 'лимит времени', missing: 'не найден' };
  return (r.engines || [])
    .map(
      (
        s,
      ) => `<p><b class="${s.status === 'ok' ? 'green' : 'amber'}">${esc(s.name)} · ${states[s.status]}</b><br>Файлы ${fmt(s.files)} из ${fmt(s.total)} · целей ${fmt(s.hits)}
 ${s.name === 'clangd' ? ' <br>В базе компиляции · ' + fmt(s.configured) + ' · пропущено записей и параметров · ' + fmt(s.ignored) : ''}
 ${s.status === 'ok' ? '' : '<br>Для непроверенных файлов оставлены статические связи.'}</p>`,
    )
    .join('');
}
function updateCycles() {
  const b = $('cycles');
  const c = rawGraph.cycles?.[layers.strict ? 'strict' : 'inclusive'];
  b.hidden = !c;
  if (!c) return;
  b.classList.toggle('amber', !!c.new_pairs);
  b.textContent = 'Циклы · ' + (c.new_pairs ? '+' + fmt(c.new_pairs) : 'без новых');
  b.title = 'Новые зависимости, замыкающие цикл · ' + fmt(c.new_pairs);
  b.onclick = () => cycleDialog(c);
}
function cycleDialog(c) {
  const main = c.paths.filter((p) => !p.internal).length;
  modal(
    'Циклические зависимости',
    `
 <div class="typeCards"><div><strong class="amber">${fmt(c.new_pairs)}</strong>Новые связи между группами</div><div><strong>${fmt(c.internal_pairs)}</strong>Связи внутри старых циклов</div><div><strong>${fmt(c.before)} → ${fmt(c.components)}</strong>Группы с циклами</div></div>
 ${c.paths.length ? '<p>Плюс отмечает новую зависимость. Нажмите на любой шаг, чтобы открыть строку в коде.</p>' : ''}
 <div id="routes"></div>
 <p class="muted">Сравнение всех файлов по быстрому графу ${layers.strict ? 'без эвристик' : 'с эвристиками'}. Настройка доступна в слоях. Второй проход по типам не меняет это сравнение. Для одной пары файлов показан один путь.${c.paths.length < c.new_pairs + c.internal_pairs ? ' Показано первых ' + c.paths.length + ' путей.' : ''}</p>`,
  );
  const block = (p, i) =>
    `<section class="cycleRoute">${p.steps.map((s, j) => `<button data-route="${i}" data-step="${j}"><span>${j ? j + 1 : '+'}</span><div><b>${esc(s.from)}:${s.line}</b> → ${esc(s.to)}<br><small>${esc(proofNames[s.proof] || s.kind)}</small></div></button>`).join('')}</section>`;
  const routes = c.paths.map(block);
  $('routes').innerHTML =
    routes.slice(0, main).join('') || '<p class="green">Новых циклов между группами нет.</p>';
  if (main < routes.length)
    $('routes').insertAdjacentHTML(
      'beforeend',
      '<details><summary>Новые связи внутри существующих циклов · ' +
        fmt(c.internal_pairs) +
        '</summary>' +
        routes.slice(main).join('') +
        '</details>',
    );
  $('routes').onclick = (ev) => {
    const el = ev.target.closest('button[data-route]');
    if (!el) return;
    const step = c.paths[+el.dataset.route].steps[+el.dataset.step];
    panel.close();
    if (!F.some((f) => f.path === step.from)) {
      if (reviewMode) reviewContext = true;
      refreshView(filteredGraph(rawGraph, layers, false, step.from));
    }
    const id = F.findIndex((f) => f.path === step.from);
    if (id < 0) return notify('Файл скрыт настройками слоёв');
    select(id, true);
    showCode(id, step.line);
  };
}
function typeDialog() {
  const r = G.semantic;
  const policy = nativeInMemory(G.meta)
    ? '<p class="amber">Для этого снимка Rust и C++ разобраны статически. Чтобы уточнить типы, откройте ссылку повторно с разрешением на временные файлы.</p>'
    : '';
  if (checking) {
    modal(
      'Анализ типов в фоне',
      '<p id="phase">Идёт проверка исходников. Карту и код можно просматривать.</p><button id="cancelTypes" class="border">Остановить</button>',
    );
    $('cancelTypes').onclick = async () => {
      $('cancelTypes').disabled = true;
      await request('/types/cancel', {});
      panel.close();
    };
    autoControl();
    return;
  }
  if (!r) {
    const canRun = !snapshot && rawGraph.files.some((f) => supportsTypes(f, rawGraph.meta));
    modal(
      'Анализ типов',
      `${policy}<p>Для Python работает Pyright, для JavaScript и TypeScript — TypeScript Compiler API, для Rust — rust-analyzer, для C++ — clangd. Два последних читают временную копию исходников. Scope не запускает сборку проекта.</p>
      <p>У вызовов появятся сигнатуры и типы. Для обработанных файлов прежние связи по именам заменятся результатами анализа. Компоненты и метрики обновятся.</p>
      <p class="muted">Для Blood доступны статические связи. Для Rust отключены build.rs и процедурные макросы, для C++ используется разрешённая часть базы компиляции. Проверка большого проекта может занять несколько минут. Лимит времени — 6 минут.</p>
      ${canRun ? '<button id="runTypes" class="accent wide">Проверить весь снимок</button>' : snapshot ? 'Этот снимок сохранён без типов. Используйте --semantic при экспорте.' : policy ? '' : 'В проекте нет подходящих файлов.'}`,
    );
    staticSummary();
    if (typeError)
      panel.insertAdjacentHTML('beforeend', '<p class="amber">' + esc(typeError) + '</p>');
    autoControl();
    if (canRun) $('runTypes').onclick = runTypes;
    return;
  }
  const ids = [];
  E.forEach((e, i) => {
    if (e.types) ids.push(i);
  });
  modal(
    'Анализ типов',
    `<div class="typeCards"><div><strong>${fmt(r.resolved)}</strong>Цели в проекте</div><div><strong>${fmt(r.checked)}</strong>Проверенные файлы</div><div><strong>${(r.elapsed / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} с</strong>второй проход</div></div>
   <p>В полном снимке для ${fmt(r.resolved)} из ${fmt(r.calls)} вызовов найдены объявления. Остальные включают внешние зависимости, неоднозначные и динамические обращения. До проверки было ${fmt(r.previous)} связей вызова в этих файлах.</p>
   <p>Ссылок на типы, базовые классы и интерфейсы · ${fmt(r.references)}<br>Файлы Pyright · ${fmt(r.python)}<br>Файлы TypeScript / JavaScript · ${fmt(r.web)}</p>
   ${policy}${engineReport(r)}<p class="muted">Пропущено файлов · ${fmt(r.skipped)}. Ошибок обработки вызовов · ${fmt(r.errors)}. Unknown и any означают, что часть типов неизвестна. Объявление интерфейса может иметь несколько реализаций. Для Blood доступны статические ссылки и экспорты.</p>
   <button id="allTypes" class="accent wide">Вызовы с типами на карте · ${fmt(ids.length)} ↗</button>`,
  );
  autoControl();
  staticSummary();
  $('allTypes').onclick = () => connections(ids);
}
async function runTypes() {
  if (checking || snapshot) return;
  panel.close();
  checking = true;
  typeError = '';
  $('types').textContent = 'Типы …';
  const start = Date.now(),
    initial = rawGraph;
  let polling = false;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const count = await request('/types/status');
      if (checking && initial === rawGraph && $('phase'))
        $('phase').textContent =
          'Проверено файлов · ' +
          fmt(count) +
          ' / ' +
          Math.round((Date.now() - start) / 1000) +
          ' с';
    } catch {
    } finally {
      polling = false;
    }
  }, 900);
  try {
    const next = await request('/types', {});
    if (initial !== rawGraph) return;
    pendingGraph = next;
    if ($('phase')) panel.close();
  } catch (e) {
    if (initial !== rawGraph) return;
    typeError = e.message;
    if ($('phase')) panel.close();
    notify('Осталась быстрая карта · ' + typeError);
  } finally {
    clearInterval(timer);
    checking = false;
    if (initial === rawGraph) {
      $('types').textContent = pendingGraph ? 'Типы ✓' : 'Типы';
      applyPending();
    }
  }
}
function typeEvidence(e) {
  const t = e.types;
  if (!t) return '';
  return `<div class="typeProof">${t.receiver ? '<div>Тип объекта <b>' + esc(t.receiver) + '</b></div>' : ''}
    <code>${esc(fullname(N[e.b]))} ${esc(t.signature)}</code>
    <div>Результат <b>${esc(t.result)}</b></div>
    ${t.contract ? '<small class="amber">Статическое объявление. Конкретная реализация зависит от объекта.</small>' : ''}</div>`;
}

function rankOf(a, v) {
  let l = 0,
    r = a.length;
  while (l < r) {
    const i = (l + r) >>> 1;
    if (a[i] <= v) l = i + 1;
    else r = i;
  }
  return a.length - l + 1;
}
function rankText(id, symbol) {
  const v = symbol ? metrics.symbol[id] : sumRank(id);
  if (!symbol && N[id].kind !== 'file')
    return (100 * v).toLocaleString('ru-RU', { maximumSignificantDigits: 3 }) + '%';
  return '№ ' + fmt(rankOf(rankBins[+symbol], v));
}
function rankDialog() {
  const symbol = inspect.symbol,
    v = symbol ? metrics.symbol[chosen] : sumRank(chosen),
    a = rankBins[+symbol],
    r = rankOf(a, v);
  modal(
    'PageRank',
    (!symbol && N[chosen].kind !== 'file'
      ? '<p>Сумма по файлам блока</p>'
      : '<p>Место <b>' +
        fmt(r) +
        ' из ' +
        fmt(a.length) +
        '</b> среди ' +
        (symbol ? 'символов' : 'файлов') +
        '. Верхние ' +
        ((100 * r) / a.length).toLocaleString('ru-RU', { maximumSignificantDigits: 3 }) +
        '%.</p>') +
      '<h2 class="green">' +
      (v * 100).toLocaleString('ru-RU', { maximumSignificantDigits: 6 }) +
      '%</h2><p>Одинаковые значения делят одно место. Результат зависит от активных слоёв и найденных статических связей.</p>' +
      btn('Как считаются остальные метрики', 'help', 'border'),
  );
}
function riskBadge(ids) {
  let n = 0;
  for (const i of ids) if (guess(E[i])) n++;
  return n
    ? '<button class="amber wide" id="confidence">≈ ' + fmt(n) + ' предположительных ↗</button>'
    : '';
}
function fullname(n) {
  const names = [n.name];
  let p = n.parent;
  while (p != null && N[p].kind !== 'file') {
    if (N[p].kind !== 'group' && N[p].kind !== 'dir') names.unshift(N[p].name);
    p = N[p].parent;
  }
  return names.join('.');
}
function searchIndex() {
  for (const n of N) {
    if (n.top == null || n.kind === 'group') continue;
    n.key = n.name.toLowerCase();
    n.qual = n.file == null || n.kind === 'file' ? n.key : fullname(n).toLowerCase();
    n.rel =
      n.file == null
        ? n.path.toLowerCase()
        : n.kind === 'file'
          ? n.path.toLowerCase()
          : N[n.file].rel;
  }
}
function tree() {
  const q = $('find').value.trim().toLowerCase().replaceAll('::', '.'),
    html = [],
    limit = searchLimit;
  const pathVisible = !!q || reviewMode;
  let found = 0;
  function row(id, level, rec) {
    const n = N[id];
    if (reviewMode && !n.change) return;
    found++;
    if (found <= limit) {
      const diff = n.change ? '<span class="change-dot" title="Есть изменения"></span>' : '';
      let line = n.path;
      if (n.kind === 'file')
        line = n.path.includes('/') ? n.path.slice(0, n.path.lastIndexOf('/')) : './';
      const text = q && n.file != null && n.kind !== 'file' ? fullname(n) : n.name;
      const title = esc(n.path + (n.start ? ' · L' + n.start : ''));
      html.push(
        `<button title="${title}" data-node="${id}" class="${chosen === id ? 'cur' : ''} ${pathVisible ? 'result' : ''}" style="padding-left:${6 + level * 12}px"><span data-expand="${id}" class="count">${n.kids.length && rec ? (opened.has(id) ? '▾' : '▸') : '·'}</span>${icon(n)}<span class="trim">${esc(text)}${pathVisible ? '<small>' + esc(line) + '</small>' : ''}</span>${n.kind === 'file' && reviewMode && seenFile(id) ? '<b class="green">✓</b>' : diff}${n.file == null ? '<span class="count">' + (n.nf || n.kids.length) + '</span>' : ''}</button>`,
      );
    }
    if (rec && opened.has(id)) n.kids.forEach((k) => row(k, level + 1, true));
  }
  if (q) {
    const hits = [],
      words = q.split(/\s+/),
      split = q.lastIndexOf(':'),
      path = split >= 0 ? q.slice(0, split) : '',
      term = split >= 0 ? q.slice(split + 1) : q;
    for (const n of N) {
      if (!n.key || (reviewMode && !n.change) || (path && !n.rel.includes(path))) continue;
      let score =
        n.qual === term
          ? 0
          : n.key === term
            ? 1
            : n.rel === term && n.kind === 'file'
              ? 2
              : n.qual.endsWith('.' + term)
                ? 3
                : n.key.startsWith(term)
                  ? 4
                  : n.qual.includes(term)
                    ? 5
                    : n.kind === 'file' && n.rel.includes(term)
                      ? 6
                      : words.length > 1 &&
                          words.every((w) => n.rel.includes(w) || n.qual.includes(w))
                        ? 7
                        : 0;
      if (score === 0 && n.qual !== term) continue;
      const extra = /(^|\/)(__tests__|tests?|fixtures|examples|thirdparty|benches)\//i.test(n.rel)
        ? 1
        : 0;
      hits.push({ score: score * 3 + extra, id: n.id });
    }
    if (!hits.length && term.length >= 3 && !path && !reviewMode && /^[\w]+$/.test(q)) {
      for (const n of N) {
        if (!n.key) continue;
        let j = 0;
        for (const c of n.key) if (c === q[j]) j++;
        if (j === q.length) hits.push({ id: n.id, score: n.key.length });
      }
    }
    hits.sort(
      (a, b) => a.score - b.score || N[a.id].rel.length - N[b.id].rel.length || a.id - b.id,
    );
    for (const { id } of hits) row(id, 0, false);
  } else if (reviewMode) {
    for (let i = 0; i < F.length; i++) row(i, 0, true);
  } else roots.forEach((id) => row(id, 0, true));
  const changed = F.filter((f) => f.diff.status);
  $('progress').hidden = !reviewMode;
  if (reviewMode)
    $('progress').innerHTML =
      'Просмотрено <b>' +
      changed.filter((f) => reviewed[f.path] === f.revision && f.revision).length +
      ' / ' +
      changed.length +
      '</b><button id="nextFile">Далее →</button>' +
      '<button class="contextToggle" id="diffContext">' +
      (reviewContext ? 'Только изменённые' : 'Показать весь граф') +
      '</button>';
  $('resultCount').hidden = !q;
  $('resultCount').innerHTML = q
    ? '<div class="hits">Найдено · ' +
      fmt(found) +
      '<button id="fullText" class="green" title="Ctrl + Shift + F">В коде ↗</button></div>'
    : '';
  $('tree').innerHTML =
    (html.join('') || '<p class="block muted">Ничего не найдено</p>') +
    (found > limit
      ? '<button data-more class="green">Показать ещё · ' + fmt(found - limit) + '</button>'
      : '');
}

// Review state is scoped to the comparison. Locally edited files lose their check mark.
function loadReview() {
  const oldKey = 'scope.seen.v1.' + storage + '.' + G.meta.base + '.' + G.meta.head;
  reviewKey = 'scope.seen.v2.' + storage;
  try {
    reviewed =
      JSON.parse(localStorage.getItem(reviewKey) || localStorage.getItem(oldKey) || '{}') || {};
  } catch {
    reviewed = {};
  }
}
function seenFile(i) {
  const f = F[i];
  return !!f.revision && reviewed[f.path] === f.revision;
}
function reviewBtn(id) {
  return (
    '<button class="border seen ' +
    (seenFile(id) ? 'green' : '') +
    '" data-seen="' +
    id +
    '">' +
    (seenFile(id) ? '✓ Просмотрено' : 'Отметить просмотренным') +
    '</button>'
  );
}
function toggleSeen(id) {
  let f = F[id];
  if (seenFile(id)) delete reviewed[f.path];
  else reviewed[f.path] = f.revision;
  try {
    localStorage.setItem(reviewKey, JSON.stringify(reviewed));
  } catch {
    notify('Отметка доступна до закрытия окна');
  }
  tree();
  inspect();
  if (source.open) $('codehead').querySelector('[data-seen]').outerHTML = reviewBtn(id);
}
function nextFile(start, onlyUnseen = true) {
  for (let j = 1; j <= F.length; j++) {
    const i = (start + j) % F.length;
    if (F[i].diff.status && (!onlyUnseen || !seenFile(i))) {
      select(i, true);
      showCode(i);
      return;
    }
  }
  notify('Все изменённые файлы просмотрены');
}
function hunk(step) {
  if (!$('delta').checked) $('delta').click();
  const changes = Array.from($('code').querySelectorAll('.added,.removed'));
  const blocks = changes.filter((v, i) => !i || v.previousElementSibling !== changes[i - 1]);
  if (!blocks.length) return;
  const active = $('l' + (sel.old ? 'o' : 'n') + sel.first);
  const prior = blocks.filter((v) => v.offsetTop <= (active?.offsetTop ?? 0)).length - 1;
  const block = blocks[(prior + step + blocks.length) % blocks.length],
    old = block.id.startsWith('lo'),
    l = Number(block.id.slice(2));
  codeRange(l, l, old);
  jump(l, old);
}
function sourceLines(d, f, old) {
  if (!old) return d.source.split(/\r?\n/);
  const arr = [];
  for (const [, i, line] of f.diff.removed) arr[i - 1] = line;
  return arr;
}
function makeAnchor(f, range, d) {
  const a = sourceLines(d, f, range.old),
    i = range.first - 1,
    j = range.last;
  return {
    revision: f.revision,
    diff: !!$('delta')?.checked,
    contextBefore: a.slice(Math.max(0, i - 2), i),
    contextAfter: a.slice(j, j + 2),
    whole: j - i <= 20 && a.slice(i, j).join('\n').length <= 1800,
  };
}
function resolveAnchor(t, d, f) {
  if (
    !Number.isSafeInteger(t.start) ||
    !Number.isSafeInteger(t.end) ||
    t.start < 1 ||
    t.end < t.start
  )
    return null;
  const old = t.side === 'old',
    a = sourceLines(d, f, old),
    len = t.end - t.start + 1;
  if (old && t.base !== G.meta.base) return null;
  if (!old && f.diff.status === 'D') return null;
  if (t.revision && t.revision === f.revision && a[t.start - 1] != null && a[t.end - 1] != null)
    return { first: t.start, last: t.end };
  if (!t.snippet?.trim() || t.whole === false || len > 20 || (!t.whole && t.snippet.length >= 1800))
    return null;
  const pieces = t.snippet.split('\n');
  const candidates = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== pieces[0] || i + len > a.length) continue;
    if (
      a
        .slice(i, i + len)
        .filter((x) => x != null)
        .join('\n') !== t.snippet ||
      a[i + len - 1] == null
    )
      continue;
    let score = 0;
    for (const [j, l] of (Array.isArray(t.contextBefore) ? t.contextBefore : []).entries())
      if (l?.trim() && a[i - t.contextBefore.length + j] === l) score++;
    for (const [j, l] of (Array.isArray(t.contextAfter) ? t.contextAfter : []).entries())
      if (l?.trim() && a[i + len + j] === l) score++;
    candidates.push({ first: i + 1, last: i + len, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length === 1 || candidates[0]?.score > candidates[1]?.score
    ? candidates[0]
    : null;
}
function stale(t, id) {
  t.stale = true;
  persist();
  modal(
    'Привязка устарела',
    '<p>Фрагмент изменён, удалён или встречается несколько раз. Старая позиция не выделена.</p><p class="muted">' +
      esc(locationText(t)) +
      '</p><pre class="snippet">' +
      esc(t.snippet) +
      '</pre><button id="openAnyway" class="border">Посмотреть файл</button>',
  );
  $('openAnyway').onclick = () => showCode(N[id].file);
}
// Virtual rows keep a large syntax tree off the layout hot path.
function toggleAst() {
  const el = $('ast');
  el.hidden = !el.hidden;
  if (el.hidden) return;
  const items = detail.ast,
    row = 26;
  let active = 0;
  items.forEach((v, i) => {
    if (v[2] <= sel.first && v[3] >= sel.first) active = i;
  });
  el.innerHTML =
    '<h3>Синтаксис · ' +
    items.length +
    '</h3><div id="astWindow" style="position:relative;height:' +
    items.length * row +
    'px"></div>';
  function renderRows() {
    const first = Math.max(0, Math.floor(el.scrollTop / row) - 20),
      stop = Math.min(items.length, first + Math.ceil(el.clientHeight / row) + 40);
    let out = '';
    for (let i = first; i < stop; i++) {
      const [d, k, a, b] = items[i];
      out += `<button data-ast="${i}" style="position:absolute;top:${i * row}px;height:${row}px;padding-left:${Math.min(116, 6 + 9 * d)}px" class="${a <= sel.first && b >= sel.first ? 'green' : ''}">${esc(k)} <small>${a}–${b}</small></button>`;
    }
    $('astWindow').innerHTML = out;
  }
  el.onscroll = renderRows;
  el.scrollTop = Math.max(0, active * row - el.clientHeight * 0.42);
  renderRows();
}
function paged(title, items, formatter, keywords) {
  modal(
    title,
    '<input type="search" id="listQuery" placeholder="Поиск по пути или имени"><div id="listCount" class="row"></div><div id="listBody"></div>',
  );
  const pageSize = 60;
  let page = 0,
    filtered = items;
  function update() {
    const start = page * pageSize,
      end = Math.min(start + pageSize, filtered.length);
    $('listCount').innerHTML =
      '<small>' +
      fmt(filtered.length ? start + 1 : 0) +
      '–' +
      fmt(end) +
      ' из ' +
      fmt(filtered.length) +
      '</small><span class="space"></span><button id="pageBack" ' +
      (page ? '' : 'disabled') +
      '>← Назад</button><button id="pageNext" ' +
      (end < filtered.length ? '' : 'disabled') +
      '>Далее →</button>';
    $('listBody').innerHTML = filtered.slice(start, end).map(formatter).join('');
    $('pageBack').onclick = () => {
      page--;
      update();
    };
    $('pageNext').onclick = () => {
      page++;
      update();
    };
    panel.scrollTop = 0;
  }
  $('listQuery').oninput = () => {
    let q = $('listQuery').value.toLowerCase();
    filtered = q ? items.filter((i) => keywords(i).toLowerCase().includes(q)) : items;
    page = 0;
    update();
  };
  update();
}
function connections(ids) {
  paged(
    'Связи · ' + ids.length,
    ids,
    (i) => {
      const e = E[i],
        a = N[e.a],
        b = N[e.b];
      return (
        '<div class="note">' +
        relationChip(edgeFamily(e)) +
        ' <strong>' +
        esc(a.name) +
        ' → ' +
        esc(b.name) +
        '</strong><p class="muted">' +
        esc(a.path) +
        ' · L' +
        e.line +
        '<br>→ ' +
        esc(b.path) +
        ' · L' +
        b.start +
        '</p><small class="' +
        (guess(e) ? 'amber' : 'green') +
        '">' +
        (guess(e) ? '≈ Предположение · ' : '') +
        esc(proofNames[e.proof] || e.proof) +
        '</small>' +
        typeEvidence(e) +
        '<details class="edgeSource" data-line-id="' +
        i +
        '"><summary>Строка ' +
        e.line +
        ' в исходнике</summary><code></code></details>' +
        '<div class="row">' +
        btn(
          e.kind === 'call' ? 'Место вызова' : e.kind === 'type' ? 'Место ссылки' : 'Место импорта',
          'site-' + i,
          'border',
        ) +
        btn('Цель', 'goto-' + e.b) +
        btn('＋ Замечание', 'edgeNote-' + i) +
        '</div></div>'
      );
    },
    (i) => {
      const e = E[i];
      return [
        N[e.a].path,
        N[e.a].qual,
        N[e.b].path,
        N[e.b].qual,
        e.types?.receiver,
        e.types?.signature,
        e.types?.result,
        'L' + e.line,
      ].join(' ');
    },
  );
  // Read only explicitly expanded excerpts. Never render project code as markup.
  $('listBody').addEventListener(
    'toggle',
    async (event) => {
      const row = event.target;
      if (!row.open || !row.matches('.edgeSource')) return;
      const code = row.querySelector('code');
      if (code.textContent) return;
      const e = E[+row.dataset.lineId],
        id = N[e.a].file,
        original = F[id].origin ?? id;
      code.textContent = 'Загрузка…';
      try {
        const file = snapshot ? snapshot.details[original] : await request('/file/' + original);
        code.textContent =
          file.source.split(/\r?\n/, e.line)[e.line - 1]?.slice(0, 1800) || 'Строка недоступна';
      } catch {
        code.textContent = 'Не удалось прочитать строку';
      }
    },
    true,
  );
}
function pathsDialog(forward) {
  const k = forward ? kernel(G.nodes.length, metrics.calls, chosen) : inspect.hops;
  const ids = forward ? Array.from(k.order) : impact;
  const title = forward ? 'Цепочки от ' + N[chosen].name : 'Возможное влияние · ' + ids.length;
  if (!ids.length) {
    modal(title, '<p>В этом графе подходящих связей нет. Проверьте слои и полноту разбора.</p>');
    return;
  }
  paged(
    title,
    ids,
    (id) => {
      let chain = [id],
        p = id;
      while (p !== chosen && chain.length < 80) {
        p = k.parent[p];
        if (p >= k.parent.length || (!forward && !inspect.symbol && p >= F.length)) break;
        chain.push(p);
      }
      if (forward) chain.reverse();
      return btn(
        '<span class="pathName">' +
          esc(N[id].path) +
          (N[id].kind !== 'file' ? ' · ' + esc(fullname(N[id])) : '') +
          '<small>' +
          chain.map((i) => esc(N[i].name)).join(' → ') +
          '</small></span>',
        'goto-' + id,
        'list',
      );
    },
    (i) => N[i].path + ' ' + N[i].qual,
  );
}
function trace() {
  pathsDialog(true);
}

// The neighbourhood is independent of the camera and keeps the selected node in view.
let orbitSides = [[], []],
  orbitLimit = 4;
function setOrbit(on) {
  if (on && G?.changesOnly) {
    // Use the full graph when following callers from a restricted diff.
    reviewContext = true;
    refreshView(filteredGraph(rawGraph, layers));
  }
  orbit = !!on;
  $('modeMap').classList.toggle('selectedMode', !orbit && !layers.architecture);
  $('modeComponents').classList.toggle('selectedMode', !orbit && layers.architecture);
  $('modeOrbit').classList.toggle('selectedMode', orbit);
  $('neighbors').hidden = orbit;
  $('density').hidden = orbit;
  $('orbit').hidden = !orbit;
  $('plane').style.visibility = orbit ? 'hidden' : '';
  $('tooltip').hidden = true;
  if (!G) return;
  if (orbit) neighborhood();
  else render();
}
function orbitGroup(id, by) {
  if (by === 'symbol') return id;
  let i = N[id].file;
  if (by === 'file') return i;
  let p = N[i].parent;
  while (p != null && N[p].kind === 'group') p = N[p].parent;
  return p ?? i;
}
function neighborhood() {
  if (!orbit || !N[chosen]) return;
  const type = $('type').value;
  let sides = [inspect.lists.in, inspect.lists.out].map((ids) =>
    ids.filter((i) => !type || edgeFamily(E[i]) === type),
  );
  const fileGraph = N[chosen].kind === 'file' || N[chosen].file == null;
  const project = (v) => (fileGraph ? N[v].file : v);
  const history = (orbitHistory = [new Map(), new Map()]);
  if (depth > 1) {
    const adj = [new Map(), new Map()];
    E.forEach((e, i) => {
      if (type && type !== edgeFamily(e)) return;
      const a = project(e.a),
        b = project(e.b);
      if (a === b) return;
      for (const [s, k] of [
        [0, b],
        [1, a],
      ]) {
        if (!adj[s].has(k)) adj[s].set(k, []);
        adj[s].get(k).push(i);
      }
    });
    sides = sides.map((ids, s) => {
      const edge = (i) => project(s ? E[i].b : E[i].a);
      const seen = new Set(fileGraph ? members(chosen) : [chosen]);
      let next = ids;
      for (let h = 1; h < depth; h++) {
        const front = new Set(next.map(edge));
        for (const id of front) seen.add(id);
        const out = [];
        for (const id of front)
          for (const i of adj[s].get(id) || []) {
            const v = edge(i);
            if (seen.has(v) || within(v, chosen)) continue;
            if (!history[s].has(v)) history[s].set(v, id);
            out.push(i);
          }
        next = out;
      }
      return next;
    });
  }
  orbitSides = sides.map((ids, s) => {
    const by =
      grouping === 'auto'
        ? ids.length > 120
          ? 'module'
          : ids.length > 10 || fileGraph
            ? 'file'
            : 'symbol'
        : grouping;
    const map = new Map();
    for (const i of ids) {
      const e = E[i],
        end = s ? e.b : e.a,
        k = orbitGroup(end, by);
      if (!map.has(k)) map.set(k, { id: k, ids: [], unverified: 0, endpoint: project(end) });
      const item = map.get(k);
      item.ids.push(i);
      if (guess(e)) item.unverified++;
    }
    return Array.from(map.values()).sort(
      (a, b) => b.ids.length - a.ids.length || N[a.id].name.localeCompare(N[b.id].name),
    );
  });
  const options = (all, val) =>
    all
      .map(([v, t]) => `<option value="${v}" ${v === val ? 'selected' : ''}>${t}</option>`)
      .join('');
  $('orbit').innerHTML = `<div class="orbitBar"><label>Группировка <select id="groupMode">${options(
    [
      ['auto', 'Авто'],
      ['module', 'Модули'],
      ['file', 'Файлы'],
      ['symbol', 'Символы'],
    ],
    grouping,
  )}</select></label><label>Расстояние <select id="distance">${options(
    [
      [1, '1 шаг'],
      [2, '2 шага'],
      [3, '3 шага'],
    ],
    depth,
  )}</select></label></div><div id="net"></div><div class="orbitHint">${depth > 1 ? 'Пунктир · косвенные связи. Счётчик открывает крайнее звено цепочки.' : 'Узел меняет центр графа · число открывает места обращений'}</div>`;
  $('groupMode').onchange = (e) => {
    grouping = e.target.value;
    orbitPage = [0, 0];
    neighborhood();
  };
  $('distance').onchange = (e) => {
    depth = +e.target.value;
    orbitPage = [0, 0];
    neighborhood();
  };
  drawOrbit();
}
function drawOrbit() {
  if (!orbit || !$('net')) return;
  const area = $('net'),
    width = area.clientWidth,
    height = area.clientHeight;
  const limit = (orbitLimit = clamp(Math.floor((height - 110) / 87), 2, 7));
  const margin = width > 650 ? 22 : 9,
    gutter = clamp(width * 0.062, 22, 76),
    side = Math.floor((width - 2 * margin - 2 * gutter) * 0.335),
    center = width - 2 * (side + margin + gutter),
    cx = side + margin + gutter,
    mid = Math.round(height / 2);
  const n = N[chosen],
    primary = n.file != null && n.kind !== 'file' ? fullname(n) : n.name;
  let html = `<section class="hub" style="left:${cx}px;width:${center}px;top:${mid}px"><small>${esc(label(chosen))}</small><strong>${esc(primary)}</strong><span>${esc(n.path)}${n.start ? ' · L' + n.start : ''}</span><button class="accent" data-act="${n.file != null ? 'code' : 'focus'}">${n.file != null ? 'Открыть код ↗' : 'На карту'}</button></section>`;
  let paths = '';
  orbitSides.forEach((groups, s) => {
    const total = groups.reduce((a, g) => a + g.ids.length, 0);
    const left = s ? width - margin - side : margin,
      max = Math.ceil(groups.length / limit);
    const pg = (orbitPage[s] = clamp(orbitPage[s], 0, Math.max(0, max - 1))),
      start = pg * limit;
    const subset = groups.slice(start, start + limit);
    const pos = 'left:' + left + 'px;width:' + side + 'px';
    const color = s ? '#76dfbf' : '#8cb9ff';
    html += `<button class="orbitTitle" style="${pos};color:${color}" data-allside="${s}" ${total ? '' : 'disabled'}>${s ? 'Зависит от' : 'Кто использует'} · ${fmt(total)} ↗</button>`;
    if (!groups.length) html += `<p class="orbitEmpty" style="${pos}">Нет найденных связей</p>`;
    subset.forEach((g, j) => {
      const m = N[g.id],
        y = mid + (j - (subset.length - 1) / 2) * Math.min(96, (height - 100) / subset.length);
      const a = s ? cx + center : left + side,
        b = s ? left : cx,
        cy = mid + (j - (subset.length - 1) / 2) * 12;
      const y1 = s ? cy : y,
        y2 = s ? y : cy;
      const ink = summarizeKinds(g.ids).style.color;
      paths += `<path d="M ${a} ${y1} C ${a + gutter * 0.57} ${y1} ${b - gutter * 0.57} ${y2} ${b - 4} ${y2}" stroke="${ink}" fill="none" stroke-width="1.75" stroke-opacity=".72" ${depth > 1 ? 'stroke-dasharray="4 3"' : ''}/><path d="M ${b - 7} ${y2 - 4} l 7 4 -7 4Z" fill="${ink}"/>`;
      let text = m.file != null && m.kind !== 'file' ? fullname(m) : m.name;
      let sub = m.kind === 'file' ? m.path.split('/').slice(0, -1).join('/') || './' : m.path;
      if (depth > 1) {
        let p = g.endpoint;
        const via = [];
        while (orbitHistory[s].has(p)) {
          p = orbitHistory[s].get(p);
          via.push(N[p].name);
        }
        sub = 'через ' + via.join(' · ');
      }
      html += `<div class="sat" style="${pos};top:${y}px;--edge:${color}"><button class="pivot" data-pivot="${g.id}" title="${esc(m.path)}"><strong>${esc(text)}</strong><small>${esc(sub)}</small></button><button class="bundle ${g.unverified ? 'tentative' : ''}" title="Показать связи · ${g.unverified} предположительных" data-side="${s}" data-row="${j + start}">${g.unverified ? '≈' : ''}${fmt(g.ids.length)}</button></div>`;
    });
    if (max > 1)
      html += `<div class="orbitPager" style="${pos}"><button data-side="${s}" data-turn="-1" ${pg ? '' : 'disabled'}>‹</button>${pg + 1} / ${max}<button data-side="${s}" data-turn="1" ${pg + 1 < max ? '' : 'disabled'}>›</button></div>`;
  });
  area.innerHTML = '<svg width="100%" height="100%" aria-hidden="true">' + paths + '</svg>' + html;
}
let orbitHistory = [new Map(), new Map()];
function bindWorkbench() {
  panel.addEventListener('close', applyPending);
  source.addEventListener('close', applyPending);
  $('modeMap').onclick = () => G && chooseMap(false);
  $('modeComponents').onclick = () => G && chooseMap(true);
  $('types').onclick = () => G && typeDialog();
  $('modeOrbit').onclick = () => setOrbit(true);
  $('layers').onclick = () => {
    if (rawGraph) layerMenu();
  };
  $('orbit').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if (d.pivot != null) {
      select(+d.pivot, true);
      return;
    }
    if (d.turn != null) {
      orbitPage[+d.side] += +d.turn;
      drawOrbit();
      return;
    }
    if (d.row != null) connections(orbitSides[+d.side][+d.row].ids);
    if (d.allside != null) connections(orbitSides[+d.allside].flatMap((g) => g.ids));
  };
  new ResizeObserver(() => drawOrbit()).observe($('orbit'));
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'whyGroup') explainGroup();
    if (b.dataset.bridge != null) connections(N[chosen].stats.bridges.get(+b.dataset.bridge));
    if (b.id === 'fullText') textSearch();
    if (b.id === 'confidence')
      connections(inspect.lists.in.concat(inspect.lists.out).filter((i) => guess(E[i])));
    if (b.dataset.act === 'rank') rankDialog();
    if (b.dataset.seen != null) toggleSeen(+b.dataset.seen);
    if (b.id === 'nextFile') nextFile(N[chosen]?.file ?? -1);
    if (b.id === 'diffContext') {
      reviewContext = !reviewContext;
      mode(true);
    }
    if (b.dataset.act === 'hnext') hunk(1);
    if (b.dataset.act === 'hprev') hunk(-1);
  });
  $('find').onkeydown = (e) => {
    if (e.key === 'Enter') $('tree').querySelector('[data-node]')?.click();
  };
}

function snapshotSearch(ids, query, cursor) {
  const hits = [];
  for (let pos = cursor[0]; pos < ids.length; pos++) {
    const id = ids[pos],
      lines = snapshot.details[id].source.split(/\r?\n/);
    for (let i = pos === cursor[0] ? cursor[1] : 0; i < lines.length; i++) {
      const j = lines[i].indexOf(query);
      if (j < 0) continue;
      if (hits.length === 60) return { hits, next: [pos, i] };
      hits.push([id, i + 1, lines[i].slice(Math.max(0, j - 45), j + 130).trim()]);
    }
  }
  return { hits, next: null };
}
function textSearch() {
  const allowed = new Map();
  F.forEach((f, i) => {
    if (!reviewMode || f.diff.status) allowed.set(f.origin ?? i, i);
  });
  modal(
    'Поиск в коде',
    '<form id="codeSearch"><input type="search" required maxlength="250" id="phrase" placeholder="Точный текст с учётом регистра"><button class="accent">Найти</button></form><p class="muted">По одной записи на строку · ' +
      fmt(allowed.size) +
      ' файлов в выбранных слоях' +
      (reviewMode ? ' · только изменённые' : '') +
      '</p><div id="textHits"></div>',
  );
  const box = $('textHits'),
    input = $('phrase');
  let version = 0,
    query = '',
    back = [];
  async function page(cursor) {
    const current = ++version,
      ids = Array.from(allowed.keys());
    box.innerHTML = '<p>Поиск…</p>';
    try {
      const { hits, next } = snapshot
        ? snapshotSearch(ids, query, cursor)
        : await request('/search', { query, ids, cursor });
      if (current !== version || !box.isConnected) return;
      box.innerHTML =
        '<div class="row"><small>Страница ' +
        (back.length + 1) +
        '</small><span class="space"></span><button id="textBack" ' +
        (back.length ? '' : 'disabled') +
        '>← Назад</button><button id="textNext" ' +
        (next ? '' : 'disabled') +
        '>Далее →</button></div>' +
        (hits
          .map(
            ([id, line, text]) =>
              '<button class="list" data-filehit="' +
              allowed.get(id) +
              '" data-pos="' +
              line +
              '"><span class="pathName">' +
              esc(F[allowed.get(id)].path) +
              ' · L' +
              line +
              '<small>' +
              esc(text) +
              '</small></span></button>',
          )
          .join('') || '<p>Совпадений нет.</p>');
      $('textNext').onclick = () => {
        back.push(cursor);
        page(next);
      };
      $('textBack').onclick = () => page(back.pop());
      panel.scrollTop = 0;
    } catch (e) {
      box.textContent = e.message;
    }
  }
  box.onclick = (e) => {
    const b = e.target.closest('[data-filehit]');
    if (!b) return;
    let id = +b.dataset.filehit,
      l = +b.dataset.pos;
    select(id, true);
    showCode(id, l);
  };
  $('codeSearch').onsubmit = (e) => {
    e.preventDefault();
    query = input.value;
    back = [];
    if (query) page([0, 0]);
  };
  input.value = $('find').value;
  input.focus();
  if (input.value) $('codeSearch').requestSubmit();
}
async function edgeAnnotation(index) {
  const e = E[index],
    f = F[N[e.a].file],
    id = f.origin ?? N[e.a].file,
    g = G;
  const t = target(e.a, { first: e.line, last: e.line, old: false }, e);
  try {
    const d = snapshot ? snapshot.details[id] : await request('/file/' + id);
    if (g !== G || !panel.open) return;
    Object.assign(t, makeAnchor(f, { first: e.line, last: e.line, old: false }, d));
    t.snippet = d.source.split(/\r?\n/)[e.line - 1]?.slice(0, 1800) || '';
    t.diff = reviewMode;
  } catch {
    notify('Не удалось получить фрагмент кода');
  }
  annotate(t);
}
function updateLocation(t, shift, f) {
  const moved = t.start !== shift.first;
  if (!moved && !t.stale && t.revision === f.revision) return;
  if (moved) t.previous = { start: t.start, end: t.end, head: t.head };
  Object.assign(t, {
    start: shift.first,
    end: shift.last,
    revision: f.revision,
    head: G.meta.head,
    base: G.meta.base,
    branch: G.meta.branch,
    working_tree: !G.meta.committed,
    stale: false,
  });
  persist();
}

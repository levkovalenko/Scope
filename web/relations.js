// A view over edge IDs. The underlying graph and review anchors stay directional.
const edgeStyles = {
  call: { label: 'Вызовы', short: 'вызов', color: '#62e3bc', dash: [] },
  import: { label: 'Импорты', short: 'импорт', color: '#82baff', dash: [7, 4] },
  type: { label: 'Типы', short: 'тип', color: '#c3a2ff', dash: [2, 4] },
  inherit: { label: 'Наследование', short: 'иерархия', color: '#f8adce', dash: [10, 3, 2, 3] },
  bridge: { label: 'Интеграции', short: 'стык', color: '#ffc175', dash: [12, 4] },
};
let density = 'auto';
function edgeFamily(e) {
  switch (e.proof) {
    case 'ffi':
    case 'ffi-call':
    case 'wasm-export':
    case 'command-arg':
    case 'source-pair':
      return 'bridge';
    case 'extends':
    case 'implements':
      return 'inherit';
    default:
      return e.kind;
  }
}
function relationChip(key) {
  const s = edgeStyles[key];
  return `<span class="relationChip" style="--ink:${s.color}">${s.label}</span>`;
}
function summarizeKinds(ids) {
  const counts = new Map();
  for (const id of ids) {
    const k = edgeFamily(E[id]);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const kinds = [...counts].sort((a, b) => b[1] - a[1]);
  return { kinds, style: edgeStyles[kinds[0][0]] };
}
function describeRoute(t) {
  const paths = [t.forward, t.reverse].filter((a) => a.length);
  return paths
    .map((ids, i) => {
      const from = N[i ? t.b : t.a],
        to = N[i ? t.a : t.b];
      const kinds = summarizeKinds(ids).kinds.map(
        ([k, count]) => edgeStyles[k].label + ' · ' + count,
      );
      const approx = ids.filter((id) => guess(E[id])).length;
      return (
        from.name + ' → ' + to.name + '\n' + kinds.join('   ') + (approx ? '   ≈ ' + approx : '')
      );
    })
    .join('\n');
}

function bindRelations() {
  $('quality').onclick = $('drawn').onclick = qualityDialog;
  $('density').onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    density = button.dataset.density;
    for (const b of $('density').children) b.setAttribute('aria-pressed', String(b === button));
    render();
  };
  $('legend').onclick = (event) => {
    const b = event.target.closest('[data-family]');
    if (!b) return;
    $('type').value = $('type').value === b.dataset.family ? '' : b.dataset.family;
    $('type').onchange();
  };
}
function refreshLegend() {
  const type = $('type').value;
  const kinds = Object.keys(edgeStyles).filter((k) => mapState.kinds.has(k) || type === k);
  const key = kinds.join(',') + ':' + type;
  if ($('legend').dataset.key === key) return;
  $('legend').dataset.key = key;
  $('legend').innerHTML = kinds
    .map((k) => {
      const s = edgeStyles[k];
      return `<button data-family="${k}" aria-pressed="${type === k}" title="${s.label} · нажмите для фильтра"><svg width="21" height="8" aria-hidden="true"><path d="M1 4H20" stroke="${s.color}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${s.dash.join(' ') || 'none'}"/></svg>${s.label}</button>`;
    })
    .join('');
}

// Rank short local links first. In a crowded overview prefer a spanning forest
// so six similar high-volume links cannot crowd out every other subsystem.
function selectRoutes(edges, boxes, match) {
  const bundles = new Map(),
    items = [];
  for (const e of edges) {
    const key = e.a < e.b ? e.a + '/' + e.b : e.b + '/' + e.a;
    const existing = bundles.get(key);
    if (existing && density !== 'all') {
      existing.reverse = e.ids;
      existing.ids = existing.ids.concat(e.ids);
      continue;
    }
    const item = { ...e, forward: e.ids, reverse: [] };
    items.push(item);
    bundles.set(key, item);
  }
  const count = items.length;
  if (density === 'off') return { count, draw: [] };
  const nodes = new Set();
  for (const e of items) {
    const a = boxes.get(e.a),
      b = boxes.get(e.b);
    nodes.add(e.a);
    nodes.add(e.b);
    const dist = Math.hypot(
      (a.x + a.w / 2 - b.x - b.w / 2) / Math.max(110, (a.w + b.w) / 2),
      (a.y + a.h / 2 - b.y - b.h / 2) / Math.max(70, (a.h + b.h) / 2),
    );
    const facts = e.ids.reduce((s, i) => s + (E[i].types ? 2 : guess(E[i]) ? 0.25 : 1), 0);
    e.score =
      Math.log2(1 + facts) -
      dist * 0.72 +
      (e.related ? 4 : 0) +
      (N[e.a].change || N[e.b].change ? 1 : 0) +
      (e.reverse.length ? 0.6 : 0);
  }
  items.sort((a, b) => b.score - a.score || a.a - b.a || a.b - b.b);
  let draw = items;
  if (density === 'auto' && (count > 8 || (count > 5 && count > nodes.size * 1.35))) {
    const focus = !boxes.get(match)?.open && items.some((e) => e.related);
    const limit = focus ? 6 : clamp(nodes.size - 1, 4, 8);
    const leaders = new Map();
    function root(x) {
      while (leaders.has(x)) x = leaders.get(x);
      return x;
    }
    const priority = [],
      extra = [];
    for (const e of items) {
      if (focus && !e.related) continue;
      const a = root(e.a),
        b = root(e.b);
      if (a === b) extra.push(e);
      else {
        leaders.set(a, b);
        priority.push(e);
      }
      if (priority.length === limit) break;
    }
    draw = priority.concat(extra).slice(0, limit);
  }
  return { count, draw: draw.slice(0, 72).map((e) => ({ ...e, ...summarizeKinds(e.ids) })) };
}

// Count strict segment intersections and positive-length collinear overlaps.
// Shared endpoints are not crossings. These are geometry metrics, not precision.
function routeStats(planned) {
  const prev = [];
  let crossings = 0,
    overlaps = 0;
  for (const e of planned) {
    const pieces = [];
    for (let i = 1; i < e.points.length; i++) {
      const [x, y] = e.points[i - 1],
        [u, v] = e.points[i];
      const l = Math.min(x, u),
        t = Math.min(y, v),
        r = Math.max(x, u),
        b = Math.max(y, v),
        vertical = x === u;
      for (const q of prev) {
        if (vertical !== q.vertical) {
          if (l < q.r && r > q.l && t < q.b && b > q.t) crossings++;
        } else if (vertical ? l === q.l && t < q.b && b > q.t : t === q.t && l < q.r && r > q.l)
          overlaps++;
      }
      pieces.push({ l, t, r, b, vertical });
    }
    prev.push(...pieces);
  }
  return { crossings, overlaps };
}
function showStats(scene) {
  const stats = $('drawn'),
    outside = $('outside');
  if (stats.hidden !== !scene.count) stats.hidden = !scene.count;
  const caption = 'Линии  ' + scene.planned.length + ' / ' + scene.count;
  if (stats.textContent !== caption) stats.textContent = caption;
  const title =
    'Видимые маршруты с учётом фильтров. Пересечений · ' +
    scene.crossings +
    '  ·  Наложений · ' +
    scene.overlaps;
  if (stats.title !== title) stats.title = title;
  const count = mapState.external.length;
  if (outside.hidden !== !count) outside.hidden = !count;
  if (count && outside.dataset.count !== String(count)) {
    outside.dataset.count = count;
    outside.textContent = 'Ещё ' + countLabel(count, ['связь', 'связи', 'связей']) + '  ↗';
  }
}

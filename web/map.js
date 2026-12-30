// Camera transforms world-space rectangles. Changing the zoom never moves a
// child relative to its parent, including during a transition.
const mapState = {
  past: [],
  fit: 1,
  animation: null,
  projection: null,
  routes: null,
  external: [],
  mounted: false,
  auto: true,
};
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const clamp = (v, l, h) => Math.max(l, Math.min(v, h));
const mix = (a, b, f) => a + (b - a) * f;
const icons = {
  prev: 'M15 5l-7 7 7 7M8 12h13',
  fit: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5M9 9h6v6H9z',
  full: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
  shrink: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
  home: 'M3 5h6l2 2h10v12H3Z',
  chevron: 'M9 6l6 6-6 6',
  branch:
    'M6 3v12m12-6c0 6-6 6-12 6M6 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6M18 3a3 3 0 1 0 0 6 3 3 0 1 0 0-6',
  note: 'M4 4h16v12H9l-5 4ZM8 9h8m-8 3h5',
  download: 'M12 3v12l-5-5m5 5 5-5M4 16v4h16v-4',
};
function glyph(name) {
  return `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
}
function startMap(start) {
  mapState.past = [];
  mapState.animation = null;
  mapState.mounted = true;
  mapState.auto = true;
  mapState.projection = mapState.routes = null;
  mapState.external = [];
  hover = null;
  drag = null;
  $('outside').hidden = true;
  $('mini').hidden = true;
  $('branch').innerHTML =
    glyph('branch') + '<span>' + esc($('branch').textContent.replace('⑂', '').trim()) + '</span>';
  mapState.anchor = null;
  indexEdges();
  mapState.kinds = new Set(E.map(edgeFamily));
  refreshLegend();
  readMoves();
  resize(true);
  select(start);
}
function grid(count, w, h, top = false) {
  let best = 0,
    out;
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const ratio = w / cols / (h / rows);
    const fill = count / (cols * rows);
    const score = fill ** 0.7 * Math.exp(-Math.abs(Math.log(ratio / (top ? 1.67 : 2.08))) * 0.68);
    if (score > best) {
      best = score;
      out = { cols, rows };
    }
  }
  return out;
}
// Keep the natural directory order in the tree. Reorder only the canvas,
// preferring short adjacent links and flow down/right in the overview.
function arrange(slots, parent = null) {
  const ids = (parent == null ? roots : N[parent].kids).slice(),
    pairs = new Map();
  // Pairwise swap search is too expensive for flat, very wide directories.
  if (ids.length > 32) return ids;
  function child(i) {
    while (i != null && N[i].parent !== parent) i = N[i].parent;
    return i;
  }
  for (const index of mapState.buckets.get(parent) || []) {
    const e = E[index],
      a = child(e.a),
      b = child(e.b);
    if (a == null || b == null) continue;
    if (a === b) continue;
    const k = a + '/' + b;
    if (!pairs.has(k)) pairs.set(k, { a, b, w: 0 });
    pairs.get(k).w++;
  }
  if (!pairs.size) return ids;
  // Geometry is constant during the swap search. Precompute the cost of
  // every possible slot pair and update only the two displaced positions.
  const at = new Map(ids.map((id, i) => [id, i]));
  const links = Array.from(pairs.values(), ({ a, b, w }) => ({
    a: at.get(a),
    b: at.get(b),
    weight: Math.sqrt(w),
  }));
  const order = ids.map((_, i) => i),
    position = order.slice();
  const costs = slots.map((A) =>
    slots.map((B) => {
      const x = B.col - A.col,
        y = B.row - A.row;
      return (
        Math.hypot(x, y) +
        0.35 * (!!x && !!y) +
        0.45 * Math.max(0, Math.abs(y) + Math.abs(x) - 1) +
        0.32 * Math.max(0, -x - y)
      );
    }),
  );
  function swap(i, j) {
    const a = order[i],
      b = order[j];
    order[i] = b;
    order[j] = a;
    position[a] = j;
    position[b] = i;
  }
  function cost() {
    let total = 0;
    for (const { a, b, weight } of links) total += weight * costs[position[a]][position[b]];
    return total;
  }
  let best = cost();
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++) {
        swap(i, j);
        const q = cost();
        if (q < best - 0.001) {
          best = q;
          changed = true;
        } else swap(i, j);
      }
    if (!changed) break;
  }
  return order.map((i) => ids[i]);
}
function layout() {
  const { cols, rows } = grid(roots.length, Math.max(300, W - 100), Math.max(180, H - 130), true);
  const slots = [];
  const cw = 258,
    ch = 122;
  const dx = cw + Math.max(98, Math.min(162, Math.floor(W / 6))),
    dy = ch + 79;
  bounds = { w: (cols - 1) * dx + cw, h: (rows - 1) * dy + ch };
  for (let j = 0; j < rows; j++) {
    const num = Math.min(cols, roots.length - slots.length);
    for (let i = 0; i < num; i++) slots.push({ col: i + (cols - num) / 2, row: j });
  }
  const order = arrange(slots);
  function place(id, x, y, w, h) {
    const n = N[id],
      ids = n.kids;
    n.box = { x, y, w, h };
    if (!ids.length) return;
    // Split an odd row across the entire remaining area. Large siblings
    // with an internal hierarchy get the undivided cell when possible.
    const pad = Math.min(w * 0.058, h * 0.089),
      title = Math.min(h * 0.215, w * 0.14);
    const a = x + pad,
      b = y + title + pad * 0.3,
      iw = w - 2 * pad,
      ih = h - title - pad * 1.3;
    const gap = Math.min(iw, ih) * 0.16;
    const sorted = ids.slice().sort((i, j) => N[j].kids.length - N[i].kids.length);
    if (ids.length === 3 && iw / ih > 1.45) {
      const left = (iw - gap) * 0.51,
        right = iw - gap - left,
        half = (ih - gap) / 2;
      place(sorted[0], a, b, left, ih);
      place(sorted[1], a + left + gap, b, right, half);
      place(sorted[2], a + left + gap, b + half + gap, right, half);
    } else {
      const { cols, rows } = grid(ids.length, iw, ih);
      // Keep related siblings near each other at every expanded level.
      const cells = [];
      const gy = Math.min(gap, (ih / rows) * 0.29),
        gh = (ih - (rows - 1) * gy) / rows;
      for (let j = 0, p = 0; j < rows; j++) {
        const count = Math.ceil((ids.length - p) / (rows - j)),
          gx = Math.min(gap, (iw / count) * 0.23),
          gw = (iw - (count - 1) * gx) / count;
        for (let i = 0; i < count; i++, p++)
          cells.push({ col: i, row: j, x: a + i * (gw + gx), y: b + j * (gh + gy), w: gw, h: gh });
      }
      const order = ids.length >= 4 && mapState.buckets.has(id) ? arrange(cells, id) : ids;
      cells.forEach((v, i) => place(order[i], v.x, v.y, v.w, v.h));
    }
    updateThreshold(n);
  }
  slots.forEach(({ col, row }, i) => place(order[i], col * dx, row * dy, cw, ch));
  applyMoves();
  mapState.projection = mapState.routes = null;
}
function overview() {
  const k = Math.max(0.035, Math.min(1.24, (W - 96) / bounds.w, (H - 144) / bounds.h));
  mapState.fit = k;
  return { x: (W - bounds.w * k) * 0.5, y: (H - bounds.h * k) * 0.5 - 3, k };
}
function resize(initial = false) {
  const before = { w: W, h: H };
  const w = canvas.clientWidth,
    h = canvas.clientHeight,
    ratio = window.devicePixelRatio || 1;
  if (!w || !h || (!initial && w === W && h === H && ratio === dpr)) return;
  W = w;
  H = h;
  dpr = ratio;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  if (!G || !mapState.mounted) return;
  mapState.animation = null;
  if (initial || mapState.auto) {
    layout();
    view = overview();
    mapState.past = [];
    mapState.anchor = null;
    updateCrumbs();
  } else if (mapState.anchor != null) {
    overview();
    mapState.routes = null;
    view = framing(mapState.anchor);
  } else {
    view.x += (W - before.w) / 2;
    view.y += (H - before.h) / 2;
    overview();
    mapState.routes = null;
  }
  render();
}
function remember() {
  const h = mapState.past,
    last = h.at(-1);
  if (
    last &&
    last.id === chosen &&
    Math.abs(view.k - last.k) < 1e-4 &&
    Math.abs(view.x - last.x) < 1 &&
    Math.abs(view.y - last.y) < 1
  )
    return;
  h.push({ ...view, id: chosen, w: W, h: H, auto: mapState.auto, anchor: mapState.anchor });
  if (h.length > 45) h.shift();
  $('prev').disabled = false;
}
function backView() {
  const s = mapState.past.pop();
  if (!s) return;
  select(s.id);
  mapState.auto = s.auto;
  mapState.anchor = s.anchor;
  animate(
    s.auto
      ? overview()
      : s.anchor != null
        ? framing(s.anchor)
        : { x: s.x + (W - s.w) / 2, y: s.y + (H - s.h) / 2, k: s.k },
  );
}
function updateCrumbs() {
  $('prev').disabled = !mapState.past.length;
  if (!N?.[chosen]) return;
  const path = [];
  for (let i = chosen; i != null; i = N[i].parent) path.unshift(i);
  $('crumbs').innerHTML =
    '<button data-home title="Весь проект">' +
    glyph('home') +
    '<span>Проект</span></button>' +
    path
      .map(
        (i) =>
          glyph('chevron') +
          '<button data-crumb="' +
          i +
          '" title="' +
          esc(N[i].path) +
          '">' +
          esc(N[i].name) +
          '</button>',
      )
      .join('');
  $('crumbs').scrollLeft = $('crumbs').scrollWidth;
}
function toggleFull() {
  document.body.classList.toggle('full');
  const isFull = document.body.classList.contains('full');
  $('expand').innerHTML = glyph(isFull ? 'shrink' : 'full');
  $('expand').setAttribute('aria-label', isFull ? 'Показать панели' : 'Развернуть карту');
  $('expand').title = $('expand').getAttribute('aria-label') + ' (G)';
  resize();
}
function animate(dest, ms = 305) {
  const same =
    Math.abs(dest.k - view.k) < 0.00001 && Math.hypot(dest.x - view.x, dest.y - view.y) < 1;
  $('tooltip').hidden = true;
  if (same || reduced.matches) {
    view = dest;
    mapState.animation = null;
  } else {
    const span = Math.abs(Math.log2(dest.k / view.k));
    mapState.animation = {
      from: { ...view },
      dest,
      time: performance.now(),
      ms: ms + (ms > 200 ? Math.min(130, span * 18) : 0),
      flight: span > 1.3,
    };
  }
  render();
}
function stepCamera(t) {
  const a = mapState.animation;
  if (!a) return;
  const u = clamp((t - a.time) / a.ms, 0, 1),
    p = 1 - (1 - u) ** 3;
  if (u >= 1) {
    view = a.dest;
    mapState.animation = null;
    mapState.routes = null;
    return;
  }
  const k = a.from.k * (a.dest.k / a.from.k) ** p;
  // Interpolate translation by the same fraction of zoom, keeping the
  // world point below the cursor stationary throughout the animation.
  const f = Math.abs(a.dest.k - a.from.k) > 1e-8 ? (k - a.from.k) / (a.dest.k - a.from.k) : p;
  view = { x: mix(a.from.x, a.dest.x, f), y: mix(a.from.y, a.dest.y, f), k };
  render();
}
function fit() {
  if (!G) return;
  remember();
  mapState.auto = true;
  mapState.anchor = null;
  animate(overview());
}
function framing(id) {
  const n = N[id],
    b = n.box;
  const w = Math.max(150, W - 82),
    h = Math.max(100, H - (W >= 590 ? 184 : 140));
  const k = Math.max(
    n.kids.length ? n.threshold * 1.04 : 0,
    Math.min(w / b.w, h / b.h, n.kids.length ? Infinity : Math.min(310 / b.w, 160 / b.h)),
  );
  // A very large group may not fit at a readable scale. Place its first
  // child in view instead of centering on a gap between rows.
  let x = (W - b.w * k) / 2;
  let y = (H - b.h * k) / 2 - 12;
  if (b.w * k > w + 2) x = 30;
  if (b.h * k > h + 2) y = 50;
  return { x: x - b.x * k, y: y - b.y * k, k };
}
function focus(id, save = true) {
  if (!N[id]?.box) return;
  if (save) remember();
  mapState.auto = false;
  mapState.anchor = id;
  animate(framing(id));
}
function zoom(d, x = W * 0.5, y = H * 0.5, wheel = false) {
  if (!G) return;
  if (!wheel || performance.now() - (mapState.wheel || 0) > 340) remember();
  mapState.wheel = performance.now();
  mapState.auto = false;
  mapState.anchor = null;
  let target = mapState.animation?.dest || view;
  let k = clamp(target.k * d, mapState.fit * 0.28, Math.max(1e9, view.k));
  animate(
    { x: x + ((view.x - x) * k) / view.k, y: y + ((view.y - y) * k) / view.k, k },
    wheel ? 128 : 190,
  );
}
function render() {
  if (!frame)
    frame = requestAnimationFrame((t) => {
      frame = 0;
      if (!G || !bounds) return;
      stepCamera(t);
      if (!orbit) draw();
    });
}
function round(x, y, w, h, r, fill, stroke, width = 1) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.stroke();
  }
}
function text(str, x, y, size, c, max = 1e5, weight = 500, mono = false) {
  if (max < 5) return;
  ctx.font =
    weight +
    ' ' +
    size +
    'px ' +
    (mono ? 'Consolas,"Liberation Mono",monospace' : '"Segoe UI",Inter,system-ui,sans-serif');
  ctx.fillStyle = c;
  let t = String(str);
  if (ctx.measureText(t).width > max) {
    let a = 0,
      b = t.length;
    while (a < b) {
      const m = Math.ceil((a + b) / 2);
      if (ctx.measureText(t.slice(0, m) + '…').width > max) b = m - 1;
      else a = m;
    }
    t = t.slice(0, a) + '…';
  }
  ctx.fillText(t, x, y);
}

function countLabel(n, forms) {
  const v = n % 100,
    k = n % 10;
  return fmt(n) + ' ' + forms[v >= 11 && v <= 14 ? 2 : k === 1 ? 0 : k >= 2 && k <= 4 ? 1 : 2];
}
function nodeInfo(n) {
  if (n.kind === 'group' && !n.nf)
    return countLabel(n.kids.length, ['элемент', 'элемента', 'элементов']);
  if (n.file == null) return countLabel(n.nf, ['файл', 'файла', 'файлов']);
  if (n.kind === 'file') return F[n.file].lang + '  ·  ' + F[n.file].lines + ' стр.';
  return 'L' + n.start + (n.end !== n.start ? ' – ' + n.end : '');
}
function mapIcon(n, x, y, c) {
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = c;
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (n.kind === 'group' && !n.nf) {
    ctx.fillStyle = c;
    ctx.font = 'bold 14px monospace';
    ctx.fillText('ƒ', 9, 14);
    ctx.restore();
    return;
  }
  if (n.kind === 'component') {
    for (const [x, y] of [
      [9, 4],
      [3, 15],
      [15, 15],
    ]) {
      ctx.beginPath();
      ctx.arc(x, y, 2.4, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(7.7, 6);
    ctx.lineTo(4, 13);
    ctx.moveTo(10, 6);
    ctx.lineTo(14, 13);
    ctx.moveTo(6, 15);
    ctx.lineTo(12, 15);
    ctx.stroke();
  } else if (n.file == null) {
    ctx.beginPath();
    ctx.moveTo(1, 4);
    for (let p of [
      [7, 4],
      [9, 6],
      [17, 6],
      [17, 16],
      [1, 16],
      [1, 4],
    ])
      ctx.lineTo(...p);
    ctx.stroke();
  } else {
    const s =
      n.kind === 'file'
        ? langs[F[n.file].lang][0]
        : { class: 'C', function: 'ƒ', method: 'm', struct: 'S', interface: 'I' }[n.kind] || '◇';
    ctx.textAlign = 'center';
    text(s, 9, 14, 13, c, 20, 650, true);
  }
  ctx.restore();
}
function badge(x, y, w, txt, fg, bg) {
  round(x, y, w, 21, 6, bg);
  ctx.textAlign = 'center';
  text(txt, x + w * 0.5, y + 14.5, 12, fg, w - 6, 600, true);
  ctx.textAlign = 'left';
}
function header(b, n, selected, c) {
  const { x, y, w, h } = b;
  const y0 = y + b.header * 0.5;
  if (y0 < 0 || y0 > H) return;
  const x0 = Math.max(16, x + 18),
    right = Math.min(x + w - 16, W - 16);
  if (right - x0 < 95) return;
  mapIcon(n, x0, y0 - 10, c);
  text(n.name, x0 + 27, y0 + 5, 16, c, right - x0 - 80, 650);
  const s = String(n.kids.length);
  badge(right - 34, y0 - 11, 34, s, c, c + '19');
  ctx.fillStyle = selected ? c + '36' : '#36434f';
  ctx.fillRect(Math.max(0, x + 1), y + b.header - 1, Math.min(w - 2, W), 1);
}
function card(b, n, selected, c) {
  const { x, y, w, h } = b,
    hot = hover === b.id;
  if (w < 6 || h < 5) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  const show = h >= 96 && w >= 186;
  const pad = clamp(w * 0.072, 10, 21);
  const cx = x + pad,
    cy = y + pad,
    uw = w - pad * 2;
  if (selected && w >= 130 && h >= 65) round(x - 1, y + h * 0.24, 4, h * 0.52, 2, c);
  if (h < 52 || w < 111) {
    text(n.name, x + 7, y + h * 0.5 + 4, 12, selected ? c : '#e3ecf7', w - 14, 600);
    ctx.restore();
    return;
  }
  const changed = n.change > 0;
  if (show) {
    const row = y + h * 0.235;
    round(cx, row - 13, 28, 26, 7, c + '1c');
    mapIcon(n, cx + 5, row - 10, c);
    text(label(b.id), cx + 37, row + 4, 12, c, w - 115, 600);
    if (n.badge) badge(x + w - pad - 58, row - 11, 26, String(n.badge), '#ffd99c', '#4d3a28');
    if (n.kids.length) {
      ctx.strokeStyle = hot || selected ? c : '#93a6bc';
      ctx.lineWidth = 1.5;
      const a = x + w - pad - 8;
      ctx.beginPath();
      ctx.moveTo(a - 6, row + 5);
      ctx.lineTo(a + 5, row - 6);
      ctx.lineTo(a - 3, row - 6);
      ctx.moveTo(a + 5, row - 6);
      ctx.lineTo(a + 5, row + 2);
      ctx.stroke();
    }
    const size = clamp(Math.min(w * 0.075, h * 0.18), 16, 23);
    text(n.name, cx, y + h * 0.565 + size * 0.23, size, '#edf4fc', uw, 650);
    const by = y + h * 0.802;
    let rest = uw;
    if (changed) {
      const plus = '+' + n.adds,
        minus = '−' + n.dels;
      const a = plus.length * 7 + 13,
        d = minus.length * 7 + 13;
      if (a + d < uw * 0.62) {
        badge(cx + uw - a - d - 4, by - 11, a, plus, '#78ddbb', '#193c34');
        badge(cx + uw - d, by - 11, d, minus, '#faa1ac', '#402935');
        rest -= a + d + 12;
      } else {
        ctx.fillStyle = '#ffbc63';
        ctx.beginPath();
        ctx.arc(cx + uw - 5, by, 4, 0, Math.PI * 2);
        ctx.fill();
        rest -= 16;
      }
    }
    text(nodeInfo(n), cx, by + 4, 12.5, '#b4c3d2', rest, 500, n.file != null && n.kind !== 'file');
  } else {
    const mid = y + h / 2;
    mapIcon(n, cx, mid - 20, c);
    text(n.name, cx + 24, mid - 6, 14, '#edf4fb', uw - 24, 650);
    text(nodeInfo(n), cx + 1, mid + 16, 12, '#b0c1d2', uw - (changed ? 13 : 0), 450);
    if (changed) {
      ctx.fillStyle = '#ffc27a';
      ctx.beginPath();
      ctx.arc(cx + uw - 4, mid + 11, 3.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}
// An edge only becomes visible once its lowest common ancestor opens.
// Partition once, then visit only buckets belonging to open containers.
function indexEdges() {
  const buckets = new Map();
  E.forEach((e, i) => {
    let a = e.a,
      b = e.b;
    while (N[a].depth > N[b].depth) a = N[a].parent;
    while (N[a].depth < N[b].depth) b = N[b].parent;
    while (a !== b) {
      a = N[a].parent;
      b = N[b].parent;
    }
    if (!buckets.has(a)) buckets.set(a, []);
    buckets.get(a).push(i);
  });
  mapState.buckets = buckets;
}
function project(boxes, expanded, state) {
  const type = $('type').value;
  const key = state + '|' + type;
  const previous = mapState.projection;
  if (previous && previous.key === key) return previous;
  const parents = new Int32Array(N.length).fill(-1);
  function rep(id) {
    if (parents[id] >= 0) return parents[id];
    let p = id;
    while (p != null && !boxes.has(p)) p = N[p].parent;
    return (parents[id] = p ?? -1);
  }
  const pairs = new Map();
  for (const level of [null, ...expanded])
    for (const i of mapState.buckets.get(level) || []) {
      const e = E[i];
      if (type && edgeFamily(e) !== type) continue;
      const a = rep(e.a),
        b = rep(e.b);
      if (a < 0 || b < 0 || a === b || within(a, b) || within(b, a)) continue;
      const k = a + '/' + b;
      if (!pairs.has(k)) pairs.set(k, { a, b, ids: [] });
      pairs.get(k).ids.push(i);
    }
  return (mapState.projection = {
    key,
    edges: [...pairs.values()].sort((a, b) => b.ids.length - a.ids.length),
  });
}
function visibleGraph() {
  rects = [];
  const boxes = new Map(),
    expanded = [];
  function visit(id, opacity) {
    const n = N[id],
      g = n.box;
    let x = view.x + g.x * view.k,
      y = view.y + g.y * view.k,
      w = g.w * view.k,
      h = g.h * view.k;
    const on = x + w > 0 && y + h > 0 && x < W && y < H;
    const reveal = n.kids.length
      ? mapState.animation
        ? clamp((view.k / n.threshold - 0.948) / 0.052, 0, 1)
        : +(view.k >= n.threshold)
      : 0;
    const b = {
      id,
      x,
      y,
      w,
      h,
      opacity,
      reveal,
      open: !!reveal && on,
      header: Math.min(49, h * 0.17, w * 0.105),
    };
    boxes.set(id, b);
    if (!on) return;
    rects.push(b);
    if (b.open) {
      expanded.push(id);
      n.kids.forEach((child) => visit(child, opacity * reveal));
    }
  }
  for (const i of roots) visit(i, 1);
  let match = chosen;
  while (!boxes.has(match) && match != null) match = N[match].parent;
  const key = expanded.join(',');
  // Do not reroute each transient level on a long camera flight.
  if (mapState.animation?.flight && E.length > 1000) {
    $('outside').hidden = $('drawn').hidden = true;
    return { match, near: false, neighbors: new Set(), planned: [], base: view };
  }
  const p = project(boxes, expanded, key);
  const near = $('near').checked;
  const state =
    density + '|' + p.key + '|' + chosen + '|' + near + '|' + rects.map((b) => b.id).join(',');
  const old = mapState.routes;
  if (old && old.state === state && view.k / old.base.k > 0.88 && view.k / old.base.k < 1.19) {
    showStats(old);
    return old;
  }
  const visible = new Set(rects.map((b) => b.id)),
    neighbors = new Set([match]),
    local = [],
    other = [],
    external = [];
  for (const e of p.edges) {
    const out = e.a === match || within(e.a, chosen),
      inc = e.b === match || within(e.b, chosen);
    const related = out || inc;
    if (related) {
      neighbors.add(e.a);
      neighbors.add(e.b);
    }
    if (!visible.has(e.a) || !visible.has(e.b)) {
      if (related && (visible.has(e.a) || visible.has(e.b)))
        for (const i of e.ids) external.push(i);
      continue;
    }
    if (near && !related) continue;
    const item = {
      ...e,
      related,
    };
    (related ? local : other).push(item);
  }
  const show = local.concat(other);
  const { draw, count } = selectRoutes(show, boxes, match);
  const planned = routeGraph(rects, draw);
  const drawn = new Set(planned.flatMap((e) => e.ids));
  for (const e of show) for (const i of e.ids) if (!drawn.has(i)) external.push(i);
  mapState.external = external;
  const stats = { count, planned, ...routeStats(planned) };
  showStats(stats);
  return (mapState.routes = {
    state,
    base: { ...view },
    match,
    neighbors,
    near,
    ...stats,
    localSize: local.length,
  });
}
function drawRoutes(scene) {
  const scale = view.k / scene.base.k;
  const vx = view.x - scene.base.x * scale,
    vy = view.y - scene.base.y * scale;
  const obstacles = rects.map((r) => ({
    l: r.x,
    t: r.y,
    r: r.x + r.w,
    b: r.y + (r.open ? r.header : r.h),
  }));
  const labels = [];
  const points = scene.planned.map((s) =>
    s.points.map(([x, y]) => [x * scale + vx, y * scale + vy]),
  );
  lines = [];
  for (let i = 0; i < points.length; i++) {
    const ps = points[i],
      e = scene.planned[i],
      path = smoothPath(ps);
    const tag =
      e.ids.length > 1
        ? lineLabel(ps, 16 + 7 * String(e.ids.length).length, obstacles, labels, points)
        : null;
    const j = Math.floor(ps.length / 2);
    lines.push({
      ...e,
      path,
      ps,
      tag,
      mx: tag?.mx ?? (ps[j - 1][0] + ps[j][0]) / 2,
      my: tag?.my ?? (ps[j - 1][1] + ps[j][1]) / 2,
    });
  }
  function arrow(p, q) {
    ctx.save();
    ctx.translate(...q);
    ctx.rotate(Math.atan2(q[1] - p[1], q[0] - p[0]));
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-9, -4.6);
    ctx.lineTo(-9, 4.6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  const hilite = (e) => hover === e.a || hover === e.b || mapState.hoverIds === e.ids;
  const any = lines.some(hilite);
  const show = lines
    .slice()
    .reverse()
    .sort((a, b) => Number(hilite(a)) - Number(hilite(b)));
  for (const e of show) {
    const active = hilite(e),
      hue = e.style.color;
    const ps = e.ps;
    ctx.globalAlpha = any && !active ? 0.19 : active || e.related ? 1 : 0.8;
    ctx.lineWidth = active ? 7 : 5;
    ctx.strokeStyle = '#0f161e';
    ctx.stroke(e.path);
    ctx.strokeStyle = hue;
    ctx.lineWidth = active ? 2.9 : e.related ? 2.1 : 1.75;
    ctx.setLineDash(e.style.dash);
    ctx.stroke(e.path);
    ctx.setLineDash([]);
    ctx.fillStyle = hue;
    if (e.reverse.length) arrow(ps[1], ps[0]);
    else {
      ctx.beginPath();
      ctx.arc(ps[0][0], ps[0][1], active ? 3.7 : 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
    arrow(ps.at(-2), ps.at(-1));
  }
  for (const e of show)
    if (e.tag) {
      const w = 16 + 7 * String(e.ids.length).length,
        hue = e.style.color;
      ctx.globalAlpha = any && !hilite(e) ? 0.32 : 1;
      round(e.mx - w / 2, e.my - 10.5, w, 21, 7, '#162331', hue + 'ad', 1);
      ctx.textAlign = 'center';
      text(e.ids.length, e.mx, e.my + 4, 12, hue, w - 5, 600, true);
      ctx.textAlign = 'left';
      if (e.kinds.length > 1) {
        let x = e.mx - 3 * (e.kinds.length - 1);
        for (const [k] of e.kinds) {
          ctx.fillStyle = edgeStyles[k].color;
          ctx.beginPath();
          ctx.arc(x, e.my + 10, 2.25, 0, Math.PI * 2);
          ctx.fill();
          x += 6;
        }
      }
    }
  ctx.globalAlpha = 1;
}
function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const z = view.k / mapState.fit,
    frac = Math.log2(z) - Math.floor(Math.log2(z)),
    pitch = 22 * 2 ** frac;
  function dots(step, alpha) {
    ctx.fillStyle = 'rgba(104,136,167,' + alpha + ')';
    for (let x = view.x % step; x < W; x += step)
      for (let y = view.y % step; y < H; y += step) ctx.fillRect(x, y, 1.35, 1.35);
  }
  dots(pitch, (1 - frac) * 0.32);
  if (frac > 0.001) dots(pitch / 2, frac * 0.32);
  const scene = visibleGraph();
  for (const b of rects) {
    const n = N[b.id],
      c = color(n),
      selected = scene.match === b.id;
    ctx.globalAlpha = b.opacity * (scene.near && !scene.neighbors.has(b.id) && !b.open ? 0.46 : 1);
    const { x, y, w, h } = b;
    if (selected) {
      round(x - 4, y - 4, w + 8, h + 8, 17, c + '14');
    }
    round(
      x,
      y,
      w,
      h,
      Math.min(13, h * 0.2),
      b.open ? '#121c27' : selected ? '#1a2835' : '#192330',
      selected ? c : hover === b.id ? '#92abc4' : b.open ? c + '83' : '#3b4a5b',
      selected ? 1.9 : 1.2,
    );
    if (selected || b.open) {
      ctx.save();
      ctx.globalAlpha *= 0.045;
      round(x, y, w, h, 13, c);
      ctx.restore();
    }
    if (b.open) {
      ctx.save();
      ctx.globalAlpha *= b.reveal;
      header(b, n, selected, c);
      ctx.restore();
    }
    if (b.reveal < 0.45) {
      ctx.globalAlpha *= 1 - b.reveal / 0.45;
      card(b, n, selected, c);
    }
  }
  ctx.globalAlpha = 1;
  drawRoutes(scene);
  drawMoving();
  const pct = 100 * z;
  $('scale').textContent =
    pct >= 10000 ? (z >= 1000 ? fmt(Math.round(z)) : z.toFixed(1)) + '×' : Math.round(pct) + '%';
  drawMini();
}
function drawMini() {
  const m = $('mini');
  m.hidden = view.k <= 1.18 * mapState.fit || W < 590 || H < 365;
  if (m.hidden) return;
  const g = m.getContext('2d'),
    k = Math.min((m.width - 34) / bounds.w, (m.height - 32) / bounds.h);
  const x = (m.width - k * bounds.w) / 2,
    y = (m.height - k * bounds.h) / 2;
  mapState.mini = { x, y, k };
  g.clearRect(0, 0, m.width, m.height);
  for (const id of roots) {
    const b = N[id].box;
    g.fillStyle = color(N[id]) + (N[chosen].top === id ? 'bd' : '66');
    g.beginPath();
    g.roundRect(x + b.x * k, y + b.y * k, b.w * k, b.h * k, 4);
    g.fill();
  }
  const w = (W * k) / view.k,
    h = (H * k) / view.k;
  const px = x - (view.x * k) / view.k,
    py = y - (view.y * k) / view.k;
  g.strokeStyle = '#e2f5ff';
  g.fillStyle = '#b8e4ff24';
  g.lineWidth = 2;
  g.fillRect(px, py, w, h);
  g.strokeRect(px, py, Math.max(4, w), Math.max(4, h));
}

function hit(x, y) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.lineWidth = 12;
  const link =
    lines.find((l) => l.tag && Math.abs(x - l.mx) < 13 && Math.abs(y - l.my) < 12) ||
    lines.find((l) => ctx.isPointInStroke(l.path, x, y));
  ctx.restore();
  if (link) return link;
  for (let i = rects.length - 1; i >= 0; i--) {
    const b = rects[i];
    if (b.opacity > 0.4 && x > b.x && x < b.x + b.w && y > b.y && y < b.y + b.h) return b;
  }
}
function bindMap() {
  bindRelations();
  bindMoves();
  $('prev').innerHTML = glyph('prev');
  $('prev').onclick = backView;
  $('expand').innerHTML = glyph('full');
  $('expand').onclick = toggleFull;
  $('fit').innerHTML = glyph('fit');
  $('export').innerHTML = glyph('download') + ' Экспорт';
  $('review').insertAdjacentHTML('afterbegin', glyph('note'));
  $('crumbs').onclick = (e) => {
    const b = e.target.closest('button');
    if (b?.hasAttribute('data-home')) {
      setOrbit(false);
      fit();
    }
    if (b?.hasAttribute('data-crumb')) select(+b.dataset.crumb, true);
  };
  $('outside').onclick = () => connections(mapState.external);
  $('type').onchange = $('near').onchange = () => {
    refreshLegend();
    render();
    if (orbit) neighborhood();
  };
  $('fit').onclick = $('scale').onclick = fit;
  $('minus').onclick = () => zoom(0.75);
  $('plus').onclick = () => zoom(1.35);
  $('mini').onpointerdown = (e) => {
    const m = mapState.mini,
      b = e.currentTarget;
    const x = ((e.offsetX * b.width) / b.clientWidth - m.x) / m.k,
      y = ((e.offsetY * b.height) / b.clientHeight - m.y) / m.k;
    remember();
    mapState.auto = false;
    mapState.anchor = null;
    animate(
      {
        x: W / 2 - clamp(x, 0, bounds.w) * view.k,
        y: H / 2 - clamp(y, 0, bounds.h) * view.k,
        k: view.k,
      },
      210,
    );
  };
  const pointers = new Map();
  function resetPointer() {
    const [a, b] = [...pointers.values()];
    drag = a ? { x: a.x, y: a.y, v: { ...view }, moved: true } : null;
    if (b)
      drag.pinch = {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        d: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      };
  }
  canvas.onwheel = (e) => {
    e.preventDefault();
    if (!G || drag) return;
    const pixels = e.deltaY * (e.deltaMode === 1 ? 17 : e.deltaMode === 2 ? H : 1);
    zoom(
      Math.exp(-clamp(pixels, -300, 300) * (e.ctrlKey ? 0.009 : 0.0023)),
      e.offsetX,
      e.offsetY,
      true,
    );
  };
  canvas.onpointerdown = (e) => {
    if (!G || e.button > 1) return;
    canvas.setPointerCapture(e.pointerId);
    mapState.animation = null;
    pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (pointers.size === 1) {
      const t = hit(e.offsetX, e.offsetY);
      const movable =
        e.button === 0 &&
        !e.shiftKey &&
        e.pointerType !== 'touch' &&
        t?.id != null &&
        (!t.open || e.offsetY < t.y + t.header);
      drag = { x: e.offsetX, y: e.offsetY, v: { ...view }, block: movable ? t.id : null };
    } else {
      remember();
      resetPointer();
    }
    $('tooltip').hidden = true;
  };
  let tipTimer;
  canvas.onpointermove = (e) => {
    if (!G) return;
    clearTimeout(tipTimer);
    $('tooltip').hidden = true;
    if (drag && pointers.has(e.pointerId)) {
      pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (drag.pinch) {
        const [a, b] = [...pointers.values()],
          p = drag.pinch;
        const k = clamp(
          (drag.v.k * Math.hypot(a.x - b.x, a.y - b.y)) / p.d,
          mapState.fit * 0.28,
          1e9,
        );
        view = {
          x: (a.x + b.x) / 2 + ((drag.v.x - p.x) * k) / drag.v.k,
          y: (a.y + b.y) / 2 + ((drag.v.y - p.y) * k) / drag.v.k,
          k,
        };
        mapState.auto = false;
        mapState.anchor = null;
        render();
        return;
      }
      const dx = e.offsetX - drag.x,
        dy = e.offsetY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 4) {
        if (drag.block == null) remember();
        drag.moved = true;
      }
      if (drag.moved) {
        canvas.style.cursor = 'grabbing';
        if (drag.block != null) {
          drag.move = movePreview(drag.block, dx / view.k, dy / view.k);
          render();
          return;
        }
        mapState.auto = false;
        mapState.anchor = null;
        view.x = drag.v.x + dx;
        view.y = drag.v.y + dy;
        render();
      }
      return;
    }
    const t = hit(e.offsetX, e.offsetY);
    canvas.style.cursor = t ? 'pointer' : 'grab';
    if (t?.id !== hover || mapState.hoverIds !== t?.ids) {
      hover = t?.id;
      mapState.hoverIds = t?.ids;
      render();
    }
    if (!t) return;
    const x = e.offsetX,
      y = e.offsetY;
    tipTimer = setTimeout(() => {
      if (drag || mapState.animation || source.open || panel.open) return;
      const tip = $('tooltip');
      tip.textContent = t.ids
        ? describeRoute(t)
        : N[t.id].path +
          (N[t.id].file != null ? ' · L' + N[t.id].start : '') +
          '\nТяните для перемещения · Shift + клик для сравнения';
      tip.hidden = false;
      tip.style.left = clamp(x + 14, 6, Math.max(6, W - tip.offsetWidth - 5)) + 'px';
      tip.style.top = clamp(y + 14, 5, H - tip.offsetHeight - 6) + $('plane').offsetTop + 'px';
    }, 350);
  };
  canvas.onpointerleave = () => {
    clearTimeout(tipTimer);
    hover = mapState.hoverIds = null;
    $('tooltip').hidden = true;
    render();
  };
  canvas.onpointercancel = (e) => {
    pointers.delete(e.pointerId);
    resetPointer();
    render();
  };
  canvas.onpointerup = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const moved = drag?.moved;
    if (drag?.move) commitMove(drag.move);
    pointers.delete(e.pointerId);
    resetPointer();
    canvas.style.cursor = 'grab';
    if (moved) {
      render();
      return;
    }
    const t = hit(e.offsetX, e.offsetY);
    if (!t) return;
    if (t.ids) {
      connections(t.ids);
      return;
    }
    if (e.shiftKey && chosen !== t.id) {
      compareNodes(chosen, t.id);
      return;
    }
    if (!t.open && N[t.id].kids.length && e.offsetX > t.x + t.w - 45 && e.offsetY < t.y + 50) {
      select(t.id, true);
      return;
    }
    select(t.id);
    if (N[t.id].file != null && !N[t.id].kids.length) showCode(t.id);
  };
  canvas.ondblclick = (e) => {
    const b = hit(e.offsetX, e.offsetY);
    if (b?.id != null) {
      if (N[b.id].file != null) showCode(b.id);
      else focus(b.id);
    }
  };
  new ResizeObserver(() => resize()).observe(canvas);
}

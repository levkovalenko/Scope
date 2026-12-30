// Manual coordinates affect only the canvas. Never change the AST, the
// ownership of a symbol, a tree ID, or the user's source directories.
let moves = [],
  moveKey = '';
function blockKey(id) {
  const n = N[id];
  return JSON.stringify([n.kind, n.path, n.name, n.start ?? null]);
}
function readMoves() {
  moveKey =
    'scope.layout.v1.' +
    storage +
    '.' +
    (layers.architecture ? 'components' : 'tree') +
    (G.changesOnly ? '.changes' : '');
  try {
    moves = JSON.parse(localStorage.getItem(moveKey) || '[]');
    if (!Array.isArray(moves)) moves = [];
  } catch {
    moves = [];
  }
}
function saveMoves() {
  try {
    if (moves.length) localStorage.setItem(moveKey, JSON.stringify(moves));
    else localStorage.removeItem(moveKey);
  } catch {
    notify('Раскладка сохранена только в окне');
  }
  $('resetLayout').hidden = !moves.length;
}
function bindMoves() {
  $('resetLayout').onclick = () => {
    moves = [];
    saveMoves();
    layout();
    if (mapState.auto) view = overview();
    else if (mapState.anchor != null) view = framing(mapState.anchor);
    else view = overview();
    render();
  };
}
function updateThreshold(n) {
  let minW = Infinity,
    minH = Infinity;
  for (const id of n.kids) {
    minW = Math.min(minW, N[id].box.w);
    minH = Math.min(minH, N[id].box.h);
  }
  n.threshold = Math.max(140 / minW, 60 / minH, 314 / n.box.w, 135 / n.box.h);
}
function translateBlock(id, to) {
  const n = N[id],
    old = n.box;
  const sx = to.w / old.w,
    sy = to.h / old.h;
  n.box = { ...to };
  for (const k of n.kids) {
    const c = N[k].box;
    translateBlock(k, {
      x: to.x + (c.x - old.x) * sx,
      y: to.y + (c.y - old.y) * sy,
      w: c.w * sx,
      h: c.h * sy,
    });
  }
  if (n.kids.length) updateThreshold(n);
}
function room(id) {
  const parent = N[id].parent;
  if (parent == null) return { x: 0, y: 0, ...bounds };
  const b = N[parent].box;
  const header = Math.min(b.h * 0.215, b.w * 0.14);
  return { x: b.x, y: b.y + header, w: b.w, h: b.h - header };
}
function siblings(id) {
  return N[id].parent == null ? roots : N[N[id].parent].kids;
}
function movePreview(id, dx, dy) {
  const src = N[id].box,
    q = room(id);
  const x = clamp(src.x + dx, q.x, q.x + q.w - src.w),
    y = clamp(src.y + dy, q.y, q.y + q.h - src.h);
  const to = { ...src, x, y };
  let blocked = false;
  for (const k of siblings(id)) {
    if (k === id) continue;
    const b = N[k].box;
    const cx = src.x + dx + src.w / 2,
      cy = src.y + dy + src.h / 2;
    if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h)
      return { id, other: k, to: b };
    const pad = Math.min(src.w, src.h, b.w, b.h) * 0.09;
    if (
      x < b.x + b.w + pad &&
      x + src.w + pad > b.x &&
      y < b.y + b.h + pad &&
      y + src.h + pad > b.y
    )
      blocked = true;
  }
  return { id, to, blocked };
}
function applyMove(m) {
  const old = N[m.id].box;
  if (m.other != null) translateBlock(m.other, old);
  translateBlock(m.id, m.to);
  mapState.projection = mapState.routes = null;
}
function commitMove(m) {
  if (m.blocked) {
    notify('Отпустите на свободном месте или над центром соседнего блока');
    return;
  }
  const q = room(m.id);
  const key = blockKey(m.id);
  const data = {
    key,
    x: (m.to.x - q.x) / q.w,
    y: (m.to.y - q.y) / q.h,
    other: m.other != null ? blockKey(m.other) : null,
  };
  if (!data.other && moves.at(-1)?.key === key && !moves.at(-1).other) moves.pop();
  moves.push(data);
  applyMove(m);
  saveMoves();
}
function applyMoves() {
  $('resetLayout').hidden = !moves.length;
  if (!moves.length) return;
  const byKey = new Map();
  for (const n of N)
    if (n.box) {
      const k = blockKey(n.id);
      byKey.set(k, byKey.has(k) ? null : n.id);
    }
  for (const m of moves) {
    const id = byKey.get(m?.key);
    if (id == null) continue;
    if (m.other) {
      const other = byKey.get(m.other);
      if (other == null || other === id || N[id].parent !== N[other].parent) continue;
      applyMove({ id, other, to: N[other].box });
    } else if (Number.isFinite(m.x) && Number.isFinite(m.y)) {
      const q = room(id),
        b = N[id].box;
      const result = movePreview(id, q.x + m.x * q.w - b.x, q.y + m.y * q.h - b.y);
      if (!result.blocked && result.other == null) applyMove(result);
    }
  }
}
function drawMoving() {
  if (!drag?.move) return;
  const { id, to, other, blocked } = drag.move;
  const x = view.x + to.x * view.k,
    y = view.y + to.y * view.k,
    w = to.w * view.k,
    h = to.h * view.k;
  const c = blocked ? '#ff9b94' : '#7ce4c5';
  ctx.save();
  ctx.setLineDash([6, 3]);
  round(x, y, w, h, 10, '#142d37f2', c, 2);
  ctx.setLineDash([]);
  text(N[id].name, x + 14, y + Math.min(26, h / 2), 14, c, w - 28, 650);
  if (h > 60)
    text(
      blocked ? 'Занято' : other != null ? 'Поменять местами' : 'Переместить',
      x + 14,
      y + 49,
      12,
      '#dbe8f3',
      w - 28,
    );
  ctx.restore();
}

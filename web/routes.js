// Route in the gaps between rectangles. The grid is built once per visible
// level. Search keeps incoming direction, so a turn costs more than a straight run.
function routeGraph(boxes, edges) {
  const pads = [],
    xs = new Set(),
    ys = new Set(),
    ports = new Map();
  const clearance = 6;
  const rnd = (v) => Math.round(v * 10) / 10;
  for (const b of boxes) {
    const l = rnd(b.x),
      r = rnd(b.x + b.w),
      t = rnd(b.y),
      bottom = rnd(b.y + b.h);
    const h = b.open ? b.header : bottom - t;
    const rect = { l, r, t, b: rnd(t + h) };

    // For expanded containers only the title is opaque. Child edges
    // are free to travel in the remaining interior.
    pads.push({ l: l - clearance, r: r + clearance, t: t - clearance, b: rect.b + clearance });
    const options = [];
    function candidate(x, y, dx, dy, cost) {
      const px = rnd(x),
        py = rnd(y),
        u = rnd(px + dx * 13),
        v = rnd(py + dy * 13);
      options.push({ x: px, y: py, u, v, dir: dx ? 0 : 1, cost });
      xs.add(u);
      ys.add(v);
    }
    for (const f of [0.5, 0.26, 0.74]) {
      if (f !== 0.5 && b.open) continue;
      let c = f === 0.5 ? 0 : 17;
      candidate(l, t + h * f, -1, 0, c);
      candidate(r, t + h * f, 1, 0, c);
      candidate(l + (r - l) * f, t, 0, -1, c);
      candidate(l + (r - l) * f, rect.b, 0, 1, c);
    }
    ports.set(b.id, options);
  }
  if (!edges.length) return [];
  // Insert tracks between adjacent rows and columns. No rasterization.
  function tracks(data) {
    const sort = [...data].sort((a, b) => a - b);
    const out = [];
    sort.forEach((v, i) => {
      if (i && v - sort[i - 1] > 26) out.push(rnd((v + sort[i - 1]) / 2));
      out.push(v);
    });
    return out;
  }
  const X = tracks(xs),
    Y = tracks(ys),
    cols = X.length,
    rows = Y.length,
    total = cols * rows;
  const ix = new Map(X.map((v, i) => [v, i])),
    iy = new Map(Y.map((v, i) => [v, i]));
  const valid = new Uint8Array(total).fill(1);
  const links = Array.from({ length: total }, () => []);
  // Strict obstruction test, including thin headers lying between grid points.
  function blocked(x, y, u, v) {
    for (const q of pads)
      if (
        Math.max(x, u) > q.l &&
        Math.min(x, u) < q.r &&
        Math.max(y, v) > q.t &&
        Math.min(y, v) < q.b
      )
        return true;
    return false;
  }
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const a = j * cols + i,
        x = X[i],
        y = Y[j];
      if (blocked(x, y, x, y)) {
        valid[a] = 0;
        continue;
      }
      function connect(b, d, len) {
        if (!valid[b] || blocked(x, y, X[b % cols], Y[Math.floor(b / cols)])) return;
        links[a].push([b, d, len]);
        links[b].push([a, d, len]);
      }
      if (i) connect(a - 1, 0, x - X[i - 1]);
      if (j) connect(a - cols, 1, y - Y[j - 1]);
    }
  for (const list of ports.values()) for (const p of list) p.at = iy.get(p.v) * cols + ix.get(p.u);
  const used = new Uint16Array(2 * total),
    ends = new Set();
  const dist = new Float64Array(2 * total),
    prev = new Int32Array(2 * total);
  const output = [];
  for (const e of edges) {
    const starts = ports.get(e.a),
      finish = ports.get(e.b);
    if (!starts || !finish) continue;
    const goals = new Map(),
      initial = new Map();
    const heap = [];
    function relax(k, score, from) {
      if (score >= dist[k]) return false;
      dist[k] = score;
      prev[k] = from;
      let i = heap.length;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heap[parent][0] <= score) break;
        heap[i] = heap[parent];
        i = parent;
      }
      heap[i] = [score, k];
      return true;
    }
    function pop() {
      const a = heap[0],
        last = heap.pop();
      if (heap.length) {
        let i = 0;
        while (2 * i + 1 < heap.length) {
          let j = 2 * i + 1;
          if (j + 1 < heap.length && heap[j + 1][0] < heap[j][0]) j++;
          if (heap[j][0] >= last[0]) break;
          heap[i] = heap[j];
          i = j;
        }
        heap[i] = last;
      }
      return a;
    }
    const fee = (p) => p.cost + (ends.has(p.at) ? 470 : 0);
    for (const p of finish) if (valid[p.at]) goals.set(p.at, p);
    dist.fill(Infinity);
    for (const p of starts)
      if (valid[p.at]) {
        let k = p.at * 2 + p.dir;
        if (relax(k, fee(p), -1)) initial.set(k, p);
      }
    let end = -1,
      best = Infinity;
    while (heap.length) {
      let [cost, k] = pop();
      if (cost >= best) break;
      if (cost !== dist[k]) continue;
      const at = k >> 1,
        dir = k & 1,
        g = goals.get(at);
      if (g) {
        const score = cost + fee(g) + (dir !== g.dir ? 32 : 0);
        if (score < best) {
          best = score;
          end = k;
        }
      }
      for (const [to, axis, len] of links[at]) {
        const v = to * 2 + axis;
        const occupancy = used[v] && used[at * 2 + axis] ? 550 + 5 * len : used[v ^ 1] ? 135 : 0;
        relax(v, cost + len + (dir === axis ? 0 : 32) + occupancy, k);
      }
    }
    if (end < 0) continue;
    let via = [],
      k = end;
    while (k !== -1) {
      via.push(k);
      k = prev[k];
    }
    via.reverse();
    const a = initial.get(via[0]),
      b = goals.get(end >> 1);
    ends.add(a.at);
    ends.add(b.at);
    const points = [[a.x, a.y]];
    function add(x, y) {
      let u = points.at(-2),
        v = points.at(-1);
      if (v[0] === x && v[1] === y) return;
      if (u && ((u[0] === x && v[0] === x) || (u[1] === y && v[1] === y))) points.pop();
      points.push([x, y]);
    }
    for (let j = 0; j < via.length; j++) {
      const k = via[j],
        at = k >> 1;
      used[k]++;
      if (j > 0) used[(via[j - 1] & ~1) + (k & 1)]++;
      add(X[at % cols], Y[Math.floor(at / cols)]);
    }
    add(b.x, b.y);
    output.push({ ...e, points });
  }
  return output;
}

function smoothPath(points) {
  const path = new Path2D();
  path.moveTo(...points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i],
      a = points[i - 1],
      b = points[i + 1];
    const d = Math.min(
      13,
      Math.hypot(x - a[0], y - a[1]) * 0.45,
      Math.hypot(x - b[0], y - b[1]) * 0.45,
    );
    path.lineTo(x + Math.sign(a[0] - x) * d, y + Math.sign(a[1] - y) * d);
    path.quadraticCurveTo(x, y, x + Math.sign(b[0] - x) * d, y + Math.sign(b[1] - y) * d);
  }
  path.lineTo(...points.at(-1));
  return path;
}

// Reserve label rectangles, keeping them away from corners, cards and each other.
function lineLabel(points, width, obstacles, labels, others) {
  const options = [];
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1],
      [u, v] = points[i],
      len = Math.hypot(u - x, v - y);
    for (const f of [0.5, 0.34, 0.66]) {
      const mx = x + (u - x) * f,
        my = y + (v - y) * f;
      if (Math.min(f, 1 - f) * len < (x === u ? 15 : width / 2 + 6)) continue;
      const r = { l: mx - width / 2 - 3, r: mx + width / 2 + 3, t: my - 13, b: my + 13 };
      if (
        obstacles.some((o) => o.l < r.r && o.r > r.l && o.t < r.b && o.b > r.t) ||
        labels.some((o) => o.l < r.r && o.r > r.l && o.t < r.b && o.b > r.t)
      )
        continue;
      const cross = others.some(
        (path) =>
          path !== points &&
          path.some(([a, b], j) => {
            if (j === 0) return false;
            const [c, d] = path[j - 1];
            return (
              Math.min(a, c) < r.r &&
              Math.max(a, c) > r.l &&
              Math.min(b, d) < r.b &&
              Math.max(b, d) > r.t
            );
          }),
      );
      if (!cross) options.push({ mx, my, r, score: len * (1 - Math.abs(f - 0.5)) });
    }
  }
  const best = options.sort((a, b) => b.score - a.score)[0];
  if (best) labels.push(best.r);
  return best;
}

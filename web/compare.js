// Compare disjoint subtrees without moving a file into another component.
function comparePicker(a) {
  const peers = new Map();
  for (const i of inspect.lists.in.concat(inspect.lists.out)) {
    const edge = E[i];
    let b = within(edge.a, a) ? edge.b : edge.a;
    while (b != null && !within(a, b)) {
      peers.set(b, (peers.get(b) || 0) + 1);
      b = N[b].parent;
    }
  }
  const eligible = (n) => n.top != null && !within(a, n.id) && !within(n.id, a);
  const items = N.filter(eligible).map((n) => n.id);
  items.sort(
    (x, y) => (peers.get(y) || 0) - (peers.get(x) || 0) || N[x].depth - N[y].depth || x - y,
  );
  if (!items.length) {
    notify('Выберите один из вложенных блоков для сравнения');
    return;
  }
  paged(
    'Сравнить с «' + N[a].name + '»',
    items,
    (i) =>
      `<button class="list comparePick" data-pair="${i}">${icon(N[i])}<span class="trim">${esc(N[i].name)}<small>${esc(N[i].path)}${N[i].file != null ? ' · L' + N[i].start : ''}</small></span><b>${peers.get(i) || 0} ↗</b></button>`,
    (i) => N[i].name + ' ' + N[i].path + ' ' + (N[i].qual || ''),
  );
  $('listQuery').placeholder = 'Имя файла, путь, класс или функция';
  $('listBody').onclick = (ev) => {
    const b = ev.target.closest('[data-pair]');
    if (b) compareNodes(a, +b.dataset.pair);
  };
  $('listQuery').focus();
}
function compareNodes(a, b, filter = '', direction = '', query = '', page = 0) {
  if (within(a, b) || within(b, a)) {
    notify('Для сравнения выберите два отдельных блока');
    return;
  }
  const left = [],
    right = [];
  E.forEach((e, i) => {
    if (within(e.a, a) && within(e.b, b)) left.push(i);
    if (within(e.a, b) && within(e.b, a)) right.push(i);
  });
  const col = (id, l) => {
    const n = N[id];
    return `<div class="compareCol"><small>${l} · ${esc(label(id))}</small><strong>${esc(n.name)}</strong><span>${esc(n.path)}${n.file != null ? ' · L' + n.start : ''}</span></div>`;
  };
  modal(
    'Связи между блоками',
    `<div id="pairHeader">${col(a, 'A')}<button id="pairSwap" title="Поменять стороны">⇄</button>${col(b, 'B')}</div>
    <div id="pairTools"><select aria-label="Направление" id="pairDir"><option value="">Оба направления</option><option value="ab">A → B · ${fmt(left.length)}</option><option value="ba">B → A · ${fmt(right.length)}</option></select>
    <select aria-label="Тип" id="pairType">${$('type').innerHTML}</select><input id="pairQuery" type="search" placeholder="Поиск по файлу или символу"></div>
    <div id="pairRows"></div>
    <div class="pairFoot"><button id="pairPrev">←</button><span id="pairCount"></span><button id="pairNext">→</button></div>
    <p class="muted">Прямые связи в текущих слоях${G.changesOnly ? ' · только изменённые файлы' : ''}. Нажмите строку, чтобы открыть места обращений. Shift + клик по второму блоку сразу открывает сравнение.</p>`,
  );
  $('pairDir').value = direction;
  $('pairType').value = filter;
  $('pairQuery').value = query;
  const size = 12;
  let rows = [];
  function renderRows() {
    const total = rows.length;
    const start = page * size;
    $('pairPrev').disabled = !page;
    $('pairNext').disabled = start + size >= total;
    $('pairCount').textContent = total
      ? `${start + 1}–${Math.min(total, start + size)} из ${fmt(total)} · обращений ${fmt(rows.reduce((s, v) => s + v.ids.length, 0))}`
      : 'Нет совпадений';
    const endpoint = (id, ids, reverse) => {
      const list = new Set(ids.map((i) => N[reverse ? E[i].b : E[i].a].name));
      const name = [...list].slice(0, 2).join(', ') + (list.size > 2 ? ' +' + (list.size - 2) : '');
      return `<span class="pairEnd"><b>${esc(F[id].path)}</b><small>${esc(name)}</small></span>`;
    };
    $('pairRows').innerHTML =
      rows
        .slice(start, start + size)
        .map((r, i) => {
          const { x, y, back, k, ids } = r;
          const style = edgeStyles[k];
          const uncertain = ids.some((id) => guess(E[id]));
          return `<button class="pairRow" data-row="${start + i}" style="--ink:${style.color}">${endpoint(x, ids, back)}<span class="pairLink">${back ? '←' : '→'} ${style.label} · ${uncertain ? '≈ ' : ''}${fmt(ids.length)}</span>${endpoint(y, ids, !back)}</button>`;
        })
        .join('') ||
      '<p class="muted">Прямых связей при этих фильтрах нет. Проверьте слои или откройте «Окружение» для поиска через промежуточный блок.</p>';
    $('pairRows').scrollTop = 0;
  }
  function update() {
    filter = $('pairType').value;
    direction = $('pairDir').value;
    query = $('pairQuery').value;
    const q = query.toLowerCase().trim();
    const groups = new Map();
    for (const [ids, back] of [
      [left, false],
      [right, true],
    ]) {
      if (direction && (direction === 'ab') === back) continue;
      for (const i of ids) {
        const e = E[i],
          k = edgeFamily(e);
        if (filter && k !== filter) continue;
        const x = N[back ? e.b : e.a].file,
          y = N[back ? e.a : e.b].file;
        if (
          q &&
          ![F[x].path, F[y].path, N[e.a].name, N[e.b].name].some((s) => s.toLowerCase().includes(q))
        )
          continue;
        const key = [x, y, back, k].join('/');
        if (!groups.has(key)) groups.set(key, { x, y, k, back, ids: [] });
        groups.get(key).ids.push(i);
      }
    }
    rows = [...groups.values()].sort(
      (a, b) => b.ids.length - a.ids.length || a.x - b.x || a.y - b.y,
    );
    renderRows();
  }
  $('pairSwap').onclick = () =>
    compareNodes(b, a, filter, direction === 'ab' ? 'ba' : direction ? 'ab' : '', query);
  $('pairPrev').onclick = () => {
    page--;
    renderRows();
  };
  $('pairNext').onclick = () => {
    page++;
    renderRows();
  };
  $('pairDir').onchange =
    $('pairType').onchange =
    $('pairQuery').oninput =
      () => {
        page = 0;
        update();
      };
  $('pairRows').onclick = (event) => {
    const row = event.target.closest('button[data-row]');
    if (!row) return;
    connections(rows[+row.dataset.row].ids);
    $('listQuery').insertAdjacentHTML(
      'beforebegin',
      '<button class="green" id="toPair">← К сравнению</button>',
    );
    $('toPair').onclick = () => compareNodes(a, b, filter, direction, query, page);
  };
  update();
}

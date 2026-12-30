// File graph diagnostics for the current review scope. These are structural
// signals, not measured correctness and not architectural violations per se.
function structuralSignals(n, arcs, omit) {
  const adj = Array.from({ length: n }, () => new Set());
  const rev = adj.map(() => new Set());
  for (const [a, b] of arcs) {
    if (a === b || omit.has(a) || omit.has(b)) continue;
    adj[a].add(b);
    rev[b].add(a);
  }
  const done = new Uint8Array(n),
    order = [];
  const isolated = [],
    fanIn = [],
    fanOut = [],
    mutual = [];
  for (let i = 0; i < n; i++) {
    if (omit.has(i)) continue;
    if (!adj[i].size && !rev[i].size) isolated.push(i);
    if (adj[i].size >= 3) fanOut.push(i);
    if (rev[i].size >= 3) fanIn.push(i);
    for (const j of adj[i]) if (i < j && adj[j].has(i)) mutual.push([i, j]);
    if (done[i]) continue;
    const stack = [i];
    while (stack.length) {
      const v = stack.pop();
      if (v < 0) {
        order.push(~v);
        continue;
      }
      if (done[v]) continue;
      done[v] = 1;
      stack.push(~v);
      for (const other of adj[v]) if (!done[other]) stack.push(other);
    }
  }
  const cycles = [];
  done.fill(0);
  while (order.length) {
    const first = order.pop();
    if (done[first]) continue;
    const stack = [first],
      group = [];
    done[first] = 1;
    while (stack.length) {
      const v = stack.pop();
      group.push(v);
      for (const from of rev[v])
        if (!done[from]) {
          done[from] = 1;
          stack.push(from);
        }
    }
    if (group.length > 1) cycles.push(group);
  }
  cycles.sort((a, b) => b.length - a.length);
  fanIn.sort((a, b) => rev[b].size - rev[a].size);
  fanOut.sort((a, b) => adj[b].size - adj[a].size);
  return { adj, rev, cycles, mutual, isolated, fanIn, fanOut };
}
function qualityDialog() {
  const omit = new Set(F.flatMap((f, i) => (f.diff.status === 'D' ? [i] : [])));
  const result = structuralSignals(
    F.length,
    metrics.rev.map(([b, a]) => [a, b]),
    omit,
  );
  const approx = [],
    typed = [],
    errors = [];
  F.forEach((f, i) => {
    if (f.errors && !omit.has(i)) errors.push(i);
  });
  E.forEach((e, i) => {
    if (guess(e)) approx.push(i);
    if (e.types) typed.push(i);
  });
  const s = rawGraph.semantic;
  const stats = mapState.routes;
  const entries = [
    [
      'cycles',
      'Циклические группы',
      result.cycles,
      'Каждый файл группы достижим из любого другого по направленным связям. Проверьте связи между слоями.',
    ],
    [
      'mutual',
      'Взаимные зависимости',
      result.mutual,
      'Два файла напрямую используют друг друга. Сравните оба направления и проверьте, обязателен ли обратный импорт.',
    ],
    [
      'fanIn',
      'Общие зависимости',
      result.fanIn,
      'Файл используют хотя бы три других файла. При изменении интерфейса проверьте потребителей.',
    ],
    [
      'fanOut',
      'Много зависимостей',
      result.fanOut,
      'Файл использует хотя бы три других файла. Это может быть точка сборки или смешение обязанностей.',
    ],
    [
      'isolated',
      'Без внешних связей',
      result.isolated,
      'Нет обнаруженных связей с другими файлами в этой выборке. Возможны пропуски анализа и внешние точки входа.',
    ],
    [
      'errors',
      'Неполный разбор',
      errors,
      'Синтаксические ошибки могут повлиять на число найденных связей.',
    ],
  ];
  const cards = (value, caption) => `<div><strong>${value}</strong>${caption}</div>`;
  modal(
    'Проверка графа',
    `<div id="qualityBox">
    ${
      !orbit && stats
        ? `<h3>Текущая раскладка</h3>
      <div class="typeCards">${cards(stats.planned.length + ' / ' + stats.count, 'Линии на экране')}${cards(stats.crossings, 'Пересечения')}${cards(stats.overlaps, 'Наложения участков')}</div>
      <p class="muted">Считаем прямые участки до скругления углов. Общие концы линий не считаются пересечениями.</p>`
        : ''
    }
    <h3>Анализ всего снимка</h3>
    <p>${s ? `Цель внутри проекта найдена для <b>${fmt(s.resolved)} из ${fmt(s.calls)}</b> вызовов второго прохода. Проверено файлов · ${fmt(s.checked)}. Пропущено · ${fmt(s.skipped)}.` : 'Доступен быстрый граф. Результатов второго прохода пока нет.'} <button class="green" id="qaTypes">Типы ↗</button></p>
    <p class="muted">Доля найденных целей показывает охват. Для оценки точности нужна сверка с известными ответами. Вызовы внешних библиотек тоже могут остаться без цели.</p>
    <h3>Структура текущей выборки · ${fmt(F.length - omit.size)} файлов</h3>
    <p class="muted">${G.changesOnly ? 'Только изменённые файлы. ' : ''}Учитываются слои и все виды связей, включая скрытые линии. Исключены удалённые файлы. Это подсказки для проверки. Структура сама по себе не доказывает ошибку.</p>
    <div class="row"><button id="qaApprox" class="amber" ${!approx.length ? 'disabled' : ''}>≈ Эвристики · ${fmt(approx.length)} ↗</button><button id="qaTyped" class="green" ${!typed.length ? 'disabled' : ''}>Вызовы с типами · ${fmt(typed.length)} ↗</button></div>
    ${entries.map(([key, title, items, desc]) => `<button class="signal" data-signal="${key}" ${!items.length ? 'disabled' : ''}><div><b>${title}</b><small>${desc}</small></div><strong>${fmt(items.length)} ›</strong></button>`).join('')}
  </div>`,
  );
  $('qaApprox').onclick = () => connections(approx);
  $('qaTyped').onclick = () => connections(typed);
  $('qaTypes').onclick = typeDialog;
  $('qualityBox').onclick = (ev) => {
    const button = ev.target.closest('[data-signal]');
    if (!button) return;
    const [key, title, items, desc] = entries.find(([k]) => k === button.dataset.signal);
    const group = (x) => (Array.isArray(x) ? x : [x]);
    paged(
      title,
      items,
      (x) => {
        const ids = group(x);
        const note =
          key === 'fanIn'
            ? 'Потребителей · ' + result.rev[x].size
            : key === 'fanOut'
              ? 'Зависимостей · ' + result.adj[x].size
              : key === 'cycles'
                ? 'Файлов · ' + x.length
                : '';
        const index = key === 'cycles' || key === 'mutual' ? x[0] : x;
        return `<button class="list qaEntry" data-inspect="${index}" data-partner="${ids[1] ?? ''}"><span>${ids
          .slice(0, 5)
          .map((i) => esc(F[i].path))
          .join('  ·  ')}${ids.length > 5 ? ' …' : ''}</span><small>${note} ↗</small></button>`;
      },
      (x) =>
        group(x)
          .map((i) => F[i].path)
          .join(' '),
    );
    $('listQuery').insertAdjacentHTML(
      'beforebegin',
      '<button class="green" id="qaBack">← Проверка графа</button><p class="muted">' +
        desc +
        '</p>',
    );
    $('qaBack').onclick = qualityDialog;
    const byId = new Map(items.map((x) => [group(x)[0], x]));
    $('listBody').onclick = (ev) => {
      const b = ev.target.closest('[data-inspect]');
      if (!b) return;
      const i = +b.dataset.inspect;
      if (key === 'mutual') return compareNodes(i, +b.dataset.partner);
      if (key === 'isolated' || key === 'errors') {
        panel.close();
        select(i, true);
        if (key === 'errors') showCode(i);
        return;
      }
      const set = new Set(group(byId.get(i)));
      const ids = [];
      E.forEach((e, j) => {
        const a = N[e.a].file,
          b = N[e.b].file;
        if (a === b || omit.has(a) || omit.has(b)) return;
        if (key === 'cycles' ? set.has(a) && set.has(b) : key === 'fanIn' ? b === i : a === i)
          ids.push(j);
      });
      connections(ids);
    };
  };
}

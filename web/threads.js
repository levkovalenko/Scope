'use strict';
// A draft freezes the selected side and range. A later selection cannot retarget it.
const codePane = $('code');
let sweep = null;
function gutter(number, old) {
  return `<button type="button" class="commentPlus" title="Обсудить строку или протянуть диапазон" aria-label="Обсудить ${old ? 'удалённую ' : ''}строку ${number}" data-plus="${old ? 'o' : 'n'}${number}">+</button>`;
}
function rowFor(pos) {
  return $('l' + (pos.old ? 'o' : 'n') + pos.last);
}
function rangeTitle(pos) {
  return (
    (pos.old ? 'До · ' : '') + 'L' + pos.first + (pos.first === pos.last ? '' : '–' + pos.last)
  );
}
function replies(n) {
  return (n.replies || [])
    .map((r) => '<div class="response"><small>Ответ</small><p>' + esc(r.message) + '</p></div>')
    .join('');
}
function drawThreads() {
  codePane.querySelectorAll('.discussion').forEach((el) => el.remove());
  if (!sourceFile || !detail) return;
  const tails = new Map();
  notes.forEach((n, i) => {
    const t = n.target;
    if (t.path !== sourceFile.path || !['lines', 'edge'].includes(t.kind)) return;
    if (t.side === 'old' && !$('delta')?.checked) return;
    const pos = resolveAnchor(t, detail, sourceFile);
    if (!pos) return;
    pos.old = t.side === 'old';
    const row = rowFor(pos);
    if (!row) return;
    const box = document.createElement('section');
    box.className = 'discussion' + (n.done ? ' resolved' : '');
    box.dataset.thread = i;
    const count = (n.replies?.length || 0) + 1;
    box.innerHTML = `<div class="row"><button class="rangeTag" data-disc="jump">${rangeTitle(pos)}</button>
        <strong class="${n.done ? 'green' : 'amber'}">${n.done ? '✓ Решено' : esc(n.severity)}</strong>
        <small>${count} сообщ.</small><span class="space"></span>
        <button data-disc="edit">Изменить</button>
        <button class="border" data-disc="toggle">${n.done ? 'Возобновить' : 'Решить'}</button></div>
        <p>${esc(n.message)}</p>${replies(n)}
        ${n.done ? '' : '<button data-disc="reply" class="replyPrompt">Ответить…</button>'}`;
    box.onclick = (e) => {
      const act = e.target.closest('[data-disc]')?.dataset.disc;
      if (!act) return;
      if (act === 'jump') {
        codeRange(pos.first, pos.last, pos.old);
        jump(pos.first, pos.old);
      } else if (act === 'toggle') {
        if (!dropDraft()) return;
        n.done = !n.done;
        n.updated = new Date().toISOString();
        persist();
        drawThreads();
      } else {
        openComposer(pos, act, i);
      }
    };
    (tails.get(row) || row).after(box);
    tails.set(row, box);
  });
}
function dropDraft() {
  const box = $('compose');
  if (
    box &&
    $('inlineText').value.trim() !== box.original &&
    !confirm('Закрыть несохранённый комментарий?')
  )
    return false;
  box?.remove();
  if (box) savePlace();
  return true;
}
function openComposer(range, action = 'new', index = -1) {
  const pos = { ...range },
    row = rowFor(pos);
  if (!row) return;
  if (pos.old) {
    const removed = sourceFile.diff.removed.filter(([, k]) => k >= pos.first && k <= pos.last);
    if (removed.length !== pos.last - pos.first + 1) {
      alert('Для старой версии выберите непрерывный блок удалённых строк.');
      return;
    }
  }
  if (!dropDraft()) return;
  codeRange(pos.first, pos.last, pos.old);
  const item = notes[index],
    replying = action === 'reply',
    editing = action === 'edit';
  const heading = replying ? 'Ответ' : editing ? 'Изменить комментарий' : 'Новое обсуждение';
  const origin = item ? item.target : target(sourceId, pos);
  const box = document.createElement('section');
  box.id = 'compose';
  box.className = 'discussion composing';
  box.draft = { pos, action, id: item?.id };
  box.original = editing ? item.message.trim() : '';
  box.innerHTML = `<div class="row"><span class="rangeTag">${rangeTitle(pos)}</span>
      <strong>${heading}</strong><span class="space"></span>
      ${
        replying
          ? ''
          : '<select aria-label="Важность" id="inlineLevel">' +
            ['Вопрос', 'Мелочь', 'Важно', 'Блокер']
              .map((s) => '<option>' + s + '</option>')
              .join('') +
            '</select>'
      }
    </div>
    <textarea id="inlineText" maxlength="8000" aria-label="Комментарий" placeholder="${replying ? 'Ответить на замечание…' : 'Что стоит проверить и почему?'}"></textarea>
    <div class="row"><small>Ctrl + Enter</small><span class="space"></span>
    <button id="discardInline">Отмена</button>
    <button class="accent" id="postInline">${replying ? 'Ответить' : editing ? 'Сохранить' : 'Начать обсуждение'}</button></div>`;
  const thread = codePane.querySelector('[data-thread="' + index + '"]');
  (thread || row).after(box);
  const field = $('inlineText');
  if (editing) {
    field.value = item.message;
    $('inlineLevel').value = item.severity;
  }
  function submit() {
    const message = field.value.trim();
    if (!message) {
      field.focus();
      return;
    }
    const now = new Date().toISOString();
    if (replying) {
      (item.replies ||= []).push({ message, created: now });
      item.updated = now;
    } else {
      const note = item || {
        id: crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2),
        created: now,
        target: origin,
        done: false,
        replies: [],
      };
      Object.assign(note, { message, updated: now, severity: $('inlineLevel').value });
      if (!item) notes.push(note);
    }
    box.remove();
    persist();
    savePlace();
    drawThreads();
    codePane
      .querySelector('[data-thread="' + (item ? index : notes.length - 1) + '"]')
      ?.scrollIntoView({ block: 'nearest' });
  }
  $('postInline').onclick = submit;
  $('discardInline').onclick = () => {
    box.remove();
    savePlace();
  };
  field.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      dropDraft();
    }
  };
  box.scrollIntoView({ block: 'nearest' });
  field.focus({ preventScroll: true });
}
source.addEventListener('cancel', (e) => {
  if (!dropDraft()) e.preventDefault();
});
function readRow(row) {
  return { old: row.id[1] === 'o', line: Number(row.id.slice(2)) };
}
codePane.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('[data-plus],[data-line],[data-old]');
  if (!b || e.button !== 0 || !e.isPrimary) return;
  const { old, line } = readRow(b.closest('.line'));
  const anchor = e.shiftKey && sel.old === old ? sel.anchor : line;
  sweep = {
    id: e.pointerId,
    anchor,
    old,
    start: line,
    line,
    plus: b.dataset.plus != null,
    previous: sel,
  };
  b.setPointerCapture(e.pointerId);
  codePane.classList.add('sweeping');
  if (!sweep.plus) codeRange(anchor, line, old);
});
codePane.addEventListener('pointermove', (e) => {
  if (sweep?.id !== e.pointerId) return;
  const row = document.elementFromPoint(e.clientX, e.clientY)?.closest('.line');
  if (!row) return;
  const { old, line } = readRow(row);
  if (old !== sweep.old || line === sweep.line) return;
  sweep.line = line;
  codeRange(sweep.anchor, line, old);
  const bounds = codePane.getBoundingClientRect();
  if (e.clientY < bounds.top + 24) codePane.scrollTop -= 23;
  if (e.clientY > bounds.bottom - 24) codePane.scrollTop += 23;
});
function endSweep(e) {
  if (sweep?.id !== e.pointerId) return;
  const s = sweep;
  sweep = null;
  codePane.classList.remove('sweeping');
  if (e.type !== 'pointerup') return;
  if (s.start !== s.line || s.plus) {
    const prev = s.previous;
    if (
      s.plus &&
      !e.shiftKey &&
      s.start === s.line &&
      prev.old === s.old &&
      prev.first <= s.line &&
      prev.last >= s.line
    )
      openComposer(prev);
    else {
      codeRange(s.anchor, s.line, s.old);
      openComposer(sel);
    }
  }
}
for (const kind of ['pointerup', 'pointercancel', 'lostpointercapture'])
  codePane.addEventListener(kind, endSweep);
// Native text selection also sets the comment range without changing the clipboard.
codePane.addEventListener('mouseup', (e) => {
  if (e.target.closest('button,textarea,.discussion')) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const lineOf = (node) => (node?.nodeType === 1 ? node : node?.parentElement)?.closest('.line');
  const a = lineOf(selection.anchorNode),
    b = lineOf(selection.focusNode);
  if (!a || !b || !codePane.contains(a) || !codePane.contains(b)) return;
  const start = readRow(a),
    end = readRow(b);
  if (start.old === end.old) codeRange(start.line, end.line, start.old);
});

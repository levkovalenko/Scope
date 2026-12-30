// Rust owns open snapshots and the allowlist of previously picked sources.
// Keep only UI state in the WebView, addressed by the complete comparison key.
let switching = false,
  recentItems = [],
  tabOrder = [];
const placeKey = (k) => 'scope.place.v1.' + k;
function savedJson(key, fallback = null) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
const readPlace = (k) => savedJson(placeKey(k));
function identity(n) {
  return n && { path: n.path, name: n.name, kind: n.kind, start: n.start };
}
function locate(ref) {
  return ref
    ? N.findIndex(
        (n) =>
          n.path === ref.path &&
          n.name === ref.name &&
          n.kind === ref.kind &&
          n.start === ref.start,
      )
    : -1;
}
function savePlace() {
  if (!desktop || switching || !G) return true;
  const box = $('compose');
  const code =
    source.open && sourceFile && sel
      ? {
          path: sourceFile.path,
          revision: sourceFile.revision,
          base: G.meta.base,
          node: identity(N[sourceId]),
          pos: box?.draft.pos || sel,
          top: $('code').scrollTop,
          left: $('code').scrollLeft,
          delta: $('delta')?.checked,
          draft: box
            ? { ...box.draft, text: $('inlineText').value, level: $('inlineLevel')?.value }
            : null,
        }
      : null;
  const state = {
    code,
    chosen: identity(N[chosen]),
    review: reviewMode,
    context: reviewContext,
    layers,
    find: $('find').value,
    near: $('near').checked,
    type: $('type').value,
    density,
    orbit,
    camera: { ...view, w: W, h: H, auto: mapState.auto },
    scroll: $('tree').scrollTop,
  };
  try {
    localStorage.setItem(placeKey(G.meta.key), JSON.stringify(state));
    return true;
  } catch {
    notify('Не удалось записать состояние ревью. Скопируйте черновик.');
    return false;
  }
}
function rememberLoose(c) {
  if (!c.draft?.text) return;
  const key = 'scope.loose.' + G.meta.key;
  const list = savedJson(key, []);
  if (
    !list.some(
      (x) => x.path === c.path && x.revision === c.revision && x.draft.text === c.draft.text,
    )
  ) {
    list.push(c);
    localStorage.setItem(key, JSON.stringify(list));
  }
}
async function restorePlace(state) {
  $('find').value = state.find || '';
  $('near').checked = !!state.near;
  const id = locate(state.chosen);
  if (id >= 0) select(id, true);
  else tree();
  const camera = state.camera;
  mapState.animation = null;
  mapState.routes = null;
  mapState.anchor = null;
  mapState.auto = true;
  view = overview();
  if (camera && !camera.auto && Number.isFinite(camera.k) && camera.k > 0) {
    view = { x: camera.x + (W - camera.w) / 2, y: camera.y + (H - camera.h) / 2, k: camera.k };
    mapState.auto = false;
  }
  $('tree').scrollTop = state.scroll || 0;
  if (state.orbit) setOrbit(true);
  render();
  const c = state.code;
  if (!c) return;
  const f = F.findIndex((f) => f.path === c.path);
  const same = f >= 0 && F[f].revision === c.revision && (!c.pos.old || c.base === G.meta.base);
  const d = c.draft;
  const index = d?.id ? notes.findIndex((n) => n.id === d.id) : -1;
  if (!same || (d && d.action !== 'new' && index < 0)) {
    rememberLoose(c);
    if (!d?.text) notify('Файл изменился. Предыдущий диапазон не выделен.');
    return;
  }
  const node = locate(c.node);
  await showCode(node < 0 ? f : node, c.pos.first, c.pos.old, c.pos.last);
  if (!source.open) {
    rememberLoose(c);
    return;
  }
  if ($('delta') && !c.pos.old && $('delta').checked !== c.delta) {
    $('delta').checked = c.delta;
    $('delta').onchange();
  }
  if (d) {
    openComposer(c.pos, d.action, index);
    if (!$('inlineText')) {
      rememberLoose(c);
      return;
    }
    $('inlineText').value = d.text;
    if ($('inlineLevel') && d.level) $('inlineLevel').value = d.level;
  }
  $('code').scrollTop = c.top;
  $('code').scrollLeft = c.left;
}
function looseContent() {
  const rows = savedJson('scope.loose.' + G.meta.key, []);
  return rows
    .map(
      (c, i) =>
        `<div class="note"><strong>Черновик · ${esc(c.path)} · ${esc(rangeTitle(c.pos))}</strong><p>${esc(c.draft.text)}</p><button class="border" data-remove-loose="${i}">Удалить черновик</button></div>`,
    )
    .join('');
}
function showLooseDraft() {
  const content = looseContent();
  if (content && !source.open && !panel.open)
    modal(
      'Черновики без привязки',
      '<p>Файл или диапазон изменился. Текст доступен в «Замечаниях».</p>' + content,
    );
}
function reviewArchive() {
  panel.insertAdjacentHTML('beforeend', looseContent());
  if (!G.meta.legacy_key) return;
  const legacy = savedJson('scope.review.v1.' + G.meta.legacy_key, []);
  if (!legacy.length) return;
  panel.insertAdjacentHTML(
    'beforeend',
    `<details><summary>Прежние замечания проекта · ${legacy.length}</summary><p>Сохранены до разделения по веткам.</p>${legacy.map((n) => `<div class="note"><strong>${esc(locationText(n.target))}</strong><p>${esc(n.message)}</p>${replies(n)}</div>`).join('')}</details>`,
  );
}
// A unique identical file is a safe rename candidate. Leave changed or
// ambiguous targets available in the discussion list at the original path.
function followRenames() {
  if (!notes.length) return;
  const current = new Set(),
    byRevision = new Map();
  for (const f of rawGraph.files) {
    if (f.diff.status === 'D') continue;
    current.add(f.path);
    byRevision.set(f.revision, byRevision.has(f.revision) || f.diff.status !== 'A' ? null : f.path);
  }
  let changed = false;
  for (const { target: t } of notes) {
    if (t.kind !== 'lines' || t.side === 'old' || current.has(t.path)) continue;
    const path = byRevision.get(t.revision);
    if (path) {
      t.previousPath = t.path;
      t.path = path;
      t.stale = false;
    } else t.stale = true;
    changed = true;
  }
  if (changed)
    try {
      localStorage.setItem(storage, JSON.stringify(notes));
    } catch {
      storageOK = false;
    }
}
function tabName(t) {
  const name = t.title.split('/').at(-1);
  const branch = t.branch || t.head;
  const rev = (t.committed ? branch : branch ? 'Правки · ' + branch : '') || 'Папка';
  const base = t.base && (t.committed || t.base !== 'HEAD') ? ' → ' + t.base : '';
  return `<strong>${esc(name)}</strong><small>${esc(rev + base)}</small>`;
}
async function updateTabs(current = G?.meta.key) {
  if (!desktop) return;
  const history = await request('/history').catch(() => null);
  if (!history) {
    notify('История временно недоступна');
    return;
  }
  if (!history.stored) notify('История доступна только до выхода');
  recentItems = history.recent;
  const open = recentItems.filter((i) => i.open);
  tabOrder = tabOrder.filter((k) => open.some((i) => i.key === k));
  for (const row of open) if (!tabOrder.includes(row.key)) tabOrder.push(row.key);
  const html =
    tabOrder
      .map((k) => {
        const row = open.find((t) => t.key === k);
        const draft = k !== current && readPlace(k)?.code?.draft?.text;
        return `<div class="deskTab ${k === current ? 'active' : ''}"><button data-resume="${esc(k)}" aria-current="${k === current}" title="${esc(row.link || row.root)}">${tabName(row)}${draft ? '<i title="Черновик"></i>' : ''}</button><button data-close-tab="${esc(k)}" aria-label="Закрыть вкладку">×</button></div>`;
      })
      .join('') +
    '<button class="addTab" data-add-tab title="Новый проект или ревью">＋ Открыть</button>';
  for (const strip of [$('deskTabs'), $('codeTabs')]) {
    strip.hidden = !tabOrder.length;
    strip.innerHTML = html;
    strip.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}
function recentHtml() {
  if (!desktop || !recentItems.length) return '';
  return `<div id="recentBox"><div class="sourceTitle"><span>Недавние ревью</span><small>${recentItems.length}</small></div><div class="recentList scroll">${recentItems.map((t) => `<div class="recentRow"><button data-resume="${esc(t.key)}"><div>${tabName(t)}</div><small>${esc(t.link || t.root)}</small></button>${t.open ? '<small class="green">Открыто</small>' : `<button data-forget="${esc(t.key)}" title="Убрать из истории">×</button>`}</div>`).join('')}</div></div>`;
}
async function closeTab(key) {
  if (G.meta.key === key) {
    const next = tabOrder.find((k) => k !== key);
    if (next) {
      await scan({ resume: next, warm: true });
      if (G.meta.key === key) return;
    } else {
      if (!savePlace()) return;
      switching = true;
      if (checking) await request('/types/cancel', {}).catch(() => {});
      await request('/close', { key });
      location.reload();
      return;
    }
  }
  await request('/close', { key });
  await updateTabs();
}
document.addEventListener('click', async (e) => {
  if (!desktop || switching) return;
  const b = e.target.closest('button');
  if (!b) return;
  const { resume, closeTab: key, addTab, forget, removeLoose } = b.dataset;
  if (addTab != null) sourcePicker();
  if (resume) {
    if (resume === G?.meta.key) {
      panel.close();
      return;
    }
    const item = recentItems.find((i) => i.key === resume);
    if (item)
      await scan({
        resume,
        warm: item.open,
        fromServer: !item.open && !!(item.link || item.review),
      });
  }
  if (key) await closeTab(key);
  if (forget) {
    await request('/forget', { key: forget });
    await updateTabs();
    b.closest('.recentRow').remove();
    if (!$('recentBox')?.querySelector('.recentRow')) $('recentBox')?.remove();
  }
  if (removeLoose != null && confirm('Удалить сохранённый черновик?')) {
    const name = 'scope.loose.' + G.meta.key,
      list = savedJson(name, []);
    list.splice(+removeLoose, 1);
    localStorage.setItem(name, JSON.stringify(list));
    review();
  }
});
if (desktop) {
  window.addEventListener('pagehide', savePlace);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) savePlace();
  });
  document.addEventListener('input', (e) => {
    if (e.target.matches('#inlineText,#inlineLevel,#find')) savePlace();
  });
  let timer;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(savePlace, 200);
  };
  for (const name of ['click', 'pointerup', 'wheel', 'scroll', 'keyup', 'close'])
    document.addEventListener(name, schedule, { capture: true, passive: true });
}

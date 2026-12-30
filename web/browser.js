// A fragment is consumed once and removed before any request for project data.
const browserSession = { view: 0, key: '' };
async function connectBrowser() {
  document.body.classList.add('landing');
  $('busy').hidden = true;
  const incoming = location.hash.slice(1);
  if (incoming) history.replaceState(null, '', location.pathname);
  let error = '';
  try {
    browserSession.key = incoming || sessionStorage.getItem('scope.local.session') || '';
    if (browserSession.key) {
      const session = await request('/connect', {});
      browserSession.view = session.view;
      sessionStorage.setItem('scope.local.session', browserSession.key);
      if (!session.choose) return scan();
      await updateTabs();
      return sourcePicker();
    }
  } catch (e) {
    error = e.message;
    browserSession.key = '';
  }
  const port = location.port && location.port !== '7317' ? ' --port ' + location.port : '';
  modal(
    'Подключение к Scope',
    `<p>Откройте Scope через меню приложений или выполните на компьютере с сервером</p>
  <pre class="snippet">scope-map --open${esc(port)}</pre>
  <p>Если браузер на другом компьютере, получите ссылку командой <code>scope-map --link${esc(port)}</code> и откройте её в адресной строке. Ссылка действует до остановки сервера. Не передавайте её другим людям.</p>
  <p class="amber" role="alert">${esc(error)}</p>`,
  );
  panel.querySelector('[data-act=close]').hidden = true;
}
function chooseFolder(start = '', message = '') {
  modal(
    'Открыть папку',
    `<div id="folderForm">
    <label for="folderPath">Путь на компьютере с запущенным Scope</label>
    <div class="folderBar">
      <button id="folderHome" title="Домашняя папка" class="border">${glyph('home')}</button>
      <button id="folderUp" title="На уровень выше" class="border" disabled>↑</button>
      <input id="folderPath" autocomplete="off" spellcheck="false" placeholder="Абсолютный путь или ~/">
      <button id="folderGo" class="border">Перейти</button>
    </div>
    <div class="row"><small id="folderCount" role="status"></small><span class="space"></span>
      <label><input id="showHidden" type="checkbox"> Скрытые папки</label>
    </div>
    <div id="folders" class="scroll"></div>
    <p id="folderError" role="alert" class="amber"></p>
    <div class="folderBar"><button id="backSources" class="border">Назад</button>
      <span class="space"></span><button id="openFolder" class="accent">Открыть проект</button>
    </div></div>`,
  );
  if (!G) panel.querySelector('[data-act=close]').hidden = true;
  const field = $('folderPath'),
    error = $('folderError'),
    items = $('folders'),
    show = $('showHidden'),
    up = $('folderUp'),
    count = $('folderCount');
  let seq = 0,
    folder;
  function paint() {
    items.replaceChildren();
    for (const entry of folder.entries) {
      const name = entry.split(/[\\/]/).at(-1);
      if (!show.checked && name.startsWith('.')) continue;
      const b = document.createElement('button');
      b.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 5h7l2 3h9v12H3Z"/></svg><span class="trim">${esc(name)}</span><small>›</small>`;
      b.title = entry;
      b.onclick = () => browse(entry);
      items.appendChild(b);
    }
    count.textContent =
      'Подпапок · ' + items.childElementCount + (folder.truncated ? ' · показана часть' : '');
    if (!items.childElementCount)
      items.innerHTML = '<small>Вложенных папок не видно. Можно открыть текущую папку.</small>';
    items.scrollTop = 0;
  }
  async function browse(path, warn = '') {
    const id = ++seq;
    field.value = path;
    count.textContent = 'Читаю каталог…';
    error.textContent = '';
    up.disabled = true;
    items.replaceChildren();
    try {
      const data = await request('/folders', { path });
      if (id !== seq || !field.isConnected) return;
      folder = data;
      field.value = folder.path;
      field.scrollLeft = field.scrollWidth;
      up.disabled = !folder.parent;
      error.textContent = warn;
      paint();
    } catch (e) {
      if (id !== seq) return;
      count.textContent = '';
      error.textContent = e.message;
    }
  }
  show.onchange = () => {
    if (folder) paint();
  };
  $('folderHome').onclick = () => browse('');
  up.onclick = () => browse(folder.parent);
  $('folderGo').onclick = () => browse(field.value);
  $('backSources').onclick = () => sourcePicker();
  $('openFolder').onclick = () => {
    if (!field.value.trim()) return field.focus();
    scan({ pick: true, path: field.value });
  };
  field.oninput = () => {
    ++seq;
    folder = null;
    items.replaceChildren();
    up.disabled = true;
    error.textContent = '';
    count.textContent = 'Enter — перейти к папке';
  };
  field.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.ctrlKey) $('openFolder').click();
      else browse(field.value);
    }
  };
  browse(start, message);
}

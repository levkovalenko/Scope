// The WebView only talks to Scope's own protocol. The API token is never
// placed in the URL, stored preferences, remote metadata or exports.
function sourcePicker(previous = {}, error = '') {
  const clean = previous.link || '';
  const privateServer =
    previous.server && !['https://github.com', 'https://gitlab.com'].includes(previous.server);
  modal(
    'Открыть проект',
    `
    <div id="sources">
      <div class="sourceGroup">
        <div class="sourceTitle"><span>По ссылке</span><small>GitHub · GitLab</small></div>
        <label for="remoteLink">Репозиторий, Pull Request или Merge Request</label>
        <input id="remoteLink" type="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/project" value="${esc(clean)}">
        <div id="remoteHint" class="muted"></div>
        <details id="access" ${privateServer || error || previous.revision || previous.native ? 'open' : ''}>
          <summary>Доступ, версия и корпоративный GitLab</summary>
          <div id="serverRow"><label for="serverUrl">Доверенный адрес GitLab</label>
          <input id="serverUrl" autocomplete="off" spellcheck="false" type="url" placeholder="https://gitlab.company.ru" value="${esc(privateServer ? previous.server : '')}"></div>
          <label for="readToken">Токен чтения для закрытого проекта</label>
          <input type="password" id="readToken" spellcheck="false" autocomplete="new-password" placeholder="Только на время работы с этим проектом">
          <div id="refRow"><label for="remoteRef">Ветка, тег или SHA</label>
          <input id="remoteRef" spellcheck="false" autocomplete="off" value="${esc(previous.revision || '')}" placeholder="Основная ветка"></div>
          <label class="nativeOpt"><input type="checkbox" id="tempNative" ${previous.native ? 'checked' : ''}> Разрешить временные файлы для типизации Rust и C++</label>
        </details>
        <p id="remoteError" role="alert" class="amber" ${error ? '' : 'hidden'}>${esc(error)}</p>
        <button id="openLink" class="accent wide">Открыть по ссылке</button>
      </div>
      <button id="localProject" class="border wide" data-act="pick">${glyph('home')}Открыть папку на компьютере</button>
      <small>Scope анализирует код на этом компьютере. По умолчанию исходники по ссылке остаются в памяти. Замечания сохраняются в профиле окна.</small>
    </div>`,
  );
  if (!G) $('panel').querySelector('[data-act=close]').hidden = true;
  const link = $('remoteLink'),
    access = $('access'),
    server = $('serverUrl'),
    token = $('readToken'),
    ref = $('remoteRef');
  let lastOrigin;
  function preview() {
    let url;
    try {
      url = new URL(link.value.trim());
    } catch {}
    const origin = url?.origin;
    if (lastOrigin && lastOrigin !== origin) {
      token.value = '';
      server.value = '';
    }
    lastOrigin = origin;
    const standard = ['https://gitlab.com', 'https://github.com'].includes(origin);
    const review = url && /\/(?:-\/merge_requests|pull)\/\d+/.test(url.pathname);
    $('refRow').hidden = !!review;
    $('serverRow').hidden = standard;
    if (url && !standard) access.open = true;
    $('remoteHint').textContent = !url
      ? 'Можно вставить ссылку прямо из браузера.'
      : !standard
        ? 'Подтвердите адрес сервера ниже, включая порт и путь установки.'
        : review
          ? 'Scope определит обе версии и откроет изменения.'
          : 'Откроется карта выбранной версии репозитория.';
    $('openLink').disabled = !link.value.trim();
  }
  link.oninput = preview;
  server.oninput = () => {
    token.value = '';
  };
  preview();
  function open() {
    if (!link.value.trim()) return link.focus();
    let url;
    try {
      url = new URL(link.value.trim());
    } catch {}
    if (!url || url.protocol !== 'https:' || url.username || url.password) {
      $('remoteError').hidden = false;
      $('remoteError').textContent =
        'Нужна HTTPS-ссылка без логина и пароля. Токен укажите отдельно.';
      return;
    }
    const remote = {
      link: link.value.trim().split(/[?#]/)[0],
      server: $('serverRow').hidden ? '' : server.value.trim(),
      token: token.value.trim(),
      revision: $('refRow').hidden ? '' : ref.value.trim(),
      native: $('tempNative').checked,
    };
    token.value = '';
    scan({ remote });
  }
  $('openLink').onclick = open;
  $('sources').onkeydown = (ev) => {
    if (ev.key === 'Enter' && ev.target.matches('input:not([type=checkbox])')) {
      ev.preventDefault();
      open();
    }
  };
  link.focus();
}
function sourceSettings(m) {
  const o = m.remote;
  modal(
    'Удалённый снимок',
    `<p class="remoteAddress">${esc(o.link)}</p>
  <div class="sourceGroup"><b>${esc(m.branch)}</b><p class="sub">${esc(m.head)}</p>
  ${o.review ? `<p>Целевая ветка · ${esc(m.reference)} · ${esc(o.target.slice(0, 12))}<br>Общая база · ${esc(m.base.slice(0, 12))}</p>` : ''}
  <p class="muted">${o.native ? 'Для проверки типов Rust и C++ разрешены временные файлы.' : 'Исходники в памяти. Для Rust и C++ доступен статический граф.'} История правок не загружается.</p></div>
  ${snapshot ? 'Автономная карта содержит сохранённую версию проекта.' : '<p>Обновление заново получит версию с сервера. При ошибке останется текущий снимок.</p><button id="reloadSource" class="accent wide">Обновить с сервера</button><button id="editSource" class="border wide">Изменить источник или доступ</button>'}`,
  );
  if (!snapshot) {
    $('reloadSource').onclick = () => scan({ refresh: true });
    $('editSource').onclick = () => sourcePicker(o);
  }
}
function sourceProgress() {
  modal(
    'Открываю проект',
    '<p id="remotePhase" role="status">Подключение к серверу…</p><button id="cancelRemote" class="border">Отменить</button>',
  );
  panel.querySelector('[data-act=close]').hidden = true;
  const label = $('remotePhase'),
    btn = $('cancelRemote');
  btn.onclick = async () => {
    btn.disabled = true;
    label.textContent = 'Отменяю загрузку…';
    await request('/remote/cancel', {}).catch(() => {});
  };
  const labels = [
    'Подключение к серверу…',
    'Определяю версии…',
    'Получаю исходники…',
    'Получаю базу сравнения…',
    'Строю карту…',
  ];
  return setInterval(async () => {
    const stage = await request('/remote/status').catch(() => 0);
    if (!btn.disabled) label.textContent = labels[stage] || labels[0];
  }, 500);
}
function nativeInMemory(m) {
  return m.remote && !m.remote.native;
}
function supportsTypes(f, m) {
  return (
    f.diff.status !== 'D' &&
    (['Python', 'JavaScript', 'TypeScript'].includes(f.lang) ||
      (!nativeInMemory(m) && ['Rust', 'C++'].includes(f.lang)))
  );
}

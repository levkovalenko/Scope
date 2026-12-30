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
      ${recentHtml()}
      <div class="sourceGroup">
        <div class="sourceTitle"><span>По ссылке</span><small>GitHub · GitLab</small></div>
        <label for="remoteLink">Репозиторий, Pull Request или Merge Request</label>
        <input id="remoteLink" type="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/project" value="${esc(clean)}">
        <div id="remoteHint" class="muted"></div>
        <details id="access" ${privateServer || error || previous.revision || previous.base || previous.native ? 'open' : ''}>
          <summary>Доступ, версия и корпоративный GitLab</summary>
          <div id="serverRow"><label for="serverUrl">Доверенный адрес GitLab</label>
          <datalist id="recentServers"></datalist><input id="serverUrl" list="recentServers" autocomplete="off" spellcheck="false" type="url" placeholder="https://gitlab.company.ru" value="${esc(privateServer ? previous.server : '')}"></div>
          ${desktop && vaultLabel ? `<label for="accessMode">Хранение токена</label><select id="accessMode"><option value="">Только в этой вкладке</option><option value="save">Сохранить или заменить в ${esc(vaultLabel)} для этого сервера</option><option value="saved">Использовать токен из ${esc(vaultLabel)}</option></select><button id="forgetToken" class="border" hidden>Удалить из ${esc(vaultLabel)}</button>` : ''}
          <label id="tokenLabel" for="readToken">Токен чтения для закрытого проекта</label>
          <input type="password" id="readToken" spellcheck="false" autocomplete="new-password" placeholder="Только на время работы с этим проектом">
          <div id="refRow"><label for="remoteRef">Ветка, тег или SHA</label>
          <input id="remoteRef" spellcheck="false" autocomplete="off" value="${esc(previous.revision || '')}" placeholder="Основная ветка">
          ${desktop ? '<label for="remoteBase">С чем сравнить</label><input id="remoteBase" spellcheck="false" autocomplete="off" placeholder="Без сравнения">' : ''}</div>
          <label class="nativeOpt"><input type="checkbox" id="tempNative" ${previous.native ? 'checked' : ''}> Разрешить временные файлы для типизации Rust и C++</label>
        </details>
        <p id="remoteError" role="alert" class="amber" ${error ? '' : 'hidden'}>${esc(error)}</p>
        <button id="openLink" class="accent wide">Открыть по ссылке</button>
      </div>
      <button id="localProject" class="border wide" data-act="pick">${glyph('home')}${browserHost ? 'Открыть папку на сервере Scope' : 'Открыть папку на компьютере'}</button>
      <small>${browserHost ? 'Код анализируется на машине с запущенным Scope. Замечания и черновики хранятся в этом браузере.' : 'Scope анализирует код на этом компьютере. По умолчанию исходники по ссылке остаются в памяти. Замечания сохраняются в профиле окна.'}</small>
    </div>`,
  );
  if (!G) $('panel').querySelector('[data-act=close]').hidden = true;
  const link = $('remoteLink'),
    access = $('access'),
    server = $('serverUrl'),
    token = $('readToken'),
    ref = $('remoteRef');
  const accessMode = $('accessMode');
  const servers = [
    ...new Set(
      recentItems
        .map((r) => r.server)
        .filter((s) => s && !['https://github.com', 'https://gitlab.com'].includes(s)),
    ),
  ];
  $('recentServers').replaceChildren(...servers.map((s) => new Option(s, s)));
  function tokenMode() {
    if (!accessMode) return;
    const saved = accessMode.value === 'saved';
    token.hidden = $('tokenLabel').hidden = saved;
    $('forgetToken').hidden = !saved;
    if (saved) token.value = '';
  }
  if (desktop) $('remoteBase').value = previous.base || '';
  if (accessMode) {
    accessMode.onchange = tokenMode;
    $('forgetToken').onclick = async () => {
      try {
        const address = new URL(link.value.trim());
        const host = $('serverRow').hidden ? address.origin : server.value.trim();
        if (
          !confirm(
            'Удалить токен Scope из ' +
              vaultLabel +
              ' для ' +
              host +
              '? Открытые сеансы сохранят доступ до закрытия.',
          )
        )
          return;
        await request('/credentials/delete', { link: link.value.trim(), server: host });
        accessMode.value = '';
        tokenMode();
        $('remoteHint').textContent = 'Токен удалён из ' + vaultLabel + '.';
      } catch (e) {
        $('remoteError').hidden = false;
        $('remoteError').textContent = e.message;
      }
    };
  }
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
      if (accessMode) {
        accessMode.value = '';
        tokenMode();
      }
    }
    lastOrigin = origin;
    const standard = ['https://gitlab.com', 'https://github.com'].includes(origin);
    const review = url && /\/(?:-\/merge_requests|pull)\/\d+/.test(url.pathname);
    $('refRow').hidden = !!review;
    $('serverRow').hidden = standard;
    if (url && !standard) {
      access.open = true;
      if (!server.value)
        server.value =
          servers
            .filter((s) => url.href.startsWith(s + '/'))
            .sort((a, b) => b.length - a.length)[0] || '';
    }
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
    if (accessMode) {
      accessMode.value = '';
      tokenMode();
    }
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
      base: $('refRow').hidden ? '' : $('remoteBase')?.value.trim() || '',
      native: $('tempNative').checked,
    };
    token.value = '';
    scan({ remote, access: accessMode?.value });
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
  if (desktop) return compareVersions(m);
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

function compareVersions(m) {
  const o = m.remote,
    remote = !!o;
  const item = recentItems.find((i) => i.key === m.key);
  const fixed = !!(o?.review || item?.review);
  const remembered =
    !remote &&
    recentItems.find((i) => item?.root && i.root === item.root && i.base && i.base !== 'HEAD');
  const sha = (x) => esc(x?.slice(0, 12));
  modal(
    'Сравнение версий',
    `
  <div class="sourceGroup">
    <strong>${esc(m.title)}</strong>
    ${
      m.git
        ? `<div class="pairSummary">
      <div>Проверяем <b>${esc(m.branch)}${m.committed ? '' : ' · правки'}</b><code>${sha(m.head)}</code></div>
      <div>Цель <b>${esc(m.reference)}</b><code>${sha(m.target)}</code></div>
      <div>Общий предок <code>${sha(m.base)}</code></div>
    </div>`
        : '<p>Папка без истории Git</p>'
    }
    ${o ? `<p class="remoteAddress">${esc(o.link)}</p><small>${o.native ? 'Разрешены временные файлы для типизации.' : 'Исходники в памяти.'}</small>` : ''}
    <div class="pairActions"><button id="rebuild" class="border">Перестроить карту</button>
    <button id="reloadSource" class="border">${remote || fixed ? 'Обновить с сервера' : m.git ? 'Обновить из Git' : 'Перечитать папку'}</button></div>
  </div>
  ${
    m.git && !o?.review
      ? `<div class="pairOptions">
    <h3>Открыть сравнение во вкладке</h3>
    ${!remote ? `<label class="nativeOpt"><input type="checkbox" id="worktree" ${!m.committed ? 'checked' : ''}> Рабочая копия с локальными правками</label>` : ''}
    <div class="pairFields">
      <label>Что проверить<input id="headRef" autocomplete="off" spellcheck="false" list="versions" value="${esc(fixed ? '' : m.selected || m.branch)}" placeholder="${remote ? 'Основная ветка' : 'HEAD'}"></label>
      <button id="swapRefs" title="Поменять местами">⇄</button>
      <label>С чем сравнить<input id="base" autocomplete="off" spellcheck="false" list="versions" value="${esc(o ? o.base : m.reference)}" placeholder="${remote ? 'Без сравнения' : 'HEAD'}"></label>
    </div>
    <datalist id="versions"></datalist>
    <small id="refHint">Введите ветку, тег или SHA.</small>
    ${remote ? '<button id="branchList" class="green">Загрузить ветки</button>' : ''}
    <button id="openPair" class="wide accent">Открыть сравнение</button>
    ${
      remote
        ? ''
        : `<details><summary>Получить PR или MR через git fetch из origin</summary>
      <input id="url" type="url" placeholder="HTTPS-ссылка на PR или MR">
      <small>Целевая ветка указывается в поле «С чем сравнить».</small>${btn('Получить и сравнить', 'fetch', 'border wide')}</details>`
    }
  </div>`
      : ''
  }
  ${o ? '<button id="editSource" class="border wide">Изменить источник или доступ</button>' : ''}`,
  );
  $('rebuild').onclick = () => scan({ resume: m.key, warm: true });
  $('reloadSource').onclick = () => scan({ refresh: true, fromServer: fixed || remote });
  if (o) $('editSource').onclick = () => sourcePicker(o);
  if (!$('openPair')) return;
  const head = $('headRef'),
    base = $('base'),
    work = $('worktree'),
    list = $('versions');
  let refs = [];
  async function branches() {
    const hint = $('refHint');
    hint.textContent = 'Получаю ветки…';
    try {
      refs = await request('/branches', {});
      if (!list.isConnected) return;
      list.replaceChildren(...refs.map((v) => new Option(v, v)));
      hint.textContent =
        (remote && refs.length === 100 ? 'Первые 100 веток. ' : '') +
        'Можно ввести ветку, тег или SHA вручную.';
    } catch (e) {
      hint.textContent = e.message;
    }
  }
  if (work) {
    work.onchange = () => {
      head.disabled = $('swapRefs').disabled = work.checked;
      if (work.checked) head.value = '';
      else if (base.value === 'HEAD') {
        const suggested = [remembered?.base, 'origin/main', 'main', 'origin/master', 'master'].find(
          (v) => refs.includes(v),
        );
        if (suggested) base.value = suggested;
      }
    };
    if (work.checked) work.onchange();
    branches();
  } else $('branchList').onclick = branches;
  $('swapRefs').onclick = () => {
    [head.value, base.value] = [base.value, head.value];
  };
  $('openPair').onclick = () =>
    scan({
      base: base.value.trim() || (remote ? '' : 'HEAD'),
      head: work?.checked ? '' : head.value.trim() || (remote ? '' : 'HEAD'),
      committed: !work?.checked,
      fromServer: remote,
    });
}

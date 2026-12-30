# Сборка, CLI и тесты

[Руководство](Home.md) · [Скачать сборку](https://github.com/levkovalenko/Scope/releases) · [Задачи](https://github.com/levkovalenko/Scope/issues)

## Сборка из исходников

На Linux для HTTPS нужны pkg-config и заголовки OpenSSL, в Debian и Ubuntu это пакеты `pkg-config` и `libssl-dev`. В Windows используется системная TLS-библиотека. [Запуск по ссылке и токены](Remote.md).

Для повторения сборки использовались Rust 1.89.0, Cargo.lock, компилятор C и системный линкер. На Windows подходит Rust MSVC и Visual Studio Build Tools с C++. Под Linux использовался GCC. Установка Rust, зависимостей Cargo и Git требует собственного окружения. Для готового интерфейса npm не требуется. Готовый ZIP Windows содержит оба языковых сервера. Для сборки из исходников на Linux установите rust-analyzer через rustup и clangd через пакетный менеджер. В PATH нужны исполняемые файлы. Можно указать абсолютные пути в `SCOPE_RUST_ANALYZER` и `SCOPE_CLANGD`. На Linux для проверки типов нужен Node.js 22 или 24 в PATH. При самостоятельной сборке под Windows поместите папку engines с Node.js рядом с программой, см. engines/README.md. Предварительно собранный модуль Blood уже в web/graph.wasm.

```sh
cargo build --locked --release
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

Для повторной сборки аналитики с Blood 0.0.26, Clang и wasm-ld выполните следующие команды перед сборкой Rust.

```sh
cd core
blood check
blood build atlas --target wasm32-unknown-unknown --emit cdylib -o ../web/graph.wasm
cd ..
```

При кросс-компиляции x86_64-pc-windows-gnu требуется MinGW-w64. Скопируйте рядом с exe соответствующую x64 WebView2Loader.dll из каталога сборки webview2-com-sys. В подготовленном архиве она уже есть.

## CLI

```sh
target/release/scope-map ./project --json graph.json
target/release/scope-map ./project --fast --json fast-graph.json
target/release/scope-map ./project --semantic --json typed-graph.json
target/release/scope-map ./project --base main --committed --html branch.html
target/release/scope-map ./project --base origin/main --head origin/fix --json pair.json
target/release/scope-map ./project --base main --html combined.html
target/release/scope-map ./project --base origin/main --review https://gitlab.example.org/team/project/-/merge_requests/12 --json review-graph.json
```

По умолчанию CLI проверяет типы в поддерживаемых файлах и сохраняет быстрый граф с предупреждением при сбое анализатора. `--fast` отключает этот проход, `--semantic` требует завершения основного процесса типизации при наличии подходящих файлов. Статус каждого языкового сервера проверяйте отдельно в `semantic.engines`. При отсутствии одного сервера сохраняется быстрый граф его файлов. Для Blood используется статический граф. CLI создаёт только новые выходные файлы. Без флагов вывода на Windows открывается приложение, на Linux граф печатается в stdout. В Windows PowerShell для ожидания GUI-процесса при экспорте используйте Start-Process с -Wait.

**Конфиденциальность.** HTML содержит полные тексты файлов и именованные узлы деревьев. Используйте его для небольших проектов. В окне Windows детали запрашиваются по одному файлу. Граф JSON включает строки удаления и пути, а ревью может содержать выделенный код. Перед передачей проверяйте содержимое. Автоматической отправки результатов нет. Замечания сохраняются в localStorage профиля WebView2 по проекту и сравнению. В автономном HTML они зависят от браузера и расположения файла. Экспорт JSON служит переносимой копией.

## Проверки

Для интеграционных тестов нужны Python 3, Git и openssl. `tests/remote.py` создаёт локальный HTTPS-сервер с временным тестовым сертификатом и проверяет GitLab API без внешнего аккаунта. Браузерный сценарий дополнительно использует Playwright и Chromium. Для запуска полного набора в Linux нужны Node.js 22 или 24, Python 3.11+ и Chromium. У тестовых Git-репозиториев нет внешних зависимостей.

```sh
python3 tests/verify.py target/release/scope-map
python3 tests/semantic.py target/release/scope-map
python3 tests/fixture.py /tmp/invoice-audit
target/release/scope-map /tmp/invoice-audit --base main --semantic --html /tmp/demo.html
python3 tests/browser.py /tmp/demo.html /path/to/chromium
python3 tests/canvas.py /tmp/demo.html /path/to/chromium
python3 tests/workbench.py /tmp/demo.html /path/to/chromium
python3 tests/components.py /tmp/demo.html /path/to/chromium
python3 tests/threads.py /tmp/demo.html /path/to/chromium
python3 tests/background.py /tmp/demo.html /path/to/chromium
python3 tests/interop.py target/release/scope-map
python3 tests/bench.py target/release/scope-map 1000 10000
```

Граница проверок и дальнейший план описаны в [REQUIREMENTS.md](../../REQUIREMENTS.md). Источники грамматик и лицензии указаны в [notices](../../notices/Sources.md).

### Полная проверка в Linux

В активном виртуальном окружении с установленным Rust выполните следующие команды из корня проекта.

```sh
rustup component add clippy rustfmt rust-analyzer
export SCOPE_RUST_ANALYZER="$(rustup which rust-analyzer)"
export SCOPE_CLANGD="$(command -v clangd-18 || command -v clangd)"
python3 -m pip install playwright==1.62.0
python3 -m playwright install --with-deps chromium
bash scripts/check.sh
```

Переменная `CHROMIUM` позволяет указать путь к готовому исполняемому файлу Chromium.

### Пакет для Linux amd64

Для запуска из дерева исходников выполните `target/release/scope-map --serve --open`. [Все параметры и пример конфигурации](Browser.md).

После сборки Rust на Ubuntu 22.04 выполните на Linux amd64 с Python 3.11+, dpkg-deb и binutils

```sh
python3 scripts/package_linux.py --binary target/release/scope-map
sudo apt install ./out/Scope-*-linux-amd64.deb
python3 tests/linux_package.py
```

Скрипт сверяет SHA-256 скачанных инструментов. В CI пакет устанавливается, запускается и удаляется в контейнерах Ubuntu 22.04, 24.04 и Debian 12, 13. Проверка включает все четыре анализатора, запросы к HTTP API и остановку демона. Для запуска пользовательской службы нужна сессия systemd. `tests/localhost.py` открывает рабочий сервер в Chromium и проверяет ревью с черновиком после перезапуска.

### Переносимый архив Windows

После `cargo build --locked --release` выполните `python scripts/package_windows.py` из корня проекта. Требуются Python 3.11+, Git, доступ к реестру npm или локальный архив `--node-tgz node-win-x64-22.22.0.tgz`. Для rust-analyzer и clangd нужен доступ к GitHub Releases или каталог `--native-cache` с архивами `ra.zip` и `clangd.zip` из списка `NATIVE` в скрипте. Скрипт проверяет контрольные суммы, собирает ZIP в `out/`, распаковывает его на Windows и проверяет семантический анализ на примере из архива. Для кросс-сборки задайте `--build target/x86_64-pc-windows-gnu/release`. При запуске за пределами Windows проверяются структура архива и формат бинарных файлов.

[Повторная сборка анализаторов](../../engines/README.md) · [Изменения и выпуск версий](../../CONTRIBUTING.md)

### Установщик Windows x64

После сборки ZIP запустите `python scripts/installer.py` на Windows с Inno Setup 6 и PowerShell. Скрипт проверяет подпись загрузчика Microsoft WebView2 и собирает `out/Scope-<версия>-Setup.exe`. Установка выполняется для текущего пользователя. При отсутствии WebView2 потребуется интернет. Git устанавливается отдельно.

В CI на чистой учётной записи Windows команда `python scripts/installer.py --verify` выполняет настоящую установку, повторную установку, проверку CLI с четырьмя анализаторами и удаление. Тест проверяет сохранность постороннего файла. Интерфейс проверяется отдельно в Chromium.

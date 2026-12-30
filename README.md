# Scope

[![Проверки](https://github.com/levkovalenko/Scope/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/levkovalenko/Scope/actions/workflows/ci.yml)

Локальная карта кода и инструмент для ревью. Приближайте каталоги до файлов и методов. Переходите по связи к конкретной строке, проверяйте её в контексте всего файла и оставляйте замечания.

[**Ubuntu и Debian x64**](https://github.com/levkovalenko/Scope/releases/download/v0.8.0/Scope-0.8.0-linux-amd64.deb) · [**Установщик Windows x64**](https://github.com/levkovalenko/Scope/releases/download/v0.8.0/Scope-0.8.0-Setup.exe) · [Все сборки](https://github.com/levkovalenko/Scope/releases) · [Руководство](docs/wiki/Home.md) · [Задачи](https://github.com/levkovalenko/Scope/issues) · [Как внести изменения](CONTRIBUTING.md)

![Связи внутри каталога src самого Scope](docs/assets/routes-after.png)

Выберите один блок, затем щёлкните по второму с Shift. Откроются прямые связи между ними с разбивкой по файлам, типам и направлениям. [Сравнение блоков](docs/assets/compare.png) · [Карта до и после](docs/wiki/Guide.md#сравнение-раскладок) · [Обсуждение в Diff](docs/assets/review.png)

## Запуск в браузере

На Ubuntu 22.04, 24.04 или Debian 12, 13 (amd64) скачайте пакет и выполните

```sh
sudo apt install ./Scope-0.8.0-linux-amd64.deb
scope-map-browser
```

Для запуска при входе в систему используйте `systemctl --user enable --now scope-map`. Открыть работающий сервер можно командой `scope-map --open`. В Windows запустите `.\scope-map.exe --serve --open`.

По умолчанию сервер слушает `127.0.0.1:7317`. Файл `~/.config/scope-map/config.toml` создаётся при первом запуске. Чтобы изменить адрес, порт и список клиентов, отредактируйте `[server]` и выполните `scope-map --check-config && systemctl --user restart scope-map`. [Настройка, сетевой доступ и хранение данных](docs/wiki/Browser.md) · [Пример TOML](config.example.toml) · [Ревью в браузере](docs/assets/browser.png)

## Несколько ревью в одном окне

Нажмите на ветку и выберите, например, `origin/fix` и `origin/main`. Текущая ветка и незакоммиченные правки останутся на месте. Напишите черновик под несколькими строками. Кнопка «＋ Открыть» доступна даже над исходником. Откройте второй MR, затем вернитесь к первой вкладке. После перезапуска выберите сравнение в «Недавних ревью».

[Переключение версий и восстановление черновиков](docs/wiki/Review.md) · [Пример окна с двумя ревью](docs/assets/workspaces.png)

## Открыть по ссылке

Вставьте [ссылку на репозиторий](https://github.com/levkovalenko/Scope), [GitHub PR](https://github.com/levkovalenko/Scope/pull/13) или [GitLab MR](https://gitlab.com/inkscape/extensions/-/merge_requests/765) в стартовое окно. Для запроса на ревью Scope сам определяет базу и открывает изменённые исходники. Вернуться к выбору источника можно по названию проекта.

Для корпоративного GitLab укажите доверенный HTTPS-адрес. В дополнительных настройках можно ввести токен чтения или выбрать ветку, тег и SHA репозитория. [Настройка доступа и границы поддержки](docs/wiki/Remote.md) · [Пример PR без установки](https://github.com/levkovalenko/Scope/releases/download/v0.6.2/Scope-0.6.2-PR13.html).

## Попробовать в Windows за минуту

1. Запустите `Scope-0.8.0-Setup.exe`. Scope установится для текущего пользователя и появится в меню «Пуск». Анализаторы входят в установщик. При отсутствии WebView2 для его загрузки нужен интернет. Для локального сравнения веток нужен Git. По ссылке Scope работает без Git. Сборка без цифровой подписи, возможен запрос SmartScreen.
2. Откройте `sample`. Нажмите `/` и найдите `Tariff.evaluate`. Проверьте, что происходит, когда цена отсутствует.
3. Протяните плюс от строки 10 до строки 12. Напишите комментарий под кодом и нажмите Ctrl + Enter. Ответьте в той же ветке, затем нажмите «Решить».

В Git-проекте с правками Scope открывает «Изменения». Выберите файл, пройдите по участкам Diff и нажмите «Отметить просмотренным» → «Далее». «Окружение» покажет вызывающий код, включая неизменённые файлы. Сравнение настраивается по кнопке с именем ветки.

**Два примера без установки**

Скачайте [учебное ревью](https://github.com/levkovalenko/Scope/raw/refs/heads/master/docs/assets/Scope-0.6.2-Demo.html) и откройте «Циклы · +1» внизу карты. Нажмите на первый шаг и обсудите новый импорт на строке 4. Для проверки межъязыковых связей откройте [карту самого Scope](https://github.com/levkovalenko/Scope/raw/refs/heads/master/docs/assets/Scope-0.6.1-Self.html) и найдите `app.js:kernel`. Оба HTML работают локально. [Видео разбора Django](https://github.com/levkovalenko/Scope/raw/refs/heads/master/docs/assets/Scope-0.4.0-Django.mp4) показывает предыдущую версию карты.

## Возможности

- Деревья Tree-sitter для JS, TS, Python, C++, Rust и Blood. В фоне работают Pyright, TypeScript Compiler API, rust-analyzer и clangd. Для Blood доступны статические ссылки, импорты и экспорты.
- Переходы между языками через WebAssembly, C ABI и Python ctypes. Метка ≈ означает предположение. Спорные совпадения имени экспорта пропускаются.
- [Циклы в изменениях](docs/wiki/Review.md). Видно, какая зависимость замкнула путь, с переходом к конкретному месту в коде. Связи внутри старого цикла показаны отдельно.
- Компоненты по межфайловым зависимостям. Отдельные оценки PageRank, области влияния, сложности и частоты правок.
- [Ревью](docs/wiki/Review.md) рабочей копии, ветки или снимка GitLab MR и GitHub PR по ссылке. Отправки замечаний на сервер нет.
- Браузер с локальным сервером, окно Windows на Wry, CLI и индексатор на Rust. PageRank и обход графа написаны на Blood и встроены в WebAssembly.

![Карта компонент Django с деталями подсистемы миграций](docs/assets/components.png)

## Запуск из исходников

```sh
cargo build --locked --release
target/release/scope-map --serve --open ./project
```

Для Linux нужны Rust 1.89, компилятор C, pkg-config, заголовки OpenSSL и Node.js 22 или 24 для типизации. Для семантики Rust и C++ установите rust-analyzer и clangd. Оба входят в готовые сборки Linux и Windows. [Инструкции для Windows, CLI и тесты](docs/wiki/Build.md).

**Перед передачей результатов** проверьте содержимое. HTML включает полные исходники, а JSON может включать удалённые строки или фрагменты кода.

[Архитектура и ограничения](docs/wiki/Architecture.md) · [Замеры на пяти проектах](REQUIREMENTS.md) · [Сторонние компоненты и лицензии](notices/Sources.md)

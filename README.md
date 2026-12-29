# Scope

[![Проверки](https://github.com/levkovalenko/Scope/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/levkovalenko/Scope/actions/workflows/ci.yml)

Локальная карта кода и инструмент для ревью. Приближайте каталоги до файлов и методов. Переходите по связи к конкретной строке, проверяйте её в контексте всего файла и оставляйте замечания.

[**Скачать для Windows x64**](https://github.com/levkovalenko/Scope/releases) · [Руководство](docs/wiki/Home.md) · [Задачи](https://github.com/levkovalenko/Scope/issues) · [Как внести изменения](CONTRIBUTING.md)

![Обсуждение диапазона строк с ответом прямо в Diff](docs/assets/review.png)

## Попробовать за минуту

1. Распакуйте архив целиком и запустите `scope-map.exe`. Нужен Microsoft Edge WebView2 Runtime. Для сравнения веток нужен Git. Предварительная сборка без цифровой подписи.
2. Откройте `sample`. Нажмите `/` и найдите `Tariff.evaluate`. Проверьте, что происходит, когда цена отсутствует.
3. Протяните плюс от строки 10 до строки 12. Напишите комментарий под кодом и нажмите Ctrl + Enter. Ответьте в той же ветке, затем нажмите «Решить».

В Git-проекте с правками Scope открывает «Изменения». Выберите файл, пройдите по участкам Diff и нажмите «Отметить просмотренным» → «Далее». «Окружение» покажет вызывающий код, включая неизменённые файлы. Сравнение настраивается по кнопке с именем ветки.

**Два примера без установки**

Скачайте [учебное ревью](https://github.com/levkovalenko/Scope/raw/refs/heads/master/docs/assets/Scope-0.6.0-Demo.html) и откройте «Циклы · +1» внизу карты. Нажмите на первый шаг и обсудите новый импорт на строке 4. Для проверки межъязыковых связей откройте [карту самого Scope](https://github.com/levkovalenko/Scope/raw/refs/heads/master/docs/assets/Scope-0.6.0-Self.html) и найдите `app.js:kernel`. Оба HTML работают локально. [Видео разбора Django](https://github.com/levkovalenko/Scope/raw/refs/heads/master/docs/assets/Scope-0.4.0-Django.mp4) показывает предыдущую версию карты.

## Возможности

- Деревья Tree-sitter для JS, TS, Python, C++, Rust и Blood. В фоне работают Pyright, TypeScript Compiler API, rust-analyzer и clangd. Для Blood доступны статические ссылки, импорты и экспорты.
- Переходы между языками через WebAssembly, C ABI и Python ctypes. Метка ≈ означает предположение. Спорные совпадения имени экспорта пропускаются.
- [Циклы в изменениях](docs/wiki/Review.md). Видно, какая зависимость замкнула путь, с переходом к конкретному месту в коде. Связи внутри старого цикла показаны отдельно.
- Компоненты по межфайловым зависимостям. Отдельные оценки PageRank, области влияния, сложности и частоты правок.
- [Ревью](docs/wiki/Review.md) рабочей копии, ветки или локально полученного снимка GitLab MR и GitHub PR. Отправки замечаний на сервер нет.
- Окно Windows на Wry, CLI и индексатор на Rust. PageRank и обход графа написаны на Blood и встроены в WebAssembly.

![Карта компонент Django с деталями подсистемы миграций](docs/assets/components.png)

## Запуск из исходников

```sh
cargo build --locked --release
target/release/scope-map ./project --json graph.json
```

Для Linux нужны Rust 1.89, компилятор C и Node.js 22 или 24 для типизации. Для семантики Rust и C++ установите rust-analyzer и clangd. Оба входят в готовую сборку Windows. [Инструкции для Windows, CLI и тесты](docs/wiki/Build.md).

**Перед передачей результатов** проверьте содержимое. HTML включает полные исходники, а JSON может включать удалённые строки или фрагменты кода.

[Архитектура и ограничения](docs/wiki/Architecture.md) · [Замеры на пяти проектах](REQUIREMENTS.md) · [Сторонние компоненты и лицензии](notices/Sources.md)

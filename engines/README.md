# Локальные анализаторы Scope

В поставке для Windows лежат Node.js 22.22.0 x64, Pyright 1.1.407 с заглушками стандартной библиотеки Python из Typeshed и TypeScript 5.9.3 с декларациями стандартных библиотек. Для анализа запускать Python, npm или компилятор из проверяемого проекта не требуется. Права на внешние компоненты определяются лицензиями в этой папке и в `ts/`.

`analyze.cjs` принимает единственный снимок через stdin. Rust передаёт исходные тексты, смещения концов вызовов и имён объявлений, а также доступные tsconfig и jsconfig. Привязка по концу вызова различает `create().read()` и `create()` на той же строке. Преобразование UTF-8 в UTF-16 выполняется до запроса к языковому движку. Выход содержит ссылки на узлы Scope. Идентификаторы существуют только в пределах исходного снимка. Служебные сообщения о числе просмотренных файлов идут через stderr.

`python.ts` использует внутренний API Pyright, его виртуальную файловую систему и NoAccessHost. В индекс включаются корень снимка и поддиректория src. Программа не запускает интерпретатор Python из проекта. Внешнее окружение, site-packages, индивидуальные настройки pyrightconfig.json и пути окружений не учитываются. Для переопределённых, декорированных и динамически созданных объектов адресат может оказаться неполным. Составные аннотации раскрываются с ограничением глубины. Объявление вызываемого объекта и его фактическая реализация при выполнении могут различаться.

Для TypeScript создаётся общая программа с allowJs, checkJs, strict и модульным разрешением Bundler. Реализованы относительные импорты, некоторые переэкспорты, baseUrl, paths и локальное относительное extends для конфигураций tsconfig.json и jsconfig.json. Внешние зависимости, плагины, project references и точное воспроизведение всех флагов отдельных сборок не входят в этот режим. Файлы с @flow и синтаксическими ошибками TypeScript сохраняют быстрый граф. В контексте вызова выбирается сигнатура перегрузки. При единственной известной реализации переход ведёт к телу. Для контрактов интерфейса доступно объявление метода. Для объединений типов с несколькими альтернативами консервативный анализ может пропустить вызов.

## Пересборка зависимостей

Дистрибутив содержит готовый `python.cjs` и `ts/`. Пересборка обычно не нужна. Чтобы повторить сборку из корня проекта в Linux, используйте отдельную временную папку. Нужны сеть, Python 3, Node.js и npm.

```sh
D=$(mktemp -d)
curl -fsSL https://codeload.github.com/microsoft/pyright/tar.gz/refs/tags/1.1.407 -o "$D/pyright.tgz"
echo "989741eb8d6381d2e373d4f1d0b1ac08c1f69fe79e5a9dd50bd62cea3e6c9bc4  $D/pyright.tgz" | sha256sum -c -
tar xzf "$D/pyright.tgz" -C "$D"
(cd "$D/pyright-1.1.407/packages/pyright-internal" && npm ci --omit=dev --ignore-scripts)
npm install --prefix "$D/build" --ignore-scripts esbuild@0.25.12 typescript@5.9.3
bash engines/build-python.sh "$D"
cp "$D/build/node_modules/typescript/lib/typescript.js" "$D/build/node_modules/typescript/lib/"lib*.d.ts engines/ts/
cp "$D/build/node_modules/typescript/"{LICENSE.txt,ThirdPartyNoticeText.txt} engines/ts/
```

Для Windows скопируйте папку `engines` рядом с exe. Добавьте `node.exe` из [Node.js 22.22.0 для Windows x64](https://nodejs.org/dist/v22.22.0/win-x64/node.exe) и соответствующий файл [LICENSE](https://raw.githubusercontent.com/nodejs/node/v22.22.0/LICENSE). В этой поставке SHA-256 исполняемого файла Node.js равен `bae898add4643fcf890a83ad8ae56e20dce7e781cab161a53991ceba70c99ffb`. Для Linux CLI используется Node.js из PATH и папка engines из каталога сборки исходников. Используйте доверенные инструменты и храните приложение отдельно от проверяемого проекта.

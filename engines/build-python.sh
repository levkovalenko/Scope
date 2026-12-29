#!/usr/bin/env bash
# Pass a scratch directory with pyright-1.1.407/ and build/node_modules/esbuild/.
set -euo pipefail
out="$(cd "$(dirname "$0")" && pwd)"
temp="$(cd "$1" && pwd)"
cd "$temp/pyright-1.1.407/packages/pyright-internal"
cp "$out/python.ts" scope.ts
cp ../../LICENSE.txt "$out/Pyright.LICENSE.txt"
cp typeshed-fallback/LICENSE "$out/Typeshed.LICENSE.txt"
python3 - <<'PY'
from pathlib import Path
import json
s=Path('typeshed-fallback/stdlib')
Path('stdlib.json').write_text(json.dumps({f.relative_to(s).as_posix():f.read_text() for f in sorted(s.rglob('*')) if f.is_file() and (f.suffix=='.pyi' or f.name=='VERSIONS')}))
PY
"$temp/build/node_modules/.bin/esbuild" scope.ts --platform=node --format=cjs --target=node22 --bundle --minify --legal-comments=inline --metafile=scope-meta.json --outfile="$out/python.cjs"
python3 - "$out" <<'PY'
from pathlib import Path
import json,sys
roots=set()
for k in json.load(open('scope-meta.json'))['inputs']:
    if k.startswith('node_modules/'):
        p=Path(k).parent
        while p!=Path('.') and (not (p/'package.json').exists() or not json.loads((p/'package.json').read_text()).get('name')):p=p.parent
        if p!=Path('.'):roots.add(p)
with (Path(sys.argv[1])/'Pyright.dependencies.txt').open('w') as f:
    for root in sorted(roots):
        d=json.loads((root/'package.json').read_text())
        print('\n###',d.get('name',str(root)),d.get('version',''),d.get('license',''),file=f)
        for k in sorted(root.iterdir()):
            if k.is_file() and k.name.lower().startswith(('license','notice','licence')):print(k.read_text(),file=f)
PY

"""Synthetic parsing + linking workload. No network, Git or browser timings."""
import sys
import json
import subprocess
from tempfile import TemporaryDirectory
from pathlib import Path
from time import perf_counter
import statistics

exe=Path(sys.argv[1]).resolve()
for count in map(int,sys.argv[2:] or [1000,10000]):
    with TemporaryDirectory() as repo:
        root=Path(repo)
        for k in range(count):
            p=root/f'module_{k//50}'/f'file_{k}.py'
            p.parent.mkdir(exist_ok=True)
            j=(k+1)%count
            p.write_text(f'from module_{j//50}.file_{j} import calculate_{j}\n\n'
                         f'def calculate_{k}(value):\n'
                         '    if value > 0:\n'
                         f'        return calculate_{j}(value-1)\n'
                         '    return 0\n\n'
                         f'def twice_{k}(value):\n'
                         f'    return calculate_{k}(value)*2\n',encoding='utf8')
        results=[]
        for _ in range(3):
            start=perf_counter()
            r=subprocess.run([exe,root,"--fast"],capture_output=True,check=True)
            total=perf_counter()-start
            g=json.loads(r.stdout)
            assert len(g['files'])==count and len(g['edges'])==count*3
            results.append((g['meta']['elapsed'],round(total*1000)))
        print(count,results,'median analysis ms',statistics.median(d[0] for d in results),flush=True)

"""A new cycle is distinct from an extra shortcut inside a pre-existing SCC."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile

exe = Path(sys.argv[1]).resolve()

with tempfile.TemporaryDirectory() as tmp:
    repo = Path(tmp)

    def git(*args):
        subprocess.run(["git", "-c", "user.name=Tests", "-c", "user.email=t@example.org",
                        *args], cwd=repo, check=True, stdout=subprocess.DEVNULL)

    def report(*flags):
        return json.loads(subprocess.check_output(
            [exe, repo, "--fast", "--base", "main", *flags]))["cycles"]

    def put(name, text):
        (repo / name).write_text(text, encoding="utf-8")

    git("init","-b","main")
    for name, imports in {"a":"b","b":"c","c":"a","x":"y","y":""}.items():
        put(name+".py", "".join("import "+s+"\n" for s in imports)+"v=1\n")
    put("count.rs", '#[no_mangle]\npub extern "C" fn count(x:i32)->i32{x}\n')
    put("calc.cpp", 'extern "C" int calculate(int n){return n;}\n')
    git("add",".")
    git("commit","-m","original")
    git("checkout","-b","feature")
    put("a.py", "import b\nimport c\n")
    put("y.py", "v=1\nimport x\nimport x\n")
    put("count.rs", 'unsafe extern "C" { fn calculate(x:i32)->i32; }\n'
        '#[no_mangle]\npub extern "C" fn count(x:i32)->i32{unsafe{calculate(x)}}\n')
    put("calc.cpp", 'extern "C" int count(int n);\nextern "C" int calculate(int n){return count(n);}\n')
    current = report()
    c = current["strict"]
    assert (c["before"],c["components"],c["new_pairs"],c["internal_pairs"])==(1,2,1,1), c
    assert [(p["internal"],p["steps"][0]["from"]) for p in c["paths"]]==[(False,"y.py"),(True,"a.py")]
    assert [(s["from"],s["to"],s["line"]) for s in c["paths"][0]["steps"]]==[
        ("y.py","x.py",2),("x.py","y.py",1)]
    assert current["inclusive"]["new_pairs"]==3, current
    assert current==report() and not report("--committed")["strict"]["paths"]
    git("add",".")
    git("commit","-m","cycles")
    put("x.py","v=1\n")
    put("c.py","v=1\n")
    assert report("--committed")==current
    after = report()["strict"]
    assert not after["paths"] and after["components"]==0 and after["before"]==1, after
    print("OK · old SCC, shortcut, new cycle, repeated import, strict filter, deletion and Git snapshots")

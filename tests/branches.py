"""Compare divergent refs without changing HEAD, the index or untracked work."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

exe = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    repo = Path(tmp) / "ветки и правки"
    repo.mkdir()
    def git(*args):
        return subprocess.check_output(["git", "-c", "user.name=Scope test", "-c",
            "user.email=test@example.invalid", *args], cwd=repo, text=True).strip()
    def put(name, text):
        (repo/name).write_text(text, encoding="utf-8")
    def commit():
        git("add", ".")
        git("commit", "-qm", "test")
        return git("rev-parse", "HEAD")
    def scan(head, base="main"):
        return json.loads(subprocess.check_output([exe, repo, "--fast", "--base", base,
                                                   "--head", head], stderr=subprocess.PIPE))
    def state():
        return (git("symbolic-ref","HEAD"), git("rev-parse","HEAD"),
                (repo/".git/index").read_bytes(),
                {p.name:p.read_bytes() for p in repo.iterdir() if p.is_file()})
    git("init","-q","-b","main")
    put("math.py","answer=0\n")
    put("remove.py","delete=True\n")
    common = commit()
    git("branch","team/fix")
    put("target.py","base=True\n")
    target = commit()
    git("switch","-q","team/fix")
    put("math.py","answer=42\n")
    put("add.py","value=True\n")
    (repo/"remove.py").unlink()
    head = commit()
    git("update-ref","refs/remotes/origin/fix",head)
    git("switch","-qc","local", "main")
    put("math.py","answer=1\n")
    git("add","math.py")
    put("math.py","answer=2\n")
    put("work.py","local=True\n")
    before = state()
    g = scan("team/fix")
    m = g["meta"]
    assert m["head"] == head and m["target"] == target and m["base"] == common
    assert m["committed"] and m["branch"] == "team/fix"
    actual = {f["path"]:f["diff"]["status"] for f in g["files"] if f["diff"]["status"]}
    expected = {p:s for s,p in (x.split("\t") for x in git(
        "diff","--no-renames","--name-status","main...team/fix").splitlines())}
    assert actual == expected and "work.py" not in actual
    assert scan("origin/fix")["meta"]["head"] == head
    assert scan(head)["meta"]["base"] == common
    assert scan("team/fix", common)["meta"]["key"] != m["key"]
    assert scan("team/fix")["meta"]["key"] == m["key"]
    for ref in ["missing","--help"]:
        assert subprocess.run([exe,repo,"--head",ref],capture_output=True).returncode
    assert state() == before
    print("OK · divergent committed refs match git diff · dirty files, index and HEAD unchanged")

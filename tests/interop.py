"""Self-hosting regression: use the CLI against the repository and small negative cases."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

exe = Path(sys.argv[1]).resolve()
root = Path(__file__).resolve().parents[1]


def graph(folder, *flags):
    return json.loads(subprocess.check_output([exe, folder, *flags]))


def links(g):
    files = g["files"]
    nodes = g["nodes"]
    def file(i):
        while i >= len(files):
            i = nodes[i]["parent"]
        return files[i]["path"]
    return {(file(e["a"]), file(e["b"]), e["proof"], nodes[e["b"]]["name"]) for e in g["edges"]}


def verify_self(g):
    relationships = links(g)
    for symbol in ("pagerank", "bfs"):
        assert ("web/app.js", "core/graph.blood", "wasm-export", symbol) in relationships
        assert ("core/package.blood", "core/graph.blood", "ffi", symbol) in relationships
    assert ("src/main.rs", "web/app.js", "include", "app.js") in relationships
    assert any(("src/window.rs","src/semantic.rs",proof,"check") in relationships for proof in ("rust-path","rust-analyzer"))
    assert ("src/semantic.rs", "engines/analyze.cjs", "command-arg", "analyze.cjs") in relationships
    assert not any(f["path"].endswith("/lib.es5.d.ts") for f in g["files"])
    assert g["meta"]["standard_libraries"] > 0
    assert all(g["architecture"]["membership"][i] is not None
               for i, f in enumerate(g["files"]) if f["path"].endswith(".blood"))


quick = graph(root, "--fast")
verify_self(quick)
assert quick["semantic"] is None
typed = graph(root)
verify_self(typed)
assert typed["semantic"] and typed["semantic"]["errors"] == 0
assert any(a=="web/map.js" and b=="web/app.js" and p=="ts" for a,b,p,_ in links(typed))
print("Self-scan", len(typed["files"]), "files,", len(typed["edges"]), "edges", typed["semantic"]["engines"])

with tempfile.TemporaryDirectory() as tmp:
    repo = Path(tmp)
    def put(name, text):
        (repo / name).write_text(text, encoding="utf-8")
    put('billing.blood','namespace rates\npub struct Rate { value: u32 }\n@export("quote")\npub fn price(x: Rate) -> u32 { 4 }\n')
    put('client.blood','namespace rates\npub fn consume(x: Rate) -> u32 { price(x) }\n')
    put('plan.hpp','struct Plan { int cents; };\n')
    put('bill.cpp','#include "plan.hpp"\nint total(Plan p) { return p.cents; }\n')
    put('cost.rs','pub struct Cost { pub value: u32 }\n')
    put('main.rs','mod cost;\nuse cost::Cost;\nfn total(c: Cost)->u32 {c.value}\n')
    native = links(graph(repo, '--semantic'))
    for src, dst, name in [('main.rs','cost.rs','Cost'),('bill.cpp','plan.hpp','Plan'),
                           ('client.blood','billing.blood','Rate')]:
        assert (src,dst,'native-type',name) in native, native
    put('app.js', '''async function check(raw, unrelated) {
  const x = (await WebAssembly.instantiate(raw, {})).instance.exports;
  unrelated.quote();
  return x.quote();
}''')
    g = graph(repo,'--fast')
    assert [e["line"] for e in g["edges"] if e["proof"]=="wasm-export"] == [4]
    assert ("app.js","billing.blood","wasm-export","price") in links(g)
    put('other.blood','namespace other\n@export("quote")\npub fn different() -> u32 { 1 }\n')
    assert not any(k=="wasm-export" for _,_,k,_ in links(graph(repo,'--fast')))
print("OK · native declarations, type references, export aliases, duplicate and unrelated receivers")

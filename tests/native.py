"""Run real local servers on the exact Git snapshot, then exercise degraded mode."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

exe = Path(sys.argv[1]).resolve()

FIX = {
    'Cargo.toml': """[package]
name="tiny"
version="0.1.0"
edition="2021"
""",
    'compile_commands.json': """[{"file":"cpp/main.cpp","directory":".","arguments":["/untrusted/compiler","-Iinc","-DALLOW_TEST","-std=c++20","-Xclang","-load","bad.so","cpp/main.cpp"]}]
""",
    'cpp/main.cpp': """#include <item.hpp>
#ifdef ALLOW_TEST
int test(Item& a) { return a.run(1); }
double pick(Item& a) { return a.run(1.0); }
bool other(Backup& b){return b.run(2);}
int generic(Holder<int>& h){return h.value();}
int dynamic(Interface& q){return q.action();}
#endif
""",
    'inc/item.hpp': """#pragma once
struct Item { int run(int k) {return k;} double run(double k){return k;} };
struct Backup { bool run(int k) {return k!=0;} };
struct Interface { virtual int action() = 0; };
template <class T> struct Holder { T value() { return T(); } };
""",
    'src/lib.rs': """mod worker;
use worker::{Worker as Client, Log, Read};
pub fn call(x: &Client) -> i32 { let _s="🌎"; x.read(2) }
pub fn generic<T:Read>(x:&T) -> i32 { x.value() }
pub fn dynamic(x:&dyn Read) -> i32 { x.value() }
pub fn log(x: &Log) { x.read(); }
pub fn unbound(x: &Missing) { x.read(); }
""",
    'src/worker.rs': """pub struct Worker;
pub struct Log;
impl Worker { pub fn read(&self, n:i32)->i32 { n } }
impl Log { pub fn read(&self) {} }
pub trait Read { fn value(&self)->i32; }
impl Read for Worker { fn value(&self)->i32 { 4 } }
""",
}
BOUNDARY = {
    'consumer.cpp': """extern "C" int count(int n);
extern "C" int ext_cpp(int n) {return n;}
int calculate(int n){return count(n);}
""",
    'main.rs': """#[unsafe(no_mangle)]
pub extern "C" fn count(x:i32) -> i32 {x+1}
unsafe extern "C" {
    #[link_name = "ext_cpp"]
    fn value(x:i32) -> i32;
}
fn main() { unsafe { value(1); } }
""",
    'wrapper.py': """import ctypes
lib = ctypes.CDLL('library')
def wrap(n):
    return lib.count(n)
""",
}

def scan(folder, *flags, **extra):
    return json.loads(subprocess.check_output([exe, folder, *flags], timeout=160,
                                             env={**os.environ, **extra}))


def populate(folder, files):
    for name, body in files.items():
        dest = folder / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(body, encoding="utf-8")


def calls(g):
    return {(e["proof"], g["nodes"][e["a"]]["name"]): e["types"]
            for e in g["edges"] if e.get("types")}


with tempfile.TemporaryDirectory(prefix="native tests ") as tmp:
    root = Path(tmp)
    repo = root/"пример"
    populate(repo, FIX)
    sentinel = root/"ran"
    compiler = root/"compiler"
    compiler.write_text('#!/bin/sh\ntouch "' + str(sentinel) + '"\n')
    compiler.chmod(0o755)
    db = json.loads(FIX["compile_commands.json"])
    db[0]["arguments"][0] = str(compiler)
    populate(repo, {
        "build.rs": 'fn main(){std::fs::write(r"' + str(sentinel) + '", "ran").unwrap();}',
        "compile_commands.json": json.dumps(db),
        "cpp/partial.cpp": "int twice(int x){return 2*x;}\nint plus(int x){return twice(x)+1;}\n",
    })
    def git(*args):
        subprocess.run(["git", "-c", "user.name=Tests", "-c", "user.email=t@example.org",
                        *args], cwd=repo, check=True, stdout=subprocess.DEVNULL)
    git("init", "-b", "main")
    git("add", ".")
    git("commit", "-m", "snapshot")
    populate(repo, {"src/worker.rs":"", "inc/item.hpp":"", "compile_commands.json":"[]"})
    g = scan(repo, "--committed")
    assert not sentinel.exists()
    engines = {s["name"]: s for s in g["semantic"]["engines"]}
    assert len(engines)==2 and all(s["status"]=="ok" for s in engines.values()), engines
    assert engines["clangd"]["configured"]==1 and engines["clangd"]["ignored"]>=3, engines
    assert any(e["proof"]=="clang-include" for e in g["edges"])
    typed = calls(g)
    rust = lambda name: typed["rust-analyzer",name]
    cpp = lambda name: typed["clangd",name]
    assert "Worker" in rust("call")["receiver"] and "i32" in rust("call")["signature"]
    assert "Log" in rust("log")["receiver"] and not rust("log")["contract"]
    assert rust("generic")["contract"] and rust("dynamic")["contract"]
    assert ("rust-analyzer","unbound") not in typed
    assert any(g["files"][i]["path"]=="src/lib.rs" and line==7
               for i,line in g["semantic"]["unknown_native"])
    assert "int" in cpp("test")["signature"] and "double" in cpp("pick")["signature"]
    assert "Backup" in cpp("other")["receiver"] and "Holder" in cpp("generic")["receiver"]
    assert cpp("dynamic")["contract"] and "twice" in cpp("plus")["signature"]
    absent = str(root/"missing")
    fallback = scan(repo, "--committed", SCOPE_RUST_ANALYZER=absent, SCOPE_CLANGD=absent)
    assert all(s["status"]=="missing" for s in fallback["semantic"]["engines"])
    assert fallback["edges"] == scan(repo, "--committed", "--fast")["edges"]
    print("OK · Git snapshot, Rust traits, aliases, overloads, template, virtual, partial DB, missing engines")

    other = root/"boundary"
    populate(other, BOUNDARY)
    g = scan(other, "--semantic")
    def ffi(graph):
        return {(graph["nodes"][e["a"]]["name"],graph["nodes"][e["b"]]["name"])
                for e in graph["edges"] if e["proof"]=="ffi-call"}
    assert ffi(g)=={("calculate","count"),("main","ext_cpp"),("wrap","count")}, g["edges"]
    assert next(s for s in g["semantic"]["engines"] if s["name"]=="clangd")["configured"]==0
    populate(other, {"other.rs": '#[no_mangle]\npub extern "C" fn count(x:i32)->i32{x}'})
    assert ffi(scan(other,"--fast"))=={("main","ext_cpp")}
    print("OK · ctypes, C ABI in both directions, duplicate symbol, no DB")

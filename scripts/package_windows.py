"""Build the portable Windows archive and test the unpacked CLI on Windows."""
import argparse
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import urllib.request
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
VERSION = tomllib.loads((ROOT / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
NODE = "22.22.0"
URL = f"https://registry.npmjs.org/node-win-x64/-/node-win-x64-{NODE}.tgz"
TARBALL_HASH = "7b2bd1d7bbbd4c28e8db60e2a772b015fef757db25f9579b48d29fc8d1be6211"
NODE_HASH = "bae898add4643fcf890a83ad8ae56e20dce7e781cab161a53991ceba70c99ffb"
DLL_HASH = "8427b1fc58ec707813e5c0a51eb5d69397bb333250a7b891be4d3b123f1e0f1c"


def checked(data, expected):
    if sha256(data).hexdigest() != expected:
        raise ValueError(f"SHA256 mismatch, expected {expected}")
    return data


def node_binary(local):
    if local:
        archive = local.read_bytes()
    else:
        with urllib.request.urlopen(URL, timeout=90) as response:
            archive = response.read(64 * 1024 * 1024)
    with tarfile.open(fileobj=io.BytesIO(checked(archive, TARBALL_HASH)), mode="r:gz") as tgz:
        return checked(tgz.extractfile("package/bin/node.exe").read(), NODE_HASH)


def pack_folder(z, base, folder):
    for root, dirs, names in os.walk(base):
        dirs[:] = sorted(set(dirs) - {".git", "__pycache__", "target", "node_modules"})
        for name in sorted(names):
            p = Path(root) / name
            if p.is_symlink() or p.suffix in {".exe", ".pyc"}:
                raise ValueError(f"Unexpected file {p}")
            z.write(p, f"Scope/{folder}/{p.relative_to(base).as_posix()}")


def check(zip_path, folder):
    with ZipFile(zip_path) as z:
        names = z.namelist()
        if z.testzip() or len(set(names)) != len(names):
            raise ValueError("Invalid archive")
        for exe in ("scope-map.exe", "WebView2Loader.dll", "engines/node.exe"):
            data = z.read("Scope/" + exe)
            pos = struct.unpack_from("<I", data, 60)[0]
            if data[:2] != b"MZ" or data[pos:pos + 6] != b"PE\x00\x00\x64\x86":
                raise ValueError(f"Expected x64 PE binary for {exe}")
        if sys.platform != "win32":
            print("Cross-build, skipping Windows runtime check")
            return
        z.extractall(folder)
    install = folder / "Scope"
    graph = folder / "smoke.json"
    subprocess.run([install / "scope-map.exe", "sample", "--semantic", "--json", graph],
                   cwd=install, check=True, timeout=100)
    result = json.loads(graph.read_bytes())
    proofs = {e["proof"] for e in result["edges"] if e.get("types")}
    if not {"pyright", "ts"} <= proofs or result["semantic"]["errors"]:
        raise RuntimeError(f"Missing typed targets or engine failure: {result['semantic']}")
    print("Windows CLI verified on bundled sample", result["semantic"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", type=Path, default=ROOT / "target/release")
    parser.add_argument("--node-tgz", type=Path)
    parser.add_argument("--out", type=Path, default=ROOT / "out")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    target = args.out / f"Scope-{VERSION}-win-x64.zip"
    dll, = args.build.glob("build/webview2-com-sys-*/out/x64/WebView2Loader.dll")
    node = node_binary(args.node_tgz)
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        sample = tmp / "sample"
        subprocess.run([sys.executable, ROOT / "tests/fixture.py", sample], check=True)
        with ZipFile(target, "w", ZIP_DEFLATED, compresslevel=8) as z:
            z.write(args.build / "scope-map.exe", "Scope/scope-map.exe")
            z.writestr("Scope/WebView2Loader.dll", checked(dll.read_bytes(), DLL_HASH))
            z.writestr("Scope/engines/node.exe", node)
            for name in ("README.md", "REQUIREMENTS.md", "docs/assets/components.png",
                         "docs/assets/types.png", "docs/assets/Django-LICENSE.txt"):
                z.write(ROOT / name, "Scope/" + name)
            for directory in ("notices", "engines", "docs/wiki"):
                pack_folder(z, ROOT / directory, directory)
            pack_folder(z, sample, "sample")
            z.writestr("Scope/START-HERE.txt", (
                f"Scope {VERSION} · Windows x64\r\n\r\n"
                "Распакуйте архив целиком. Запустите scope-map.exe. Нужен WebView2 Runtime.\r\n"
                "Выберите папку sample и найдите Tariff.evaluate. Проверка типов запускается автоматически.\r\n"
                "Для обсуждения протяните + у номеров строк. Учебный проект поставляется без Git. Для сравнения веток нужен Git в PATH.\r\n"
                "Подробные инструкции приведены в docs/wiki/Home.md. Сборка не подписана.\r\n"
            ).encode("utf-8-sig"))
        check(target, tmp / "install with spaces")
    print(target.name, sha256(target.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()

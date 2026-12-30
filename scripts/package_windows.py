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


NATIVE = {
    "ra.zip": (
        "https://github.com/rust-lang/rust-analyzer/releases/download/2025-08-04/rust-analyzer-x86_64-pc-windows-msvc.zip",
        "beed0e69da3ab69e6af581fc6f37fc3ec5833fbf072301710ab58720deae16c6",
    ),
    "clangd.zip": (
        "https://github.com/clangd/clangd/releases/download/19.1.2/clangd-windows-19.1.2.zip",
        "5b6ceb0f85d63fa0c2c9aab31c29bebd41dc11da1f160ef21bc2fea93270a20d",
    ),
}


def pack_native(z, cache):
    dest = "Scope/engines/native/"
    for name, (url, digest) in NATIVE.items():
        if cache:
            data = (cache / name).read_bytes()
        else:
            request = urllib.request.Request(url, headers={"User-Agent": "Scope-packager"})
            with urllib.request.urlopen(request, timeout=180) as response:
                data = response.read(128 * 1024 * 1024)
        with ZipFile(io.BytesIO(checked(data, digest))) as source:
            if name == "ra.zip":
                z.writestr(dest + "bin/rust-analyzer.exe", source.read("rust-analyzer.exe"))
            else:
                for entry in source.namelist():
                    path = entry.removeprefix("clangd_19.1.2/")
                    if path in ("bin/clangd.exe", "LICENSE.TXT") or (
                        path.startswith("lib/clang/19/") and not path.endswith("/")
                    ):
                        z.writestr(dest + path, source.read(entry))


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
        for exe in ("scope-map.exe", "WebView2Loader.dll", "engines/node.exe",
                    "engines/native/bin/rust-analyzer.exe", "engines/native/bin/clangd.exe"):
            data = z.read("Scope/" + exe)
            pos = struct.unpack_from("<I", data, 60)[0]
            if data[:2] != b"MZ" or data[pos:pos + 6] != b"PE\x00\x00\x64\x86":
                raise ValueError(f"Expected x64 PE binary for {exe}")
        if sys.platform != "win32":
            print("Cross-build, skipping Windows runtime check")
            return
        z.extractall(folder)
    smoke_test(folder / "Scope", folder / "smoke.json")


def smoke_test(install, graph):
    env = {**os.environ, "SCOPE_ENGINE_DEBUG": "1"}
    for key in ("SCOPE_RUST_ANALYZER", "SCOPE_CLANGD"):
        env.pop(key, None)
    try:
        proc = subprocess.run([install / "scope-map.exe", "sample", "--semantic", "--json", graph],
                              cwd=install, env=env, capture_output=True, timeout=100)
    except subprocess.TimeoutExpired as exc:
        print((exc.stderr or b"").decode("utf-8", errors="replace"), flush=True)
        raise
    print(proc.stderr.decode("utf-8", errors="replace"), flush=True)
    proc.check_returncode()
    result = json.loads(graph.read_bytes())
    proofs = {e["proof"] for e in result["edges"] if e.get("types")}
    if (not {"pyright", "ts", "rust-analyzer", "clangd"} <= proofs
            or result["semantic"]["errors"]
            or any(s["status"] != "ok" for s in result["semantic"]["engines"])):
        raise RuntimeError(f"Missing typed targets or engine failure: {result['semantic']}")
    print("Windows CLI verified on bundled sample", result["semantic"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", type=Path, default=ROOT / "target/release")
    parser.add_argument("--node-tgz", type=Path)
    parser.add_argument("--native-cache", type=Path, help="Local ra.zip and clangd.zip")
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
            pack_native(z, args.native_cache)
            for name in ("README.md", "REQUIREMENTS.md", "docs/assets/components.png",
                         "docs/assets/types.png", "docs/assets/Django-LICENSE.txt",
                         "docs/assets/review.png", "docs/assets/routes-before.png",
                         "docs/assets/routes-after.png", "docs/assets/quality.png",
                         "docs/assets/compare.png", "docs/assets/remote.png",
                         "docs/assets/workspaces.png", "docs/assets/browser.png", "config.example.toml"):
                z.write(ROOT / name, "Scope/" + name)
            for directory in ("notices", "engines", "docs/wiki"):
                pack_folder(z, ROOT / directory, directory)
            pack_folder(z, sample, "sample")
            z.writestr("Scope/START-HERE.txt", (
                f"Scope {VERSION} · Windows x64\r\n\r\n"
                "В меню «Пуск» выберите Scope. Для ZIP распакуйте весь архив и запустите scope-map.exe. Нужен WebView2 Runtime.\r\n"
                "Вставьте HTTPS-ссылку на GitHub или GitLab, PR или MR. Для корпоративного GitLab укажите доверенный сервер.\r\n"
                "Чтобы запустить в браузере, выполните scope-map.exe --serve --open. Настройки в %APPDATA%\\ScopeMap\\config.toml.\r\n"
                "Для локального примера выберите папку sample и найдите Tariff.evaluate. Проверка типов запускается автоматически.\r\n"
                "Для обсуждения протяните + у номеров строк. Учебный проект поставляется без Git. Для сравнения веток нужен Git в PATH.\r\n"
                "Подробные инструкции приведены в docs/wiki/Home.md. Сборка не подписана.\r\n"
            ).encode("utf-8-sig"))
        check(target, tmp / "install with spaces")
    print(target.name, sha256(target.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()

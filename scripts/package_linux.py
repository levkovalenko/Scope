"""Assemble the amd64 .deb without root. Run tests/linux_package.py on the installed tree."""

import argparse
import gzip
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import urllib.request
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "packaging/linux"
VERSION = tomllib.loads((ROOT / "Cargo.toml").read_text())["package"]["version"]
DEPS = {
    "node.tgz": (
        "https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-22.24.0.tgz",
        "07ebc87361493759de7fe96cffa882d47ac62570085e912c6e6bda3ac66a7411",
    ),
    "ra.gz": (
        "https://github.com/rust-lang/rust-analyzer/releases/download/2025-08-04/rust-analyzer-x86_64-unknown-linux-gnu.gz",
        "5666a05d0ad4928ed63734b4a918ad22011fec442df7b4fa5216dcbe0f4a3600",
    ),
    "clangd.zip": (
        "https://github.com/clangd/clangd/releases/download/19.1.2/clangd-linux-19.1.2.zip",
        "7c09614eff857d590e4502ef516f035ff94cfb8b795de14ece5afbc53a206caf",
    ),
}


def dependencies(cache):
    cache.mkdir(parents=True, exist_ok=True)
    for name, (url, digest) in DEPS.items():
        dest = cache / name
        if not dest.is_file():
            request = urllib.request.Request(url, headers={"User-Agent": "Scope-packager"})
            with urllib.request.urlopen(request, timeout=180) as response, dest.open("xb") as out:
                shutil.copyfileobj(response, out)
        with dest.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != digest:
                raise RuntimeError(f"Unexpected SHA256 for {name}")


def native(cache, engines):
    tools = engines / "native"
    (tools / "bin").mkdir(parents=True)
    with gzip.open(cache / "ra.gz") as src, (tools / "bin/rust-analyzer").open("wb") as out:
        shutil.copyfileobj(src, out)
    with tarfile.open(cache / "node.tgz", "r:gz") as archive:
        for name, dest in [("bin/node", "node"), ("LICENSE", "node-linux.LICENSE")]:
            with archive.extractfile("package/" + name) as src, (engines / dest).open("wb") as out:
                shutil.copyfileobj(src, out)
    with ZipFile(cache / "clangd.zip") as archive:
        for member in archive.namelist():
            rel = member.removeprefix("clangd_19.1.2/")
            if rel not in ("bin/clangd", "LICENSE.TXT") and not rel.startswith("lib/clang/19/"):
                continue
            if rel.endswith("/") or ".." in Path(rel).parts:
                continue
            dest = tools / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(member) as src, dest.open("wb") as out:
                shutil.copyfileobj(src, out)
    subprocess.run(["strip", "--strip-unneeded", tools / "bin/clangd"], check=True)
    for path in [tools / "bin/rust-analyzer", tools / "bin/clangd", engines / "node"]:
        path.chmod(0o755)


def build(tmp, binary, cache, out):
    pkg = tmp / "package"
    app = pkg / "usr/lib/scope-map"
    doc = pkg / "usr/share/doc/scope-map"
    bin_dir = pkg / "usr/bin"
    for folder in (app, doc, bin_dir, pkg / "DEBIAN"):
        folder.mkdir(parents=True)
    shutil.copyfile(binary, app / "scope-map")
    (app / "scope-map").chmod(0o755)
    (bin_dir / "scope-map").symlink_to("../lib/scope-map/scope-map")
    shutil.copytree(ROOT / "engines", app / "engines")
    native(cache, app / "engines")
    shutil.copytree(ROOT / "notices", doc / "notices")
    shutil.copytree(ROOT / "docs/wiki", doc / "docs/wiki")
    for name in ("README.md", "config.example.toml"):
        shutil.copyfile(ROOT / name, doc / name)
    subprocess.run([sys.executable, ROOT / "tests/fixture.py", app / "sample"], check=True)
    shutil.rmtree(app / "sample/.git")
    for path, dest in [
        ("scope-map-browser", bin_dir),
        ("scope-map.service", pkg / "usr/lib/systemd/user"),
        ("scope-map.desktop", pkg / "usr/share/applications"),
        ("scope-map.svg", pkg / "usr/share/icons/hicolor/scalable/apps"),
    ]:
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PACKAGE / path, dest / path)
    (bin_dir / "scope-map-browser").chmod(0o755)
    size = sum(
        (f.stat().st_size + 1023) // 1024
        for f in pkg.rglob("*")
        if f.is_file() and not f.is_symlink()
    )
    (pkg / "DEBIAN/control").write_text(f"""Package: scope-map
Version: {VERSION}
Architecture: amd64
Maintainer: Scope maintainers <levkovalenko@users.noreply.github.com>
Homepage: https://github.com/levkovalenko/Scope
Section: devel
Priority: optional
Installed-Size: {size}
Depends: libc6 (>= 2.35), libgcc-s1, libstdc++6, libssl3 | libssl3t64, ca-certificates, git
Recommends: xdg-utils, libsecret-tools
Description: Scope interactive source map and local code review server
 Explore a codebase, compare Git revisions and annotate ranges in a browser.
 Includes a user service and offline JavaScript, Python, Rust and C++ engines.
""")
    out.mkdir(parents=True, exist_ok=True)
    deb = out / f"Scope-{VERSION}-linux-amd64.deb"
    subprocess.run(
        ["dpkg-deb", "--root-owner-group", "-Zxz", "-z3", "--build", pkg, deb], check=True
    )
    print(deb.name, deb.stat().st_size)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "target/release/scope-map")
    parser.add_argument("--cache", type=Path, default=ROOT / ".cache/linux")
    parser.add_argument("--out", type=Path, default=ROOT / "out")
    args = parser.parse_args()
    dependencies(args.cache)
    with tempfile.TemporaryDirectory() as work:
        build(Path(work), args.binary, args.cache, args.out)

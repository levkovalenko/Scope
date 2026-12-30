"""Package the verified portable files, then exercise the real installer on Windows."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request
from zipfile import ZipFile

from package_windows import ROOT, VERSION, smoke_test

OUT = ROOT / "out"
EXE = OUT / f"Scope-{VERSION}-Setup.exe"
OPTIONS = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]


def build(folder):
    compiler = shutil.which("iscc.exe") or Path(os.environ["ProgramFiles(x86)"]) / "Inno Setup 6/ISCC.exe"
    with ZipFile(OUT / f"Scope-{VERSION}-win-x64.zip") as archive:
        archive.extractall(folder)
    bootstrapper = folder / "MicrosoftEdgeWebview2Setup.exe"
    urllib.request.urlretrieve("https://go.microsoft.com/fwlink/p/?LinkId=2124703", bootstrapper)
    subprocess.run([shutil.which("pwsh.exe") or "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                    "$s = Get-AuthenticodeSignature -LiteralPath $env:SCOPE_BOOTSTRAPPER\n"
                    "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch "
                    "'(^|, )O=Microsoft Corporation(,|$)') {throw 'Expected signed Microsoft WebView2 setup'}"],
                   env={**os.environ, "SCOPE_BOOTSTRAPPER": str(bootstrapper)}, check=True)
    subprocess.run([compiler, "/Qp", f"/DVersion={VERSION}", f"/DPayload={folder}",
                    f"/O{OUT}", ROOT / "scripts/setup.iss"], check=True, timeout=300)


def verify(folder):
    app = folder / "Проверка Scope"
    cmd = [EXE, *OPTIONS, f"/DIR={app}", "/TASKS=desktopicon"]
    subprocess.run(cmd, check=True, timeout=240)
    marker = app / "user-file.txt"
    marker.write_text("keep")
    subprocess.run(cmd, check=True, timeout=180)
    smoke_test(app, folder / "installed.json")
    uninstaller, = app.glob("unins*.exe")
    subprocess.run([uninstaller, *OPTIONS], check=True, timeout=150)
    if (app / "scope-map.exe").exists() or (app / "engines/node.exe").exists() or marker.read_text() != "keep":
        raise RuntimeError("Uninstall or preservation of user data failed")
    print("Setup verified: install, reinstall, run all analyzers, uninstall, keep user file")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="Run the real installer on a clean Windows test account")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as work:
        build(Path(work))
        if args.verify:
            import winreg
            key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\levkovalenko.Scope_is1"
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key):
                    raise RuntimeError("Run installer tests on an account without Scope installed")
            except FileNotFoundError:
                verify(Path(work))

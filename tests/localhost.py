"""Drive the actual Rust daemon, including the authenticated API and a browser restart."""

from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
from fixture import fixture

exe = Path(sys.argv[1]).resolve()
options = {"executable_path": str(Path(sys.argv[2]).resolve())} if len(sys.argv) > 2 else {}


@contextmanager
def serve(env, *args):
    p = subprocess.Popen(
        [exe, "--serve", *args], env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    try:
        link = p.stdout.readline().strip()
        assert re.fullmatch(r"http://localhost:\d+/#[0-9a-f]{64}", link), (
            p.stderr.read(1024) if p.poll() is not None else "Unexpected login URL"
        )
        yield link
    finally:
        if p.poll() is None:
            p.terminate()
            p.wait(timeout=12)


def call(port, path, host=None, key="", method="GET", **headers):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    if key:
        headers["Authorization"] = "Bearer " + key
    c.request(method, path, headers={"Host": host or f"localhost:{port}", **headers})
    r = c.getresponse()
    content = r.read()
    c.close()
    assert r.getheader("Access-Control-Allow-Origin") is None
    return r.status, content


def run(*args, ok=True):
    r = subprocess.run([exe, *args], text=True, env=env, capture_output=True, timeout=12)
    assert (r.returncode == 0) == ok, r.stderr
    return r.stdout.strip()


with tempfile.TemporaryDirectory() as work, sync_playwright() as pw:
    home = Path(work)
    env = {
        **os.environ,
        "HOME": work,
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_STATE_HOME": str(home / "state"),
        "NO_PROXY": "localhost,127.0.0.1",
    }
    config = home / "config/scope-map/config.toml"
    run("--init-config")
    original = config.read_text()
    run("--init-config", ok=False)
    assert config.read_text() == original
    bad = home / "bad.toml"
    for text in [
        "[server]\nport=100000",
        "[server]\nallowed_clients=['127.0.0.1/99']",
        "[server]\nunknown=true",
        "[server]\nlisten='bad'",
    ]:
        bad.write_text(text)
        run("--config", bad, "--check-config", ok=False)
    bad.write_text("[server]\nallowed_clients=['192.0.2.0/24']")
    with serve(env, "--config", bad, "--port", "0") as link:
        assert call(urlsplit(link).port, "/")[0] == 403
    repo = home / "Учебный проект"
    fixture(repo)
    browser = pw.chromium.launch(args=["--disable-gpu"], **options)
    p = browser.new_page(viewport={"width": 1440, "height": 864})
    p.set_default_timeout(16000)
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    with serve(env, "--port", "0", "--fast") as link:
        loc = urlsplit(link)
        port, key = loc.port, loc.fragment
        assert run("--port", str(port), "--link") == link
        assert call(port, "/history")[0] == 401
        assert call(port, "/file/0", key="wrong")[0] == 401
        assert call(port, "/", host=f"another.example:{port}")[0] == 403
        assert (
            call(port, "/scan", key=key, method="POST", Origin="https://another.example")[0] == 403
        )
        assert call(port, "/scan", key=key, method="POST")[0] == 403
        assert key.encode() not in call(port, "/")[1]
        p.goto(link.split("#")[0])
        expect(p.locator("#panel")).to_contain_text("Подключение к Scope")
        p.goto("about:blank")
        launch = home / "state/scope-map" / f"web-{port}" / "open.html"
        assert launch.stat().st_mode & 0o777 == 0o600
        p.goto(launch.as_uri())
        p.wait_for_selector("#localProject")
        assert "#" not in p.url and key not in p.evaluate("JSON.stringify(localStorage)")
        p.click("#localProject")
        p.get_by_role("button", name=repo.name).click()
        expect(p.locator("#folderPath")).to_have_value(str(repo))
        p.click("#openFolder")
        p.wait_for_selector("#tree [data-node]")
        p.click("#all")
        p.fill("#find", "engine.py")
        p.locator("#tree [data-node]").first.click()
        p.click("#ln10 [data-line]")
        p.click("#ln12 [data-plus]", modifiers=["Shift"])
        p.fill("#inlineText", "Проверить цену")
        p.click("#postInline")
        p.click("#ln14 [data-plus]")
        p.fill("#inlineText", "Черновик после перезапуска")
        p.reload()
        expect(p.locator("#inlineText")).to_have_value("Черновик после перезапуска")
        if len(sys.argv) > 3:
            p.screenshot(path=sys.argv[3])
        assert p.evaluate(
            "notes.length===1 && notes[0].target.start===10 && notes[0].target.end===12"
        )
        p.click("#discardInline")
        p.click("[data-act=closeCode]")
        p.click("#export")
        with p.expect_download() as downloaded:
            p.click("[data-act=json]")
        data = json.loads(Path(downloaded.value.path()).read_bytes())
        assert data["notes"][0]["message"] == "Проверить цену" and key not in json.dumps(data)
        p.click("#panel [data-act=close]")
        p.click("#branch")
        p.uncheck("#worktree")
        p.fill("#base", "main")
        p.fill("#headRef", "feature/pricing")
        p.click("#openPair")
        expect(p.locator("#deskTabs .deskTab")).to_have_count(2)
        assert p.evaluate("notes.length===0")
        p.locator("#deskTabs [data-resume]").first.click()
        p.wait_for_function("() => !switching && notes.length===1")
        p.locator("#tree [data-node]").first.click()
        p.click("#ln14 [data-plus]")
        p.fill("#inlineText", "Проверить повторно")
        p.goto("about:blank")
    session = home / "state/scope-map" / f"web-{port}" / "session"
    assert not session.exists()
    assert key not in (session.parent / "workspaces.json").read_text()
    config.write_text(f"[server]\nport={port}\n[analysis]\ntypes='off'\n")
    assert str(port) in run("--check-config")
    with serve(env) as link2:
        assert link2 != link and urlsplit(link2).port == port
        assert call(port, "/history", key=key)[0] == 401
        p.goto(link2)
        p.locator("#recentBox [data-resume]").first.click()
        expect(p.locator("#inlineText")).to_have_value("Проверить повторно")
        assert p.evaluate("notes.length===1 && typePolicy===false")
    bad.write_text(f"[workspace]\nstart_folder='{repo}'\n[analysis]\ntypes='on'\n")
    with serve(env, "--config", bad, "--port", "0", "--fast") as link3:
        p.goto(link3)
        p.wait_for_selector("#tree [data-node]")
        assert p.evaluate("typePolicy===false")
    assert not errors, errors
    browser.close()
    print(
        "OK · real HTTP daemon, config, IP filter, auth rotation, Git, files, downloads, tabs and draft after restart"
    )

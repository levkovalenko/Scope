"""Exercise an installed Scope in a minimal, non-desktop environment."""

import argparse
import http.client
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlsplit


def smoke(prefix, home):
    exe = prefix / "usr/bin/scope-map"
    sample = prefix / "usr/lib/scope-map/sample"
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "LANG": "C.UTF-8"}
    assert (prefix / "usr/lib/systemd/user/scope-map.service").is_file()
    assert os.access(prefix / "usr/bin/scope-map-browser", os.X_OK)

    def cli(*args):
        return subprocess.run(
            [exe, *args],
            cwd=home,
            env=env,
            timeout=140,
            check=True,
            stdout=subprocess.PIPE,
            text=True,
        ).stdout.strip()

    cli("--init-config")
    assert "127.0.0.1:7317" in cli("--check-config")
    graph = home / "result.json"
    cli(sample, "--semantic", "--json", graph)
    result = json.loads(graph.read_bytes())
    proofs = {e["proof"] for e in result["edges"] if e.get("types")}
    assert {"pyright", "ts", "rust-analyzer", "clangd"} <= proofs, result["semantic"]
    assert not result["semantic"]["errors"], result["semantic"]
    assert all(s["status"] == "ok" for s in result["semantic"]["engines"])

    p = subprocess.Popen(
        [exe, sample, "--serve", "--fast", "--port", "0"],
        env=env,
        cwd=home,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        link = p.stdout.readline().strip()
        url = urlsplit(link)
        assert url.port and len(url.fragment) == 64
        assert cli("--link", "--port", str(url.port)) == link
        headers = {
            "Authorization": "Bearer " + url.fragment,
            "Host": url.netloc,
            "Content-Type": "application/json",
            "Origin": "http://" + url.netloc,
        }

        def request(path, method="POST"):
            client = http.client.HTTPConnection("127.0.0.1", url.port, timeout=15)
            try:
                client.request(
                    method, path, body="{}" if method == "POST" else None, headers=headers
                )
                resp = client.getresponse()
                data = resp.read()
                assert resp.status == 200, (resp.status, data[:180])
                return json.loads(data)
            finally:
                client.close()

        session = request("/connect")
        assert not session["choose"]
        headers["X-Scope-View"] = str(session["view"])
        assert len(request("/scan")["files"]) == len(result["files"])
        assert request("/file/0", "GET")
    finally:
        p.terminate()
        assert p.wait(timeout=12) == 0
    assert not list((home / ".local/state/scope-map").glob("web-*/session"))
    print("OK · installed CLI, four bundled engines, daemon, login, scan, file, shutdown")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--prefix", type=Path, default=Path("/"))
    args = parser.parse_args()
    if os.getuid() == 0:
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65534)
    with tempfile.TemporaryDirectory() as work:
        smoke(args.prefix.resolve(), Path(work))

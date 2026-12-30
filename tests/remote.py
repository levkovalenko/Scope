"""End-to-end GitLab source over TLS with an ephemeral, locally trusted test CA."""
import io
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tarfile
import tempfile
from threading import Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

exe = Path(sys.argv[1]).resolve()
head, base, target = "a"*40, "b"*40, "c"*40
token = "scope-only-fixture-token"
api = "/company/api/v4/projects/top%2Fgroup%2Fproj"
archives = {}
seen = []


def pack(entries):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        for name, value in entries.items():
            body = value.encode()
            header = tarfile.TarInfo("proj-123/" + name)
            header.size = len(body)
            tar.addfile(header, io.BytesIO(body))
        link = tarfile.TarInfo("proj-123/skip.py")
        link.type = tarfile.SYMTYPE
        link.linkname = "../../outside.py"
        tar.addfile(link)
    return data.getvalue()


class API(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        seen.append(self.path)
        if self.headers.get("PRIVATE-TOKEN") != token:
            self.send_error(401)
            return
        if self.path not in archives:
            self.send_error(404)
            return
        data = archives[self.path]
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def run(*args, ok=True, auth=True):
    env = {**os.environ, "SSL_CERT_FILE":str(cert), "NO_PROXY":"localhost,127.0.0.1",
           "no_proxy":"localhost,127.0.0.1", "TMPDIR":str(empty)}
    flags = ["--token-stdin"] if auth else []
    p = subprocess.run([exe, *args, *flags], input=token+"\n", text=True, capture_output=True,
                       cwd=empty, env=env, timeout=60)
    assert (p.returncode == 0) == ok, p.stderr[:300]
    assert token not in p.stderr + p.stdout
    assert not list(empty.iterdir())
    return json.loads(p.stdout) if ok else p.stderr


with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    empty = tmp / "empty"
    empty.mkdir()
    cert, key = tmp/"ca.pem", tmp/"key.pem"
    subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-x509",
                    "-days", "1", "-keyout", key, "-out", cert, "-subj", "/CN=localhost",
                    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
                   check=True, capture_output=True)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server = ThreadingHTTPServer(("127.0.0.1",0), API)
    server.socket = context.wrap_socket(server.socket,server_side=True)
    Thread(target=server.serve_forever,daemon=True).start()
    domain = f"https://127.0.0.1:{server.server_port}/company"
    repo = domain + "/top/group/proj"
    mr = repo + "/-/merge_requests/12"
    flags = ["--gitlab-server",domain]
    old = {"app.py":"from core import calculate\n", "core.py":"def calculate():\n    return 1\n",
           "removed.py":"x = 0\n", "huge.py":"x = 0\n"}
    new = {"app.py":old["app.py"], "core.py":"import app\ndef calculate():\n    return 2\n",
           "src/main.rs":"fn main() {}\n","vendor/out.py":"x = 0\n","huge.py":"x"*2097153}
    archives[api] = {"default_branch":"main"}
    archives[api+"/repository/commits/main"] = {"id":head}
    archives[api+"/repository/commits/feature%2Fa"] = {"id":head}
    archives[api+"/merge_requests/12"] = {
        "source_project_id":42, "source_branch":"feature/a","target_branch":"main",
        "diff_refs":{"base_sha":base,"head_sha":head,"start_sha":target}}
    suffix = "/repository/archive.tar.gz?sha={}&include_lfs_blobs=false"
    archives[api+suffix.format(head)] = pack(new)
    archives["/company/api/v4/projects/42"+suffix.format(head)] = pack(new)
    archives[api+suffix.format(base)] = pack(old)

    assert "GitLab" in run(mr, "--fast",ok=False)
    assert "GitLab" in run(mr,"--gitlab-server",domain+"2","--fast",ok=False)
    assert not seen
    assert "401" in run(repo,*flags,"--fast",auth=False,ok=False)
    assert "404" in run(repo,*flags,"--ref","missing","--fast",ok=False)
    quick = run(repo+".git",*flags,"--fast")
    assert all(not f["diff"]["status"] for f in quick["files"])
    assert quick["meta"]["remote"]["link"] == repo
    assert quick["meta"]["branch"] == "main" and quick["meta"]["head"] == head
    chosen = run(repo,*flags,"--ref","feature/a","--fast")
    assert chosen["meta"]["key"] != quick["meta"]["key"]
    assert chosen["meta"]["branch"] == "feature/a"
    archives[api+"/repository/commits/team%2Fbase"] = {"id":target}
    archives[api+f"/repository/merge_base?refs%5B%5D={target}&refs%5B%5D={head}"] = {"id":base}
    pair = run(repo,*flags,"--head","feature/a","--base","team/base","--fast")
    assert pair["meta"]["base"] == base and pair["meta"]["target"] == target
    assert pair["meta"]["key"] != chosen["meta"]["key"]
    assert {f["path"]:f["diff"]["status"] for f in pair["files"]}["core.py"] == "M"
    assert "SHA" in run(mr,*flags,"--base","main","--fast",ok=False)
    g = run("--url",mr+"/diffs?hide_whitespace=1#note_4",*flags,"--semantic")
    assert g["meta"]["remote"]["link"] == mr and g["meta"]["remote"]["target"] == target
    assert g["meta"]["base"] == base and g["meta"]["head"] == head
    assert g["semantic"]["python"] == 2 and not g["semantic"]["engines"]
    assert g["meta"]["warnings"] and "huge.py" in g["meta"]["warnings"][0]
    assert {f["path"]:f["diff"]["status"] for f in g["files"]} == {
        "app.py":"","core.py":"M","removed.py":"D","src/main.rs":"A"}
    assert g["files"][2]["diff"]["removed"][0][2] == "x = 0"
    assert g["cycles"] and g["meta"]["key"] == run(mr,*flags,"--fast")["meta"]["key"]
    archives[api+suffix.format(head)] = pack({"../unsafe.py":"x = 0"})
    assert "путь" in run(repo,*flags,"--fast",ok=False)
    server.shutdown()
    server.server_close()
    print("OK · HTTPS GitLab subgroup, port, server path, private token, ref, MR fork, SHA, diff, memory-only types, archives")

"""Exercise the same WebView protocol as the Windows shell, with a stub server."""
import json
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright, expect

html = Path(sys.argv[1]).read_text(encoding="utf-8")
start = html.index("const snapshot = ") + len("const snapshot = ")
snapshot, count = json.JSONDecoder().raw_decode(html[start:])
page_html = (html[:start] + "null" + html[start+count:]).replace(
    "const chooseSource = false;", "const chooseSource = true;")
options = {"executable_path":str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=["--disable-gpu"], **options)
    p = browser.new_page(viewport={"width":1366,"height":800})
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(6000)
    p.add_init_script(script="""
        const demo = %s;
        window.hits = [];
        const answer = (value,status=200)=>new Response(JSON.stringify(value),{status});
        let fail=false;
        window.fetch = async (path,options)=>{
            if (path==='/scan'){
                const q=JSON.parse(options.body);
                hits.push(q);
                if (q.pick) return answer(demo.graph);
                if (q.refresh || fail) return answer({error:"Ошибка загрузки"},400);
                if (q.remote.link.endsWith("slow")) return new Promise(resolve=>{
                    window.cancelNow=()=>resolve(answer({error:"Отменено"},400));
                });
                const {link,server,revision,native}=q.remote;
                const m={...demo.graph.meta,remote:{link,server,revision,native,review:12,provider:'GitLab',target:'c'.repeat(40)},
                    title:'org/team/demo',branch:'MR !12 · new',committed:true};
                return answer({...demo.graph,meta:m});
            }
            if (path==='/remote/status') return answer(2);
            if (path==='/remote/cancel') {window.cancelNow();return answer(9)}
            if (path.startsWith('/file/')) return answer(demo.details[+path.split('/')[2]]);
            if (path==='/save') {window.saved=JSON.parse(options.body);return answer(true)}
            throw Error(path);
        };
        """ % json.dumps(snapshot))
    p.route("http://scope.localhost/**",lambda r:r.fulfill(content_type="text/html; charset=utf-8",body=page_html))
    p.goto("http://scope.localhost/")
    p.wait_for_selector("#remoteLink")
    assert p.evaluate("!hits.length")
    assert p.is_disabled("#openLink")
    p.fill("#remoteLink","https://github.com/acme/demo")
    assert p.is_hidden("#serverRow")
    if len(sys.argv)>3:
        p.screenshot(path=sys.argv[3]+"-start.png")
    p.fill("#remoteLink","https://gitlab.example.org:8443/org/team/demo/-/merge_requests/12/diffs#note_1")
    assert p.is_visible("#serverRow") and p.is_hidden("#refRow")
    p.fill("#serverUrl","https://gitlab.example.org:8443")
    if len(sys.argv)>3:
        p.screenshot(path=sys.argv[3]+"-corporate.png")
    p.fill("#readToken","fixture-only")
    p.press("#readToken","Enter")
    p.wait_for_selector("#tree [data-node]")
    assert p.evaluate("""reviewMode && G.changesOnly && G.meta.remote.review===12 &&
        hits.length===1 && hits[0].remote.token==='fixture-only' && !hits[0].remote.native &&
        !hits[0].remote.link.includes('#') && !JSON.stringify([localStorage,G]).includes('fixture-only')""")
    p.evaluate("download('json')")
    p.wait_for_function("() => !!window.saved")
    assert p.evaluate("""JSON.parse(saved.data).remote.review===12 && !saved.data.includes('fixture-only')""")
    p.click("#branch")
    p.click("#reloadSource")
    p.wait_for_selector("#panel",state="visible")
    expect(p.locator("#panel")).to_contain_text("Ошибка загрузки")
    assert p.evaluate("hits.at(-1).refresh && G.meta.remote.review===12")
    p.click("#panel [data-act=close]")
    p.click("#project")
    p.fill("#remoteLink","https://github.com/org/slow")
    p.click("#openLink")
    p.click("#cancelRemote")
    expect(p.locator("#remoteError")).to_have_text("Отменено")
    assert not p.input_value("#readToken")
    p.click("#localProject")
    p.wait_for_function("() => hits.at(-1).pick && !G.meta.remote")
    assert not errors,errors
    browser.close()
    print("OK · link-first window, GitLab access, MR scope, token-free export, failed refresh, cancellation and folder fallback")

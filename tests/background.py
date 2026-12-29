"""Run the desktop client against a controlled asynchronous protocol in Chromium."""
import json
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright

html = Path(sys.argv[1]).read_text(encoding="utf-8")
start = html.index("const snapshot = ") + len("const snapshot = ")
snapshot, count = json.JSONDecoder().raw_decode(html[start:])
page_html = html[:start] + "null" + html[start+count:]
options = {"executable_path":str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=["--disable-gpu"], **options)
    p = browser.new_page(viewport={"width":1300,"height":800})
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(10000)
    p.add_init_script(script="""
        const demo = %s;
        const quick = {...demo.graph, semantic:null, edges:demo.graph.edges.filter(e=>!e.types)};
        const answer = (value,status=200)=>new Response(JSON.stringify(value),{status});
        window.fetch = async path=>{
            if(path==='/scan')return answer(quick);
            if(path.startsWith('/file/'))return answer(demo.details[+path.split('/')[2]]);
            if(path==='/types')return new Promise(done=>{window.finish=()=>done(answer(demo.graph)); window.stopCheck=()=>done(answer({error:'Отменено'},400))});
            if(path==='/types/status')return answer(2);
            if(path==='/types/cancel'){window.stopCheck(); return answer(true)}
            throw Error(path);
        };
        """ % json.dumps(snapshot))
    p.route("http://scope.localhost/**",lambda r:r.fulfill(content_type="text/html; charset=utf-8",body=page_html))
    p.goto("http://scope.localhost/")
    p.wait_for_selector("#tree [data-node]")
    assert p.evaluate("!!window.finish && checking && reviewMode && F.length===5")
    p.fill("#find","engine.py")
    p.locator("#tree [data-node]").first.click()
    p.click("#ln11 [data-plus]")
    p.fill("#inlineText","Сохранить до обновления")
    p.evaluate("window.finish()")
    p.locator("#types", has_text="Типы ✓").wait_for(state="attached")
    assert p.evaluate("!checking && !!pendingGraph")
    assert p.input_value("#inlineText")=="Сохранить до обновления"
    p.click("#postInline")
    p.click("[data-act=closeCode]")
    p.wait_for_selector("#types.green")
    assert p.evaluate("!!G.semantic && !pendingGraph")
    assert p.evaluate("notes.length===1 && reviewMode && F.length===5")
    p.reload()
    p.wait_for_selector("#tree [data-node]")
    assert p.evaluate("!!window.finish && checking")
    p.click("#types")
    p.uncheck("#autoTypes")
    p.click("#cancelTypes")
    p.locator("#toast", has_text="Отменено").wait_for(state="visible")
    assert p.evaluate("!checking && !!typeError")
    assert p.evaluate("!!G && !G.semantic")
    p.reload()
    p.wait_for_selector("#tree [data-node]")
    assert p.evaluate("!checking && !autoCheck() && notes.length===1")
    assert not errors,errors
    browser.close()
    print("OK · automatic review, nonblocking check, preserving a draft, cancellation, opting out")

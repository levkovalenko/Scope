"""Desktop protocol in Chromium. UI state survives a fresh page and a moved ref."""
import json
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright, expect

html = Path(sys.argv[1]).read_text(encoding="utf-8")
start = html.index("const snapshot = ") + len("const snapshot = ")
snapshot, count = json.JSONDecoder().raw_decode(html[start:])
page_html = (html[:start] + "null" + html[start+count:]).replace(
    "const chooseSource = false;", "const chooseSource = true;").replace(
    "const desktop = false;", "const desktop = true;")
options = {"executable_path":str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=["--disable-gpu"], **options)
    p = browser.new_page(viewport={"width":1440,"height":864})
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(10000)
    p.add_init_script(script="""
        const fixture = %s;
        const answer=(value,status=200)=>new Response(JSON.stringify(value),{status});
        const rows=JSON.parse(localStorage.fixtureRows||'[]').map(r=>({...r,open:false}));
        window.hits=[];
        window.fetch=async (path,options)=>{
            const q=JSON.parse(options?.body||'{}');
            if(path==='/scan'){
                hits.push(q);
                if(q.refresh)return answer({error:"Нет подключения"},400);
                const key=q.resume||(q.remote?'mr':q.pick?'local':'branch');
                const m={...fixture.graph.meta,key,title:"invoice-audit",committed:key!=='local'};
                if(key==='mr'){
                    m.remote={provider:'GitLab',link:'https://gitlab.example.org/team/invoice-audit/-/merge_requests/12',server:'https://gitlab.example.org',review:12};
                    m.branch='MR !12 · audit';
                }else if(key==='branch')m.branch=m.selected='release/qa';
                const i=rows.findIndex(r=>r.key===key);
                if(i!==-1)rows.splice(i,1);
                rows.unshift({key,branch:m.branch,base:m.reference,head:m.selected,title:m.title,
                  committed:m.committed,root:m.remote?null:'C:/work/invoice-audit',link:m.remote?.link,open:true});
                localStorage.fixtureRows=JSON.stringify(rows);
                const graph=structuredClone(fixture.graph);
                if(key==='local' && hits.length===1 && !q.resume)graph.semantic=null;
                if(localStorage.move)for(const f of graph.files)f.revision='updated';
                return answer({...graph,meta:m});
            }
            if(path==='/types')return new Promise(done=>{window.finish=()=>done(answer(fixture.graph))});
            if(path==='/types/status')return answer(4);
            if(path==='/types/cancel'){window.finish();window.cancelled=true;return answer(true)}
            if(path==='/history')return answer({stored:true,recent:rows});
            if(path==='/branches')return answer(['main','origin/main','release/qa']);
            if(path==='/close'){rows.find(i=>i.key===q.key).open=false;return answer(true)}
            if(path==='/forget'){rows.splice(rows.findIndex(i=>i.key===q.key),1);return answer(true)}
            if(path.startsWith('/file/'))return answer(fixture.details[+path.split('/')[2]]);
            throw Error(path);
        };
        """ % json.dumps(snapshot))
    p.route("http://scope.localhost/**",lambda r:r.fulfill(content_type="text/html; charset=utf-8",body=page_html))
    p.goto("http://scope.localhost/")
    p.click("#localProject")
    p.wait_for_function("() => !!window.finish && !switching && checking")
    p.fill("#find","engine.py")
    p.select_option("#type","call")
    p.locator("#tree [data-node]").first.click()
    p.click("#ln10 [data-line]")
    p.click("#ln12 [data-plus]",modifiers=["Shift"])
    comment = "Если цены в договоре нет, почему возвращаем 0? Это даст претензию на всю сумму счёта."
    p.fill("#inlineText",comment)
    p.select_option("#inlineLevel","Важно")
    assert p.evaluate("sel.first===10 && sel.last===12")
    p.click("#codeTabs [data-add-tab]")
    p.fill("#remoteLink","https://gitlab.example.org/team/invoice-audit/-/merge_requests/12")
    p.fill("#serverUrl","https://gitlab.example.org")
    p.select_option("#accessMode","save")
    p.fill("#readToken","fixture-only")
    p.click("#openLink")
    p.wait_for_function("()=>G.meta.key==='mr' && !switching")
    assert p.evaluate("""!!window.cancelled && !pendingGraph && !source.open && !notes.length &&
      !document.querySelector('#find').value && !document.querySelector('#type').value &&
      hits[1].access==='save' && !JSON.stringify(localStorage).includes('fixture-only')""")
    p.click("#branch")
    p.click("#rebuild")
    p.wait_for_function("()=>hits.at(-1).resume==='mr' && !switching")
    p.click("#branch")
    p.click("#reloadSource")
    expect(p.locator("#panel")).to_contain_text("Нет подключения")
    assert p.evaluate("G.meta.key==='mr'")
    p.click("#panel [data-act=close]")
    p.click("#deskTabs [data-resume=local]")
    expect(p.locator("#inlineText")).to_have_value(comment)
    assert p.evaluate("""G.meta.key==='local' && sel.first===10 && sel.last===12 &&
        $('find').value==='engine.py' && $('type').value==='call' && $('inlineLevel').value==='Важно'""")
    if len(sys.argv)>3:
        p.screenshot(path=sys.argv[3])
    p.reload()
    p.click("#recentBox [data-resume=local]")
    expect(p.locator("#inlineText")).to_have_value(comment)
    p.click("#postInline")
    p.click("[data-act=closeCode]")
    p.click("#branch")
    p.uncheck("#worktree")
    p.fill("#base","origin/main")
    p.fill("#headRef","release/qa")
    p.click("#openPair")
    p.wait_for_function("()=>G.meta.key==='branch' && !switching")
    assert p.evaluate("!notes.length && hits.at(-1).base==='origin/main' && hits.at(-1).head==='release/qa'")
    p.click("#deskTabs [data-resume=local]")
    p.wait_for_function("()=>G.meta.key==='local' && !switching")
    assert p.evaluate("notes.length===1 && notes[0].target.start===10 && notes[0].target.end===12")
    p.click("#deskTabs [data-close-tab=branch]")
    expect(p.locator("#deskTabs .deskTab")).to_have_count(1)
    p.locator("#tree [data-node]").first.click()
    p.click("#ln15 [data-plus]")
    p.fill("#inlineText","Сохранить без привязки")
    p.evaluate("localStorage.move='1'")
    p.reload()
    p.click("#recentBox [data-resume=local]")
    expect(p.locator("#panel")).to_contain_text("Сохранить без привязки")
    assert p.evaluate("!source.open && !$('compose')")
    # Move a thread only to a unique new file with the same content.
    assert p.evaluate("""() => {
        const t=notes[0].target;
        rawGraph.files=[{path:'moved.py',revision:t.revision,diff:{status:'A'}},
                        {path:'copy.py',revision:t.revision,diff:{status:'A'}}];
        followRenames();
        if(!t.stale || t.path==='moved.py')return false;
        rawGraph.files.pop();followRenames();
        return !t.stale && t.path==='moved.py' && t.previousPath.endsWith('engine.py');
    }""")
    assert not errors,errors
    browser.close()
    print("OK · tab isolation, late types, offline rebuild, refs, credentials, drafts, restart and stale range")

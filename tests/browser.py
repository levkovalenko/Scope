from pathlib import Path
import tempfile
import sys
import json
from playwright.sync_api import sync_playwright

url=Path(sys.argv[1]).absolute().as_uri()
with sync_playwright() as pw, tempfile.TemporaryDirectory() as d:
    options={'executable_path':str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}
    b=pw.chromium.launch(args=['--disable-gpu'],**options)
    page=b.new_page(viewport={'width':1500,'height':910})
    page.set_default_timeout(5000)
    errors=[]
    page.on('pageerror',lambda e: errors.append(str(e)))
    page.goto(url)
    def settled():
        page.evaluate('''() => new Promise((ok,fail)=>{
          const start=performance.now();
          function check(){
           if (performance.now()-start>4500) return fail(Error('Camera timeout'));
           if(G && !mapState.animation && !frame)return ok(true);
           requestAnimationFrame(check)
          }
          requestAnimationFrame(check)
        })''')
    settled()
    assert page.evaluate('rects.length===6')
    assert abs(page.evaluate('metrics.rank.reduce((a,b)=>a+b,0)')-1)<1e-8
    # Compare interactive graph traversal with the known cycle and a disconnected vertex.
    assert page.evaluate('Array.from(kernel(4,[[0,1],[1,2],[2,0]],0).order)')==[1,2]
    page.click('[data-act="focus"]')
    settled()
    assert page.evaluate('rects.some(b=>N[b.id].name==="service.py")')
    page.click('#fit')
    settled()
    assert page.evaluate('rects.length===6')
    point=page.evaluate('''() => {
       const b=$("map").getBoundingClientRect();
       let link=lines.find(l=>l.ids.length===4);
       return [b.x+link.mx,b.y+link.my];
    }''')
    page.mouse.click(*point)
    page.click('[data-act^="edgeNote-"]')
    page.fill('#message','Проверить связь')
    page.click('[data-act="save"]')
    page.click('#changes')
    page.fill('#find','evaluate')
    page.locator('#tree button').first.click()
    assert page.locator('#code .line.focus').count()==4
    assert page.locator('#code .line.added').count()==1
    assert page.locator('#code .line.removed').count()==1
    assert page.locator('#code .key').count()>0
    assert page.locator('#code .line').count()==21
    assert 'Цена отсутствует' in page.inner_text('#ln11')
    page.click('[data-act="ast"]')
    assert page.locator('#ast button').count()>20
    page.click('[data-line="10"]')
    page.click('[data-line="12"]',modifiers=['Shift'])
    page.click('[data-act="lineNote"]')
    page.fill('#message','Не пропустить отсутствующую цену')
    page.click('[data-act="save"]')
    page.click('[data-act="closeCode"]')
    page.reload()
    settled()
    assert page.evaluate('notes.length===2')
    page.click('#export')
    for kind in ['json','md']:
        with page.expect_download() as ev:
            page.click(f'[data-act="{kind}"]')
        dest=Path(d)/('out.'+kind)
        ev.value.save_as(dest)
        data=dest.read_text()
        assert 'Проверить связь' in data
        if kind=='json':
            notes=json.loads(data)['notes']
            assert 'relation' in notes[0]['target']
            t=notes[1]['target']
            assert t['start']==10 and t['end']==12 and 'return 0' in t['snippet']
        else:
            assert 'L10–12' in data
    page.click('[data-act="close"]')
    page.click('#review')
    page.click('[data-act="note-1"]')
    assert page.locator('#code .line.selected').count()==3
    page.click('[data-act="closeCode"]')
    page.click('#changes')
    page.locator('#tree button',has_text='obsolete.py').first.click()
    assert page.locator('#code .removed').count()==2
    page.click('[data-act="closeCode"]')
    assert not errors,errors
    b.close()
    print('OK · zoom, edge, BFS, PageRank, full code, selection, syntax, Git diff, AST, notes, persistence, Markdown, JSON, deleted file')

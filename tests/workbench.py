"""Scope 0.3 regression suite for the offline six-language invoice fixture."""
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright

url = Path(sys.argv[1]).absolute().as_uri()
options = {'executable_path': str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--disable-gpu'], **options)
    page = browser.new_page(viewport={'width': 1420,'height': 850})
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(url)
    page.wait_for_selector('#tree [data-node]')
    page.fill('#find','Tariff.evaluate')
    page.locator('#tree [data-node]').first.click()
    assert page.inner_text('#range') == 'L9'
    page.click('[data-act=around]')
    page.wait_for_selector('.hub')
    assert page.locator('.hub strong').inner_text() == 'Tariff.evaluate'
    assert page.locator('.sat').count() >= 2
    for w,h in [(920,620),(1280,720),(1920,1080),(1420,850)]:
        page.set_viewport_size(dict(width=w,height=h))
        page.wait_for_timeout(225)
        assert page.evaluate('''() => {
            const c=$('net').getBoundingClientRect();
            const r=[...document.querySelectorAll('.hub,.sat')].map(e=>e.getBoundingClientRect());
            return r.every((a,i)=>a.left>=c.left-1&&a.right<=c.right+1&&a.top>=c.top-1&&a.bottom<=c.bottom+1&&
              r.every((b,j)=>i===j||a.right<=b.left||b.right<=a.left||a.bottom<=b.top||b.bottom<=a.top));
        }'''),(w,h)
    page.locator('.bundle').first.click()
    assert page.locator('#panel .note').count() > 0
    page.click('[data-act=close]')
    page.select_option('#distance','2')
    assert page.locator('.sat').count() > 0
    page.select_option('#distance','1')
    page.locator('.pivot').first.click()
    page.click('#prev')
    assert page.locator('.hub strong').inner_text() == 'Tariff.evaluate'
    page.click('[data-act=rank]')
    assert 'Место' in page.inner_text('#panel')
    page.click('[data-act=close]')
    page.click('#layers')
    page.check('#opt-strict')
    page.check('#opt-architecture')
    page.click('#applyLayers')
    assert page.evaluate('!E.some(guess) && N[chosen].name==="evaluate"')
    page.click('#modeMap')
    page.fill('#find','Цена отсутствует')
    page.click('#fullText')
    page.locator('[data-filehit]').first.click()
    assert page.inner_text('#range') == 'L11'
    page.click('[data-act=closeCode]')
    page.click('#changes')
    page.fill('#find','contracts/registry.py')
    assert page.locator('#tree [data-node]').count()==0
    page.fill('#find','pricing/engine.py')
    page.locator('#tree [data-node]').first.click()
    page.click('#codehead [data-seen]')
    assert '1 / 5' in page.inner_text('#progress')
    page.click('[data-act=hnext]')
    page.click('[data-line="11"]')
    page.click('[data-act=lineNote]')
    page.fill('#message','Отсутствие цены')
    page.click('[data-act=save]')
    page.click('[data-act=closeCode]')
    page.reload()
    page.wait_for_selector('#tree [data-node]')
    page.click('#changes')
    assert '1 / 5' in page.inner_text('#progress')
    page.click('#all')
    page.click('#review')
    page.click('[data-act=note-0]')
    page.wait_for_selector('#source[open]')
    assert page.is_checked('#delta')
    assert page.evaluate('''() => {
        const t=notes[0].target;
        const f={...sourceFile, revision:'changed'};
        const moved={source:'one\\ntwo\\n'+detail.source};
        const duplicate={source:detail.source+'\\n'+detail.source};
        const old={...t,side:'old',start:3,end:3,snippet:'removed'};
        return resolveAnchor(t,moved,f).first===13 &&
          !resolveAnchor(t,duplicate,f) && !resolveAnchor(t,{source:'gone'},f) &&
          resolveAnchor(old,{source:''},{...f,diff:{removed:[[9,3,'removed']]}}).first===3 &&
          !resolveAnchor(old,{source:''},{...f,diff:{removed:[]}});
    }''')
    assert not errors, errors
    print('OK · qualified and text search, layers, ranks, neighbourhood, navigation, review state, Diff, moved/ambiguous/deleted lines')
    browser.close()

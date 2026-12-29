"""Component and type workflow for the semantic invoice demo, offline."""
from pathlib import Path
import sys
import json
from tempfile import TemporaryDirectory
from playwright.sync_api import sync_playwright

url = Path(sys.argv[1]).absolute().as_uri()
options = {'executable_path': str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}

with sync_playwright() as pw, TemporaryDirectory() as tmp:
    browser=pw.chromium.launch(args=['--disable-gpu'],**options)
    p=browser.new_page(viewport={'width':1440,'height':900})
    errors=[]
    p.on('pageerror',lambda e: errors.append(str(e)))
    p.set_default_timeout(12000)
    p.goto(url)
    p.wait_for_selector('#tree [data-node]')
    p.click('#modeComponents')
    assert p.evaluate("G.architecture.groups===4 && G.architecture.isolated===1")
    assert p.evaluate("new Set(roots.flatMap(members)).size===F.length && roots.reduce((s,i)=>s+N[i].nf,0)===F.length")
    assert p.evaluate("N.every(n=>n.top!==undefined && n.top!==null)")
    assert p.evaluate("F.every((f,i)=>f.diff.status==='D'||G.architecture.membership[i]!=null)")
    assert p.evaluate("E.filter(e=>e.proof==='ffi-call').length===3")
    assert p.evaluate("['rust-analyzer','clangd'].every(k=>E.some(e=>e.proof===k&&e.types))")
    p.click('#whyGroup')
    assert 'Лувена' in p.inner_text('#panel')
    p.click('[data-act=close]')
    p.locator('[data-bridge]').first.click()
    assert p.locator('#panel .note').count()>0
    p.click('[data-act=close]')
    p.click('#types')
    assert 'Pyright' in p.inner_text('#panel')
    p.click('#allTypes')
    p.fill('#listQuery','Tariff.evaluate')
    assert p.locator('#panel .typeProof').count()==2
    assert 'float | None' in p.inner_text('#panel')
    p.locator('#panel .note',has_text='expected_price → evaluate').locator('[data-act^=site-]').click()
    p.wait_for_selector('#ln20.selected')
    p.click('#ln20 .typeLink')
    assert 'Tariff.evaluate' in p.inner_text('#panel')
    p.click('#panel [data-act^=edgeNote-]')
    p.fill('#message','Уточнить обработку None')
    p.click('#panel [data-act=save]')
    p.click('#ln20 .typeLink')
    p.click('#panel [data-act^=goto-]')
    p.wait_for_selector('#ln9.selected')
    assert 'def evaluate' in p.inner_text('#ln9')
    p.click('[data-act=closeCode]')
    p.click('#layers')
    p.check('#opt-typed')
    p.click('#applyLayers')
    assert p.evaluate("E.every(e=>e.kind!=='call'||e.types) && N[chosen].name==='evaluate'")
    p.click('#modeMap')
    assert p.evaluate("N[chosen].name==='evaluate' && !layers.architecture")
    p.click('#export')
    for kind in ['json','graph']:
        with p.expect_download() as ev:
            p.click(f'#panel [data-act={kind}]')
        out=Path(tmp)/kind
        ev.value.save_as(out)
        d=json.loads(out.read_text())
        if kind=='json':
            rel=d['notes'][0]['target']['relation']
            assert rel['proof']=='pyright' and rel['types']['receiver']=='Tariff'
        else:
            assert len(d['files'])==len(d['architecture']['membership'])
            assert all(e['a']<len(d['nodes']) and e['b']<len(d['nodes']) for e in d['edges'])
    assert not errors,errors
    print('OK · components, bridge evidence, typed calls from source, navigation, typed edge review, filtered graph and JSON')
    browser.close()

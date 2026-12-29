"""Interaction test using actual pointer movement on the source and Git diff."""
from pathlib import Path
import json
import sys
import tempfile
from playwright.sync_api import sync_playwright

url = Path(sys.argv[1]).absolute().as_uri()
options = {'executable_path':str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}
with sync_playwright() as pw, tempfile.TemporaryDirectory() as tmp:
    browser = pw.chromium.launch(args=['--disable-gpu'], **options)
    p = browser.new_page(viewport={'width': 1390, 'height': 850})
    p.set_default_timeout(10000)
    errors = []
    p.on('pageerror', lambda e: errors.append(str(e)))
    p.goto(url)
    p.wait_for_selector('#tree [data-node]')
    p.click('#changes')
    assert p.evaluate('F.length===5 && F.every(f=>f.diff.status)')
    p.click('#diffContext')
    assert p.evaluate('F.length===18 && reviewMode')
    p.click('#diffContext')
    p.fill('#find','engine.py')
    p.locator('#tree [data-node]').first.click()
    p.wait_for_selector('#ln10')
    def plus(i):
        rect = p.locator('#ln'+str(i)+' [data-plus]').bounding_box()
        return rect['x'] + rect['width']/2, rect['y'] + rect['height']/2
    p.mouse.move(*plus(10))
    p.mouse.down()
    p.mouse.move(*plus(12), steps=9)
    p.mouse.up()
    p.wait_for_selector('#compose')
    assert p.locator('#ln12 + #compose').count()==1
    assert p.inner_text('#range')=='L10–12'
    p.select_option('#inlineLevel','Важно')
    p.fill('#inlineText','Если цены нет, ноль превращает всю сумму счёта в претензию. Вернём None?')
    p.press('#inlineText','Control+Enter')
    assert p.locator('#ln12 + [data-thread]').count()==1
    p.click('[data-disc=reply]')
    p.fill('#inlineText','Да, отправим такую строку на ручную проверку. Добавлю тест.')
    p.click('#postInline')
    if len(sys.argv)>3:
        p.mouse.move(110, 50)
        p.screenshot(path=sys.argv[3])
    p.click('[data-disc=toggle]')
    assert p.locator('.discussion.resolved').count()==1
    p.click('[data-disc=toggle]')
    p.click('[data-disc=edit]')
    p.fill('#inlineText','Проверить цену <img src=x onerror=alert(1)>')
    p.click('#postInline')
    assert p.locator('.discussion img').count()==0
    p.click('.removed [data-plus]')
    p.fill('#inlineText','Удалённая строка')
    p.click('#postInline')
    assert p.evaluate('notes[1].target.side==="old" && notes[0].target.start===10 && notes[0].target.end===12')
    p.uncheck('#delta')
    assert p.locator('[data-thread]').count()==1
    p.check('#delta')
    assert p.locator('[data-thread]').count()==2
    p.click('[data-act=around]')
    p.wait_for_selector('.hub')
    assert p.evaluate("reviewMode && F.length===18 && N[chosen].name==='engine.py'")
    p.reload()
    p.wait_for_selector('#tree [data-node]')
    p.click('#review')
    assert 'ручную проверку' in p.inner_text('#panel')
    p.click('[data-act=note-0]')
    p.wait_for_selector('#ln12 + [data-thread] .response')
    p.click('[data-act=closeCode]')
    p.click('#export')
    for kind in ['json','md']:
        with p.expect_download() as ev:
            p.click('[data-act="'+kind+'"]')
        path=Path(tmp)/('notes.'+kind)
        ev.value.save_as(path)
        data = path.read_text(encoding='utf-8-sig')
        assert 'ручную проверку' in data
        if kind=='json':
            entry=json.loads(data)['notes'][0]
            assert entry['replies'][0]['message'].startswith('Да,') and entry['severity']=='Важно'
    assert not errors, errors
    browser.close()
    print('OK · focus changes, drag range, inline discussion, reply, resolve/reopen, edit, old side, export')

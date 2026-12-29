"""Navigate from a new cycle in review mode to an unchanged import."""
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright

url = Path(sys.argv[1]).absolute().as_uri()
options = {"executable_path":str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}
with sync_playwright() as pw:
    browser = pw.chromium.launch(args=["--disable-gpu"], **options)
    p = browser.new_page(viewport={"width":1366,"height":820})
    p.set_default_timeout(10000)
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.goto(url)
    p.wait_for_selector("#tree [data-node]")
    p.click("#changes")
    assert p.evaluate("G.changesOnly && F.length===5")
    p.click("#cycles")
    assert p.locator(".cycleRoute button").count()==2
    assert "policy.py:4" in p.locator("[data-step='0']").inner_text()
    p.click("[data-step='1']")
    p.wait_for_selector("#ln2")
    assert p.evaluate("sourceFile.path==='audit/service.py' && reviewMode && F.length===18")
    assert "2" in p.locator("#range").inner_text()
    assert not errors, errors
    browser.close()
    print("OK · cycle route opens the exact unchanged line in review context")

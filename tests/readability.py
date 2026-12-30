"""Mouse actions, directed evidence and geometry on the demo and a fixed Scope scan."""
import json
from pathlib import Path
import sys
from playwright.sync_api import expect, sync_playwright

url = Path(sys.argv[1]).absolute().as_uri()
options = {"executable_path": str(Path(sys.argv[2]).resolve())} if len(sys.argv) > 2 else {}

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=["--disable-gpu"], **options)
    p = browser.new_page(viewport={"width": 1500, "height": 920}, reduced_motion="reduce")
    p.set_default_timeout(6500)
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.goto(url)

    def settle():
        p.wait_for_function("() => !!G && !mapState.animation && !frame && rects.length>0")

    def center(node):
        return p.evaluate("""id => {
          const b=rects.find(b=>b.id===id), c=canvas.getBoundingClientRect();
          return [c.x+b.x+b.w/2,c.y+b.y+b.h/2];
        }""", node)

    def drag(xy, to):
        p.mouse.move(*xy)
        p.mouse.down()
        p.mouse.move(*to, steps=6)
        p.mouse.up()
        settle()

    settle()
    a, b = p.evaluate("[lines[0].a, lines[0].b]")
    left, right = center(a), center(b)
    baseline = p.evaluate("JSON.stringify([N.map(n=>n.parent),E])")
    drag(left, right)
    assert center(a) == right and center(b) == left
    assert p.evaluate("JSON.stringify([N.map(n=>n.parent),E])") == baseline
    p.reload()
    settle()
    assert center(a) == right
    p.click("#resetLayout")
    settle()
    assert center(a) == left and center(b) == right
    assert p.evaluate("!localStorage.getItem(moveKey)")
    p.mouse.click(*left)
    p.keyboard.down("Shift")
    p.mouse.click(*right)
    p.keyboard.up("Shift")
    p.wait_for_selector("#pairRows button")
    assert p.evaluate("!!document.querySelector('#pairHeader') && !source.open")
    p.click("#pairSwap")
    p.fill("#pairQuery", "never-exists-498")
    assert p.locator("#pairRows button").count() == 0
    p.click("#panel [data-act=close]")

    # A cycle must be inspectable in both directions even with all lines hidden.
    p.click("[data-density=off]")
    settle()
    assert p.evaluate("!lines.length && mapState.external.length>0")
    p.click("#quality")
    p.click("[data-signal=mutual]")
    p.locator(".qaEntry").filter(has_text="audit/policy.py").first.click()
    for direction in ("ab", "ba"):
        p.select_option("#pairDir", direction)
        p.select_option("#pairType", "import")
        assert p.locator("#pairRows button").count() == 1
        assert ("→" if direction == "ab" else "←") in p.inner_text("#pairRows")
    p.click("#pairRows button")
    p.locator(".edgeSource summary").first.click()
    # <details> dispatches toggle in a later task. Wait for the actual source line.
    expect(p.locator(".edgeSource code").first).to_contain_text("import")
    p.click("#toPair")
    assert p.input_value("#pairDir") == "ba" and p.input_value("#pairType") == "import"
    p.click("#pairRows button")
    p.locator("[data-act^='site-']").first.click()
    p.wait_for_selector("#source[open]")
    assert p.evaluate("['audit/policy.py', 'audit/service.py'].includes(sourceFile.path)")
    p.click("[data-act=closeCode]")
    p.click("[data-density=auto]")
    assert p.evaluate("""() => {
      const r=structuralSignals(8,[[0,1],[1,0],[1,2],[2,3],[3,4],[4,2],
        [0,2],[0,3],[0,3],[5,2],[5,6],[7,7]],new Set([6]));
      return r.cycles.map(g=>g.length).join()==='3,2' && r.mutual.length===1 &&
        r.fanIn.join()==='2' && r.fanOut.join()==='0' && r.isolated.join()==='7' &&
        !structuralSignals(20000,Array.from({length:19999},(_,i)=>[i,i+1]),new Set()).cycles.length;
    }""")

    # Supply data only from the previous release, never execute the archived scripts.
    old = Path(__file__).resolve().parents[1] / "docs/assets/Scope-0.6.0-Self.html"
    snapshot, _ = json.JSONDecoder().raw_decode(old.read_text(encoding="utf-8").split("const snapshot = ", 1)[1])
    p.evaluate("""g => {
      rawGraph=g; load(filteredGraph(g, layers));
      select(roots.find(i=>N[i].name==='src'), true);
    }""", snapshot["graph"])
    settle()

    def accounted():
        assert p.evaluate("""() => {
          const shown=lines.flatMap(l=>l.ids), ids=new Set(shown.concat(mapState.external));
          const visible=new Set(rects.map(b=>b.id));
          return ids.size===shown.length+mapState.external.length &&
            mapState.projection.edges.filter(e=>visible.has(e.a)&&visible.has(e.b))
              .every(e=>e.ids.every(id=>ids.has(id)));
        }""")

    stats = p.evaluate("[lines.length,mapState.routes.crossings,mapState.routes.overlaps]")
    assert 5 <= stats[0] <= 8 and stats[1:] == [0, 0], stats
    accounted()
    p.click("[data-density=all]")
    settle()
    assert p.evaluate("lines.length") == 22
    accounted()
    p.click("[data-density=auto]")
    for family in ("call", "type", "import"):
        p.click(f"[data-family={family}]")
        settle()
        assert p.evaluate("""kind => lines.length>0 && lines.every(l=>
            l.ids.every(i=>edgeFamily(E[i])===kind))""", family)
        accounted()
    p.click("[data-family=import]")
    settle()
    p.click("[data-act=compare]")
    p.fill("#listQuery", "app.js")
    p.locator("[data-pair]").first.click()
    p.wait_for_selector("#pairHeader")
    assert "app.js" in p.inner_text("#pairHeader")
    assert not errors, errors
    browser.close()
    print("OK · drag, reload, reset, comparison, directions, proof, source, structure, dense routes", stats)

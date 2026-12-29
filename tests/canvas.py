"""Run against the six-module fixture used for the demo. Requires Playwright."""
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright

url = Path(sys.argv[1]).absolute().as_uri()
options = {'executable_path':str(Path(sys.argv[2]).resolve())} if len(sys.argv)>2 else {}

with sync_playwright() as pw:
    browser = pw.chromium.launch(args=['--disable-gpu'], **options)
    page = browser.new_page(viewport={'width':1420,'height':850})
    errors = []
    page.on('pageerror',lambda e: errors.append(str(e)))
    page.set_default_timeout(5000)
    page.goto(url)

    def settle():
        page.evaluate('''() => new Promise((ok,fail)=>{
          const start=performance.now();
          function check(){
           if (performance.now()-start>4500) return fail(Error('Camera timeout'));
           if (G && !mapState.animation && !frame && canvas.clientWidth === W && canvas.clientHeight === H) return ok(true);
           requestAnimationFrame(check)
          }
          requestAnimationFrame(check)
        })''')

    def check_routes():
        violations = page.evaluate('''() => {
         const hits=[];
         for(const l of lines){
           for (let i=1;i<l.ps.length;i++){
             const [x,y]=l.ps[i-1],[u,v]=l.ps[i];
             if(x!==u&&y!==v)hits.push('diagonal');
             for(const b of rects){
               const h=b.open?b.header:b.h;
               if(Math.min(x,u)<b.x+b.w-.3 && Math.max(x,u)>b.x+.3 &&
                  Math.min(y,v)<b.y+h-.3 && Math.max(y,v)>b.y+.3)
                  hits.push([l.a,l.b,b.id]);
             }
           }
           if(l.tag && hit(l.mx,l.my)?.ids!==l.ids)hits.push('wrong label');
         }
         return hits
        }''')
        assert not violations,violations

    for size in [(1420,850),(1024,670),(1920,1080),(1280,720),(920,620)]:
        page.set_viewport_size(dict(zip(['width','height'],size)))
        settle()
        assert page.evaluate('rects.length===6 && rects.every(b=>b.x>=0&&b.y>=0&&b.x+b.w<=W&&b.y+b.h<=H)')
        assert page.evaluate('lines.length===8'),size
        check_routes()
        print('overview',size,'ok',flush=True)
    page.set_viewport_size({'width':1420,'height':850})
    settle()
    before = page.evaluate('({...view})')
    point = page.evaluate('''()=>{const r=$("map").getBoundingClientRect();return [r.x+W*.35,r.y+H*.55,W*.35,H*.55]}''')
    page.mouse.move(*point[:2])
    page.mouse.wheel(0,-200)
    page.wait_for_timeout(210)
    settle()
    after = page.evaluate('({...view})')
    assert after['k']>before['k']
    for i,axis in enumerate(('x','y')):
        a=(point[2+i]-before[axis])/before['k']
        b=(point[2+i]-after[axis])/after['k']
        assert abs(a-b)<1.5,(a,b)
    page.keyboard.press('Alt+ArrowLeft')
    settle()
    assert page.evaluate('({...view})')==before
    page.locator('#tree button',has_text='pricing').first.click()
    settle()
    assert page.is_visible('#mini')
    assert page.evaluate('rects.some(b=>N[b.id].name==="engine.py")')
    check_routes()
    page.click('#outside')
    assert page.locator('#panel .note').count()>=1
    page.click('[data-act="close"]')
    page.keyboard.press('g')
    settle()
    assert not page.is_visible('#left')
    assert page.evaluate('N[chosen].name==="pricing"')
    page.keyboard.press('Escape')
    settle()
    assert page.is_visible('#right')
    page.click('#near')
    page.select_option('#type','call')
    settle()
    assert page.evaluate('lines.every(e=>e.related && e.ids.every(i=>E[i].kind==="call"))')
    page.select_option('#type','')
    page.click('#near')
    settle()
    xy = page.evaluate('''()=>{const c=$("map").getBoundingClientRect();const r=rects.find(b=>N[b.id].name==="engine.py");return [c.x+r.x+40,c.y+r.y+15]}''')
    page.mouse.click(*xy)
    page.locator('[data-act="focus"]').first.click()
    settle()
    assert page.evaluate('rects.some(b=>N[b.id].name==="evaluate")')
    check_routes()
    page.locator('button[data-crumb]',has_text='pricing').click()
    settle()
    assert page.evaluate('N[chosen].name==="pricing"')
    page.keyboard.press('Alt+ArrowLeft')
    settle()
    assert page.evaluate('N[chosen].name==="engine.py"')
    page.emulate_media(reduced_motion='reduce')
    page.click('#fit')
    settle()
    assert page.evaluate('!mapState.animation && rects.length===6')
    assert not errors,errors
    browser.close()
    print('OK · zoom anchor, history, minimap, edge navigation, fit, focus, filters, full screen, reduced motion')

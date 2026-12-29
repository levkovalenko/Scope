"""Black-box checks for live vs committed sources, typed targets and inferred boundaries."""
from pathlib import Path
import tempfile, subprocess, sys, json
exe = str(Path(sys.argv[1]).absolute())
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)/"проект"
    root.mkdir()
    def write(path, s):
        f = root/path
        f.parent.mkdir(exist_ok=True,parents=True)
        f.write_text(s,encoding="utf-8")
    def git(*args):
        subprocess.run(["git","-C",str(root),*args],check=True)
    def scan(*args):
        return json.loads(subprocess.check_output([exe,root,*args]))
    def targets(g):
        nodes=g['nodes']
        def name(i):
            p=nodes[i]['parent']
            if p is None or nodes[p]['kind']=='file': return nodes[i]['name']
            return name(p)+'.'+nodes[i]['name']
        return {(name(e['a']),name(e['b'])):e['types'] for e in g['edges'] if e.get('types')}
    write('src/tasks.py', '''class Basic:
    def run(self) -> str: return "old"
class Worker(Basic): pass
class Backup:
    def run(self) -> int: return 1
def make() -> Worker: return Worker()
''')
    write('python/main.py', '''from tasks import Worker as Client, Backup, make
class Caller:
    def __init__(self, x: Client): self.target = x
    def execute(self):
        message = '✅ Привет'; return self.target.run()
def first(x: Client): return x.run()
def chain(): return make().run()
def second(x: Backup): return x.run()
def unresolved(x): return x.run()
def union(x: Client | Backup): return x.run()
def guard(x: Client | Backup):
    if isinstance(x, Backup): return x.run()
''')
    write("tsconfig.base.json",'{"compilerOptions":{"baseUrl":".","paths":{"@api/*":["services/*"]}}}')
    write("tsconfig.json",'{"extends":"./tsconfig.base.json"}')
    write("services/classes.ts",'''export class Primary {
  run(arg: number): number;
  run(arg: string): string;
  run(arg: string | number) { return arg; }
}
export class Foo extends Primary {}
export class Other {run(s: string): boolean { return true; }}
export class Store<T> { read(): T { throw Error(); } }
export interface Channel { send(x: number): void }
export function make(): Foo { return new Foo(); }
export class Custom implements Channel {push(x: number) {} send(x: number) {} }
''')
    write("services/index.ts","export { Foo as Client, Other, Store, Channel, make, Custom } from './classes';")
    write('web/usage.ts', '''import { Client, Other, Store, Channel, make, Custom } from '@api/index';
export function onClient(x:Client){ const msg="⚙️ Тест"; return x.run("ok"); }
export const onOther = (x:Other) => x.run("ok");
export const generic = (x:Store<Client>) => x.read().run(7);
export const ambiguity = (x:Client | Other) => x.run("test");
export const dynamic = (x:any) => x.run(7);
export const narrowed = (x:Client | Other) => x instanceof Other && x.run("ok");
export const external = (x:number[]) => x.push(3);
export const sendMessage = (c:Channel) => c.send(1);
export const sameLine = (a:Client,b:Other) => [a.run(""), b.run("")];
''')
    write("web/client.js",'''import { make, Custom } from "../services/classes.js";
export function unrelated() { const native=[]; native.push(3); }
export function jsCall() { return make().run(4); }
''')
    write('orphan.rs','fn isolated() {}')
    git('init','-q')
    git('add','.')
    git('-c','user.name=Scope','-c','user.email=test@example.test','commit','-qm','initial')
    quick=scan("--fast")
    assert any(quick['nodes'][e['a']]['name']=='unrelated' and quick['nodes'][e['b']]['name']=='push' and e['proof']=='member' for e in quick['edges'])
    a=quick['architecture']
    assert len(a['membership'])==len(quick['files'])
    assert a['membership'][next(i for i,f in enumerate(quick['files']) if f['path']=='orphan.rs')] is None
    write('web/client.js','export function jsCall() { return 1; }')
    g=scan('--committed','--semantic')
    result=targets(g)
    print(g['semantic'])
    for k,v in sorted(result.items()):print(k,v)
    for k in ('Caller.execute','first','chain'):
        assert result[k,'Basic.run']['result']=='str'
    assert result['chain','make']['result']=='Worker'
    for k in ('guard','second'):
        assert result[k,'Backup.run']['result']=='int'
    assert result['onClient','Primary.run']['result']=='string'
    assert result['onOther','Other.run']['result']=='boolean'
    assert result['narrowed','Other.run']['result']=='boolean'
    assert result['generic','Store.read']['result']=='Foo'
    assert result['generic','Primary.run']['result']=='number'
    assert result['jsCall','Primary.run']['result']=='number'
    assert result['sendMessage','Channel.send']['contract']
    assert ('sameLine','Primary.run') in result and ('sameLine','Other.run') in result
    assert not any(name in {'unresolved','dynamic','external','union','ambiguity'} for name,_ in result)
    assert any(e['proof']=='ts-path' and g['files'][e['b']]['path']=='services/index.ts' for e in g['edges'])
    references={(g['nodes'][e['a']]['name'],g['nodes'][e['b']]['name'],e['proof']) for e in g['edges'] if e['kind']=='type'}
    assert {('Worker','Basic','extends'),('first','Worker','annotation'),('Foo','Primary','extends'),('Custom','Channel','implements'),('sendMessage','Channel','annotation')}<=references,references
    assert not any(g['nodes'][e['a']]['name']=='unrelated' for e in g['edges'])
    assert not g['semantic']['errors']
    group={f['path']:k for f,k in zip(g['files'],g['architecture']['membership'])}
    assert group['web/client.js']==group['services/classes.ts']!=group['src/tasks.py']
    assert group['src/tasks.py']==group['python/main.py'] and group['src/tasks.py'] is not None
    assert group['web/client.js'] is not None
    assert ('jsCall','Primary.run') not in targets(scan('--semantic'))
    assert g['architecture']==scan('--semantic','--committed')['architecture']
    print("OK · aliases, overloads, inheritance, generics, constructor chains, narrowing, contracts, unresolved, UTF-16, Git snapshots, deterministic components")

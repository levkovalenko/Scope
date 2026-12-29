"""Black-box CLI regression suite, including a local Git transport for MR and PR."""
import json
from pathlib import Path
import tempfile
import sys
import subprocess
from fixture import fixture
exe=Path(sys.argv[1]).resolve()

with tempfile.TemporaryDirectory() as d:
    p=Path(d)/'счета'
    git=fixture(p)
    def run(*args,ok=True):
        result=subprocess.run([exe,p,"--fast",*args],capture_output=True,encoding='utf8')
        assert (result.returncode==0)==ok,(args,result.stderr)
        if ok:return json.loads(result.stdout)
    def changes(g):
        return {f["path"]:f['diff']['status'] for f in g['files'] if f["diff"]["status"]}
    initial=git('status','--porcelain')
    working={'api/preview.py':'A','audit/policy.py':'M'}
    branch={'audit/obsolete.py':'D','pricing/engine.py':'M','pricing/rules.py':'M'}
    assert changes(run())==working
    g=run('--base','main')
    assert changes(g)==branch|working
    assert changes(run('--base','main','--committed'))==branch
    assert changes(run('--committed'))=={}
    run('--base','not-a-branch',ok=False)
    assert len({f['lang'] for f in g['files']})==6
    assert all(f['errors']==0 for f in g['files'])
    edges={(g['nodes'][e['a']]['name'],g['nodes'][e['b']]['name']) for e in g['edges']}
    assert {('net','cents'),('total','subtotal'),('amountCell','formatTotal'),
        ('handle_request','review_invoice'),('renderRow','amountCell'),('expected_price','evaluate')}<=edges
    assert git('status','--porcelain')==initial
    assert g['meta']['base']==git('rev-parse','main')
    target=next(n for n in g['nodes'] if n['name']=='evaluate')
    assert [target['start'],target['end']]==[9,12] and g['nodes'][target['parent']]['name']=='Tariff'
    print('OK · languages, symbols, aliases, Git modes, deletions, untracked, missing ref')
    remote=Path(d)/'local.git'
    subprocess.run(['git','clone','-q','--bare',p,remote],check=True)
    address='https://git.example.test/group/audit.git'
    git('remote','add','origin',address)
    git('config','url.'+remote.as_uri()+'.insteadOf',address)
    # Force the entire test to use file transport.
    import os
    os.environ['GIT_ALLOW_PROTOCOL']='file'
    for ref,kind in [('pull','pull'),('merge-requests','-/merge_requests')]:
        subprocess.run(['git','-C',remote,'update-ref','refs/'+ref+'/51/head','HEAD'],check=True)
        g=run('--base','main','--review',address[:-4]+'/'+kind+'/51/diffs')
        assert changes(g)==branch and git('status','--porcelain')==initial
    run('--review','https://git.example.test/group/bad/pull/51',ok=False)
    print('OK · MR and PR local transport, origin mismatch, working tree unchanged')
    (p/'api/bad.py').write_text('def broken(:\n    pass\n',encoding='utf8')
    (p/'api/ambig.py').write_text('def f(): pass\ndef f(): pass\ndef g(): f()\n',encoding='utf8')
    (p/'node_modules').mkdir()
    (p/'node_modules/skip.js').write_text('function no(){}')
    g=run()
    assert any(f['errors'] for f in g['files'] if f['path'].endswith('bad.py'))
    assert not any('node_modules' in f['path'] for f in g['files'])
    assert not any(g['nodes'][e['a']]['name']=='g' for e in g['edges'])
    print('OK · malformed file, ignored dependency, unresolved duplicate names')

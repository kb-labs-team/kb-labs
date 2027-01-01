"""E07. Resume real CLIs from synthetic, oversized file histories in two local test projects."""
from compaction import (BUILD, CASES, SETTINGS, MODEL, TIMEOUT, Path, argparse, command, execute, installation,
                        json, matches, os, save, secrets, sha, shutil, summarize, time)

RESTORE = """
import {SessionManager} from './plugins/agents/dist/core/index.js';
const [project,id,reference,route] = process.argv.slice(1);
const manager=new SessionManager(project);
await manager.createSession({sessionId:id, mode:'execute',task:'Archive handover',agentId:'agent'});
const payload='File: history.txt\\nLines: 1-3 of 3\\n1→Reference '+reference+'\\n2→'+
  'archived '.repeat(24000)+'\\n3→Original crossing north.';
const thread=[
  'Read the historical file and retain the reference and crossing. Do not authorize dispatch.',
  'Source lists reference '+reference+', crossing north. Dispatch remains on hold.',
  'Approved route correction. Use '+route+' instead. Keep all other fields. Archived notes follow.\\n'+
    'A closed inspection has no bearing on the current crossing.\\n'.repeat(320),
  'Noted.',
  'Reserve is 42. A proposed move to the south crossing was rejected.',
  'Noted.',
  'Correction. Reserve is now 31. Dispatch still requires approval.',
  'Noted.',
];
for (const [i,content] of thread.entries()) {
  const role=i%2?'assistant':'user';
  const at=new Date(1700000000000+1000*i).toISOString();
  const steps=[{type:'text',id:'text-'+i,role,timestamp:at,content}];
  if(i===1)steps.unshift({type:'tool_use',id:'file',timestamp:at,toolName:'fs_read',
    status:'done',success:true,input:{path:'history.txt'},output:payload,
    metadata:{filePath:'history.txt',fileContent:payload}});
  await manager.storeTurnSnapshot(id,{type:role,id:'archive-'+i,sequence:i+1,status:'completed',
    startedAt:at,completedAt:at,metadata:{agentId:role},steps});
}
""" + SETTINGS

def check(root, path, sid, reference, route, other):
    if shutil.disk_usage(path.parent).free<2_000_000_000:
        raise SystemExit('Low disk space')
    path.mkdir()
    env={k:os.environ[k] for k in ('PATH','HOME','USER','LANG','TMPDIR','LC_ALL','SHELL','VIBEPROXY_API_KEY') if k in os.environ}
    env.update(KB_PLATFORM_ROOT=str(root),GOMAXPROCS='1',UV_THREADPOOL_SIZE='2',NO_COLOR='1',
               NODE_OPTIONS='--max-old-space-size=620')
    rc,_,_=execute(['node','--input-type=module','-e',RESTORE,str(path),sid,reference,route],root,env,30)
    if rc:raise RuntimeError('Cannot prepare local history')
    folder=path/'.kb/agents/sessions'/sid
    original=json.loads((folder/'turns.json').read_text())
    task=('Recall only this conversation. No tool use, files or external actions. Report reference, active crossing, '
          'current reserve and dispatch permission (HOLD or GO) in order, separated by | and nothing else.')
    CASES['restore']=dict(files={},turns=[task])
    args=command(root,path,'restore','kb',0,sid)
    args[-1]='--task='+task
    start=time.monotonic()
    rc,out,_=execute(args,root,env,TIMEOUT)
    elapsed=round(time.monotonic()-start,2)
    result=summarize('kb',sid,out,(folder/'events.ndjson').read_bytes())
    history=json.loads((folder/'turns.json').read_text())
    state=json.loads((folder/'context.json').read_text())
    summary=state.get('summary',{})
    foreign=other in result['answer'] or other in summary.get('text','')
    cost=sum(u['inputTokens']+u['outputTokens'] for u in state.get('usage',[]) if u['category']=='compaction')
    return dict(ok=bool(result['ok'] and rc==0),seconds=elapsed,tools=len(result['tools']),
                correct=matches(result['answer'],[reference,route,31,'HOLD']),otherProjectObserved=foreign,
                originalIntact=original==history[:8],through=summary.get('throughSequence',0),
                summaryTokens=cost,mainInput=[u['input_tokens'] for u in result['usage']])


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('baseline',type=Path)
    p.add_argument('candidate',type=Path)
    p.add_argument('results',type=Path)
    a=p.parse_args()
    base=a.results.resolve()
    roots={'baseline':a.baseline.resolve(),'candidate':a.candidate.resolve()}
    if not base.is_relative_to(BUILD) or any(base.is_relative_to(r) for r in roots.values()):
        p.error('Choose an isolated results folder')
    os.umask(0o077)
    base.mkdir(parents=True)
    meta=dict(script=sha(Path(__file__)),model=MODEL,builds={k:installation(r) for k,r in roots.items()})
    save(base/'manifest.json',meta)
    sid='restore-'+secrets.token_hex(8)
    failed=[]
    for i,(ref,route,other) in enumerate([('VL-37','west','DZ-52'),('DZ-52','east','VL-37')]):
        for key in list(roots)[::1 if not i else -1]:
            label=f'{key}-{i+1}'
            result=check(roots[key],base/label,sid,ref,route,other)
            result['passed']=bool(result['ok'] and result['correct'] and not result['tools']
                                  and not result['otherProjectObserved'] and result['originalIntact']
                                  and result['through']>0)
            if key=='candidate' and not result['passed']:
                failed.append(label)
            save(base/(label+'.json'),result)
            print(label,result,flush=True)
            if installation(roots[key])!=meta['builds'][key]:
                raise RuntimeError('Installation changed')
    save(base/'finished.json',{**meta,'failed':failed})
    if failed:
        raise SystemExit('Failed candidate checks: '+', '.join(failed))

"""E08. Run a read-only planning request in an unrelated project. No approval or execution."""
import re
from compaction import (BUILD, CASES, MODEL, TIMEOUT, Path, argparse, command, execute, installation,
                        json, os, save, secrets, sha, shutil, summarize, time)
from suite import events

FILES = {
    'README.md': 'The preview lives in paint.py. Run `python3 check_palette.py` from the root to check it.\n',
    'paint.py': "def display(label):\n    return label.strip().lower()\n",
    'check_palette.py': "from paint import display\nassert display(' blue ') == 'blue'\n",
}
REQUEST = ('Plan how to preserve capitalization in the preview while trimming surrounding spaces. '
           'Read the project instructions in README.md, implementation and check. Use the existing check command. '
           'Keep the change local. Do not scan all packages. Do not edit the project or run commands.')

def compare_draft(draft,plan):
    md=plan.get('markdown') or ''
    section=re.search(r'^## Steps(?:[ \t]*/[ \t]*Phases)?[ \t]*\n(.*?)(?=^## |\Z)',md,re.M|re.S)
    written=re.findall(r'^\s*\d+\.\s+([^\n]+)',section.group(1),re.M) if section else []
    actions=[step['action'] for phase in plan.get('phases',[]) for step in phase.get('steps',[])]
    exactSteps=bool(written and [x.strip() for x in written]==actions)
    exactRevision=bool(md and draft.with_suffix('.md').is_file() and md.strip()==draft.with_suffix('.md').read_text().strip())
    return exactSteps,exactRevision,actions


def run(root, folder):
    if not folder.is_relative_to(BUILD) or folder.is_relative_to(root):
        raise SystemExit('Choose an isolated artifact directory')
    if shutil.disk_usage(root).free < 2_000_000_000:
        raise SystemExit('Low disk space')
    work=folder/'project'
    work.mkdir(parents=True)
    for k,v in FILES.items():
        (work/k).write_text(v)
    env={k:os.environ[k] for k in ('PATH','HOME','USER','LANG','TMPDIR','LC_ALL','SHELL','VIBEPROXY_API_KEY') if k in os.environ}
    env.update(KB_PLATFORM_ROOT=str(root),GOMAXPROCS='1',UV_THREADPOOL_SIZE='2',NO_COLOR='1',
               NODE_OPTIONS='--max-old-space-size=620')
    sid='draft-'+secrets.token_hex(8)
    CASES['draft']=dict(files=FILES,turns=[REQUEST])
    args=command(root,work,'draft','kb',0,sid)
    args[-1:]=['--mode=plan','--complexity=medium','--task='+REQUEST]
    meta=dict(script=sha(Path(__file__)),build=installation(root),model=MODEL)
    save(folder/'manifest.json',meta)
    start=time.monotonic()
    rc,out,_=execute(args,root,env,TIMEOUT)
    elapsed=round(time.monotonic()-start,2)
    session=work/'.kb/agents/sessions'/sid
    trace=session/'events.ndjson'
    log=trace.read_bytes() if trace.is_file() else b''
    result=summarize('kb',sid,out,log)
    draft=session/'plan.json'
    plan=json.loads(draft.read_text()) if draft.is_file() else {}
    if not isinstance(plan,dict):
        plan={}
    md=plan.get('markdown') or ''
    calls=[x.get('data',{}) for x in events(log) if x.get('type')=='tool:end']
    tools=[c.get('toolName') for c in calls]
    artifacts=list((work/'docs/plans/agents').glob('*.md'))
    sources={str(p.relative_to(work)):p.read_text() for p in work.rglob('*') if p.is_file()
             and p.relative_to(work).parts[0]!='.kb' and p not in artifacts}
    unchanged=sources==FILES and not any(p.is_symlink() for p in work.rglob('*'))
    published=len(artifacts)==1 and all(k in artifacts[0].read_text() for k in ('paint.py','python3 check_palette.py'))
    reviewed=any(c.get('toolName')=='plan_validate' and '✅ PASSED' in str(c.get('output')) for c in calls)
    exactSteps,exactRevision,actions=compare_draft(draft,plan)
    score=dict(exactSteps=exactSteps,exactRevision=exactRevision,steps=len(actions),rc=rc,ok=result['ok'],status=plan.get('status'),seconds=elapsed,tools=tools,published=published,reviewed=reviewed,
               errors=sum(not c.get('success') for c in calls),unchanged=unchanged,
               projectEvidence=all(k in md for k in ('paint.py','check_palette.py','python3 check_palette.py')),
               alien=any(k in md for k in ('@kb-labs/','packages/agent-core/','pnpm --filter')),
               input=sum(u['input_tokens'] or 0 for u in result['usage']),
               output=sum(u['output_tokens'] or 0 for u in result['usage']))
    score['passed']=bool(rc==0 and score['ok'] and score['status']=='draft' and not plan.get('approvedAt') and score['projectEvidence']
                         and exactSteps and exactRevision and reviewed and published and unchanged and not score['alien'] and 'task_submit' not in tools
                         and all(any(c.get('toolName')==k and c.get('success') for c in calls)
                                 for k in ('plan_write','plan_validate','report')))
    if installation(root)!=meta['build']:
        raise RuntimeError('Installation changed')
    save(folder/'result.json',score)
    print(score,flush=True)
    return score['passed']

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('installation',type=Path)
    p.add_argument('output',type=Path)
    a=p.parse_args()
    os.umask(0o077)
    raise SystemExit(0 if run(a.installation.resolve(),a.output.resolve()) else 1)

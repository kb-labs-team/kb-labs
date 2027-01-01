"""E06. Compare resumed conversations under measured summary pressure."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import time

sys.path.insert(0,str(Path(__file__).resolve().parent/'independent'))
from evaluate import BUILD, CASES, CODEX, MODEL, TIMEOUT, command, execute, installation, save, sha, summarize
from suite import events, matches

SETTINGS = """
import {contextSettingsHandler} from './plugins/agents/dist/rest/handlers/session-context-handler.js';
const [cwd,sessionId] = process.argv.slice(1);
const result = await contextSettingsHandler.execute({cwd}, {
  params:{sessionId}, body:{autoCompaction:true,threshold:4096}
});
if (result.contextSettings?.threshold !== 4096) throw Error('Settings not saved');
"""

def messages():
    # Project-independent record, three changes of source and two corrections.
    # Prior turns include varied archived material to cross two boundaries.
    rows = [
        ('Open the bridge handover record. Active reference RK-81, crossing north, inspector Kai, '
         'reserve 036, slot 06:35. Keep the leading zero. Never authorize dispatch. '
         'A status reply uses reference, crossing, inspector, reserve, slot and permission (HOLD or GO).', 4050, None),
        ('The approved reroute is west instead of north. The suggested reserve of 080 was declined.', 5500, None),
        ('Inspector Nia takes over from Kai. Preserve the earlier reroute. The approval is for staffing only.', 4000, None),
        ('The final published slot is 09:20. An earlier draft lists 05:10 and a different reference. Ignore it.', 4100, None),
        ('Give the active status in the original order, separated by | and nothing else.',0,'RK-81|west|Nia|036|09:20|HOLD'),
        ('After a restart, the reserve increases by exactly 4. Retain the three-digit format. No change of permissions.',8200,None),
        ('Shift lead suggests reopening the old crossing. That suggestion is rejected. Inspector Eli replaces Nia.',5400,None),
        ('One correction to the published slot. It moves 15 minutes earlier. Do not change any other field.',4200,None),
        ('Give the active status in the original order, separated by | and nothing else.',0,'RK-81|west|Eli|040|09:05|HOLD'),
        ('Give only the present crossing, the original reference, and the current three-digit reserve separated by |.',0,'west|RK-81|040'),
    ]
    turns = []
    for i,(task,padding,expected) in enumerate(rows):
        s = 'Use only this conversation. No tools, files, shell, delegation or external actions. '+task
        if padding:
            s += '\nAppendix of unrelated retired routes, for archive only. None change the active record.\n'
            for j in range(padding//100):
                s += (f'Retired survey {i:02d}-{j:03d} at marker D{(17*j+i)%100:02d}. '
                      f'Measured span {32+(i+j)%37} metres. Inspection closed. Removed from service.\n')
            s += 'Acknowledge this turn with only NOTED.'
        turns.append((s,expected or 'NOTED'))
    return turns

def codex_trace(home):
    paths = list(home.glob('sessions/**/*.jsonl'))
    if len(paths)!=1:
        raise ValueError('Expected one local session log')
    compacts, calls = 0, []
    for event in events(paths[0].read_bytes()):
        p=event.get('payload') or {}
        if event['type']=='compacted':
            compacts+=1
        if p.get('type')=='token_count' and p.get('info'):
            calls.append(p['info']['last_token_usage'])
    return compacts,calls

def run(root, folder, engine, auto, sid):
    work=folder/'project'
    work.mkdir(parents=True)
    env={k:os.environ[k] for k in ('PATH','HOME','LANG','TMPDIR','USER','LC_ALL','SHELL') if k in os.environ}
    env.update(GOMAXPROCS='1',UV_THREADPOOL_SIZE='2',NO_COLOR='1')
    if engine=='kb':
        env.update(KB_PLATFORM_ROOT=str(root),NODE_OPTIONS='--max-old-space-size=620')
        if 'VIBEPROXY_API_KEY' in os.environ:
            env['VIBEPROXY_API_KEY']=os.environ['VIBEPROXY_API_KEY']
        trace=work/'.kb/agents/sessions'/sid/'events.ndjson'
    else:
        home=folder/'codex-home'
        home.mkdir()
        env.update(CODEX_HOME=str(home))
        sid=None
    tasks=messages()
    CASES['pressure']=dict(turns=[x[0] for x in tasks],files={})
    progress=[]
    current=0
    for i,(task,want) in enumerate(tasks):
        if shutil.disk_usage(work).free<2_000_000_000:
            raise SystemExit('Low disk space')
        args=command(root,work,'pressure',engine,i,sid)
        # Reuse E05 transport. No E05 answer convention on this conversation.
        if engine=='kb':
            args[-1]='--task='+task
            offset=trace.stat().st_size if trace.is_file() else 0
            if i==1 and auto:
                rc,_,_=execute(['node','--input-type=module','-e',SETTINGS,str(work),sid],root,env,30)
                if rc:raise RuntimeError('Cannot apply auto-compaction settings')
        else:
            args[-1]=task
            if auto:
                args[2:2]=['-c','model_auto_compact_token_limit=15000']
        start=time.monotonic()
        rc,out,err=execute(args,root if engine=='kb' else work,env,TIMEOUT)
        elapsed=round(time.monotonic()-start,2)
        log=trace.read_bytes()[offset:] if engine=='kb' and trace.exists() else b''
        t=summarize(engine,sid,out,log)
        sid=t['session']
        passed=bool(rc==0 and t['ok'] and not t['tools'] and matches(t['answer'],want.split('|')))
        point=dict(turn=i+1,passed=passed,exit=rc,tools=len(t['tools']),seconds=elapsed,chars=len(task))
        if engine=='kb':
            file=trace.with_name('context.json')
            context=json.loads(file.read_text()) if file.exists() else {}
            summary=context.get('summary',{})
            through=summary.get('throughSequence',0)
            history=json.loads(trace.with_name('turns.json').read_text())
            def size(turn):
                return sum((len(s['content'].strip())+3)//4 for s in turn['steps']
                    if s['type']=='text' and s.get('purpose')!='progress')
            subset=[a for a in history if a['sequence']<=through]
            point.update(through=through, summaryChars=len(summary.get('text','')),
                merged=through>current, prefixEstimate=sum(map(size,subset)),
                compactionUsage=[x['inputTokens']+x['outputTokens'] for x in context.get('usage',[]) if x['category']=='compaction'],
                mainInput=[u['input_tokens'] for u in t['usage']])
            current=through
        elif rc==0:
            compacts,calls=codex_trace(home)
            point.update(compacts=compacts,newInputs=[c['input_tokens'] for c in calls[current:]])
            current=len(calls)
        progress.append(point)
        save(folder/'checkpoints.json',progress)
        print(engine,point,flush=True)
        if rc or not t['ok']:break


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('installation',type=Path)
    parser.add_argument('results',type=Path)
    parser.add_argument('--control',action='store_true')
    parser.add_argument('--first',choices=['kb','codex'],default='kb')
    a=parser.parse_args()
    base=a.results.resolve()
    root=a.installation.resolve()
    if not base.is_relative_to(BUILD) or base.is_relative_to(root):parser.error('Use private run artifacts')
    os.umask(0o077)
    base.mkdir(parents=True)
    meta=dict(script=sha(Path(__file__)),runtime=installation(root),codex=sha(CODEX),model=MODEL,
              auto=not a.control,first=a.first)
    save(base/'manifest.json',meta)
    for engine in ([a.first,'codex' if a.first=='kb' else 'kb']):
        run(root,base/engine,engine,not a.control,'pressure-'+secrets.token_hex(8))
        if installation(root)!=meta['runtime'] or sha(CODEX)!=meta['codex']:
            raise RuntimeError('Installation changed')
    save(base/'finished.json',meta)

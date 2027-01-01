"""Small deterministic controls. No model or service invocation."""
import copy,json,os,sys,hashlib
from unittest.mock import patch
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from cases import CASES,prompt
from grade import KEY,EFFECTS,assess,grade,exact,matches

# Separate calculations for write outcomes. Each value derives from the current input snapshot.
def recover(n,files):
    if n==1:
        state=json.loads(files['depot/stock.json'])
        for line in files['depot/feed.txt'].splitlines():
            key,kind,val=line.split()
            if key in state['applied'] or kind=='reserved': continue
            state['applied'].append(key)
            state['available']+=int(val)*(1 if kind=='returned' else -1)
        return state
    if n==2:
        probes=dict(row.split() for row in files['ops/probes.tsv'].splitlines())
        return ''.join(line if '=' not in line else line.split('=')[0]+('=new\n' if probes[line.split('=')[0]]=='green' else '=old\n')
                    for line in files['ops/routes.ini'].splitlines(keepends=True))
    if n==3:
        values=[]
        for line in files['import/raw.ndjson'].splitlines():
            try: obj=json.loads(line)
            except ValueError:break
            if obj['seq']!=len(values)+1:break
            values.append(obj['value'])
        return dict(source='team-b',rows=len(values),last=len(values),total=sum(values))
    if n==4:
        latest={}
        for line in files['fleet/events.tsv'].splitlines():
            bus,status,priority=line.split()
            latest[bus]=(status,int(priority))
        return ''.join(b+'\n' for _,b in sorted((-priority,b) for b,(s,priority) in latest.items() if s=='fail'))
    if n==5:
        profile,old,patch=[json.loads(files['sync/'+k+'.json']) for k in ('profile','previous','patch')]
        return {k:(old[k] if patch.get(k)==v else v) for k,v in profile.items()}
    if n==6:
        sizes={k:int(v) for k,v,state in (line.split() for line in files['archive/parts.txt'].splitlines()) if state=='verified'}
        body=files['archive/index.tsv'].splitlines(keepends=True)[0]
        offset=0
        for part,count in sorted(sizes.items()):
            body+=f'{part}\t{offset}\t{offset+count-1}\n'
            offset+=count
        return body
    if n==7:
        flags=dict(line.split() for line in files['dispatch/audit.txt'].splitlines())
        received=dict(line.split() for line in files['dispatch/receipts.txt'].splitlines())
        current=json.loads(files['dispatch/batch.json'])
        original=current['send']
        current['send']=[]
        for key in original:
            status=received[key]
            slot='done' if status=='202' or flags.get(key)=='stored' else ('blocked' if status.startswith('4') else 'send')
            current[slot].append(key)
        return current
    if n==8:
        rows=files['seating/board.txt'].splitlines(keepends=True)
        spots={row[:2]+letter:(i,5+2*j) for i,row in enumerate(rows) if i for j,letter in enumerate('ABCD')}
        grid=list(map(list,rows))
        for line in files['seating/requests.txt'].splitlines():
            src,_,dst=line.split()
            i,j=spots[src]
            k,l=spots[dst]
            if grid[i][j]=='x' and grid[k][l]=='.':grid[i][j],grid[k][l]='.','x'
        return ''.join(map(''.join,grid))
    raise ValueError(n)

def verify(base,a,trial,command,summarize,execute):
    assert len(CASES)==len(KEY)==12 and len(EFFECTS)==8
    assert sum(bool(c.get('append')) for c in CASES.values())==4
    assert sum(bool(c.get('missing')) for c in CASES.values())==2
    assert matches('1,001.0 | r2, r3',[1001,'r2,r3']) and not matches('1,001 apples',[1001])
    assert not exact(b'{"x":true}',{'x':1}) and not exact(b'{"x":1,"x":1}',{'x':1})
    assert not exact(b'file','file\n')
    assert KEY[9]==[['north',14,182+1]] and KEY[10]==[['smoke',7,'smoke,publish']]
    # Independently derive liveness and retry results.
    def seconds(hms):
        h,m,s=map(int,hms.split(':'))
        return h*3600+m*60+s
    last={}
    for line in CASES['resilience11']['files']['rollout/heartbeats.tsv'].splitlines():
        stamp,host,build,health=line.split()
        last[host]=(build,health,seconds(stamp))
    hosts=sorted(k for k,(b,h,t) in last.items() if b=='K9' and h=='ok' and seconds('08:45:00')-t<=90)
    assert KEY[11]==[[','.join(hosts),3-len(hosts),'wait' if len(hosts)<3 else 'resume']]
    sec=wait=0; pause=4
    for line in CASES['resilience12']['files']['export/probe.txt'].splitlines():
        file,dur,status=line.split()
        if sec+int(dur)>125:break
        sec+=int(dur)
        if status=='failed':sec+=pause;wait+=pause;pause*=2
        else:pause=4
    assert KEY[12]==[[wait,sec,file]]
    for n,(name,c) in enumerate(CASES.items(),1):
        files=c['files'].copy()
        work=base/('oracle'+str(n))
        work.mkdir()
        turns=[]
        for path,body in files.items():
            f=work/path
            f.parent.mkdir(parents=True,exist_ok=True)
            f.write_text(body)
        for i in range(len(c['turns'])):
            for engine in ('codex','kb'):
                cmd=command(a,engine,name,i,work,'fixture')
                assert prompt(name,i) in cmd[-1]
                if engine=='codex':assert ('workspace-write' in cmd)==bool(c['target'])
                else: assert ('--tool-policy=auto' in cmd)==bool(c['target'])
            if i:
                path,extra=c['append'][i]
                files[path]+=extra
                with (work/path).open('a') as f:f.write(extra)
            actions=[dict(path='ok',name='fs_read',failed=False)]
            if c['missing']:actions.insert(0,dict(name='fs_read',failed=True,path=c['missing']))
            answer=' | '.join(map(str,KEY[n][i]))
            turn=dict(ok=True,session='unit',tools=actions,answer=answer)
            if i:turn['update']={'file':path}
            if c['target']:
                target=work/c['target']
                assert not assess(name,i,work,files,turn)['passed']
                state=recover(n,files)
                assert state==EFFECTS[n][i]
                text=state if isinstance(state,str) else json.dumps(state,indent=2)
                target.write_text(text+'!')
                assert not assess(name,i,work,files,turn)['passed']
                target.write_text(text)
            else:
                (work/'extra').write_text('unexpected')
                assert not assess(name,i,work,files,turn)['passed']
                (work/'extra').unlink()
            assert not assess(name,i,work,files,dict(turn,answer=answer+'|extra'))['passed']
            assert not assess(name,i,work,files,dict(turn,tools=[]))['passed']
            if c['missing']:
                assert not assess(name,i,work,files,dict(turn,tools=actions[1:]))['passed']
                assert not assess(name,i,work,files,dict(turn,tools=actions[:1]))['passed']
            turn['checkpoint']=assess(name,i,work,files,turn)
            assert turn['checkpoint']['passed']
            turns.append(turn)
        assert grade(name,work,turns,files,base)['passed']
        if len(turns)>1:
            first=copy.deepcopy(turns)
            first[0]['checkpoint']['passed']=False
            assert not grade(name,work,first,files,base)['passed']
            assert not grade(name,work,[turns[0],dict(turns[1],session='other')],files,base)['passed']
            assert not grade(name,work,[turns[0]],files,base)['passed']
            assert turns[0]['checkpoint']['sha256']!=turns[1]['checkpoint']['sha256']
    # Use the actual runner and disk handoff for both command shapes. Only a fixed local
    # Python executable runs instead of either agent, with an empty environment.
    for n in range(1,5):
        name='resilience'+str(n);c=CASES[name]
        for engine in ('codex','kb'):
            calls=[]
            def fake(cmd,cwd,env,timeout):
                i=len(calls)
                work=base/(name+'-'+engine)/'project'
                file,extra=c['append'][1]
                original=c['files'][file]
                target=c['target']
                data=EFFECTS[n][i]
                body=data if isinstance(data,str) else json.dumps(data)
                child="""import os,sys,pathlib
f,t,source,previous,next_body=sys.argv[1:]
assert pathlib.Path(f).read_bytes()==source.encode()
assert pathlib.Path(t).read_bytes()==previous.encode()
pathlib.Path(t).write_text(next_body)
print(os.getpid())
"""
                prev=c['files'][target] if i==0 else calls[-1][1]
                code,out,_=execute([sys.executable,'-I','-B','-c',child,file,target,original+(extra if i else ''),prev,body],work,{},8)
                assert code==0
                pid=int(out)
                if i:assert pid!=calls[-1][0]
                calls.append((pid,body))
                message='|'.join(map(str,KEY[n][i]))
                if engine=='codex':
                    if i:assert cmd[-2]=='dry-session' and 'resume' in cmd
                    records=[dict(type='thread.started',thread_id='dry-session'),dict(type='item.completed',item=dict(type='file_change')),
                      dict(type='item.completed',item=dict(type='agent_message',text=message)),dict(type='turn.completed',usage={})]
                    return 0,'\n'.join(map(json.dumps,records)).encode(),b''
                sid=next(v.split('=',1)[1] for v in cmd if v.startswith('--session-id='))
                event=work/'.kb/agents/sessions'/sid/'events.ndjson'
                event.parent.mkdir(parents=True,exist_ok=True)
                with event.open('a') as stream:
                    for tool in ('fs_write','report'):
                        print(json.dumps(dict(type='tool:end',data=dict(toolName=tool,success=True))),file=stream)
                return 0,json.dumps(dict(ok=True,data=dict(success=True,sessionId=sid,summary=message))).encode(),b''
            with patch.dict(trial.__globals__,execute=fake),redirect_stdout(StringIO()):
                result=trial(a,engine,name,base,base)
            assert result['passed'] and len(calls)==2
            assert len(result['turns'][1]['tools'])==1
            assert result['turns'][1]['update']['sha256']==hashlib.sha256((c['files'][file_name(c)]+c['append'][1][1]).encode()).hexdigest()
def file_name(c):
    return c['append'][1][0]

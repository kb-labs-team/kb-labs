"""Sequential paired diagnostic. All output stays in recovery/runs/<label>."""
import argparse, hashlib, json, os, re, secrets, signal, subprocess, sys, time
from pathlib import Path
import tempfile,shutil
sys.dont_write_bytecode = True
from cases import CASES, prompt
from grade import grade, assess

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
MODEL = 'gpt-6-luna'

def save(path, data):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data,indent=2,ensure_ascii=False)+'\n')
    tmp.replace(path)

def parse():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--label')
    p.add_argument('--repeat',type=int,choices=[1,2,3])
    p.add_argument('--dry-run',action='store_true')
    p.add_argument('--cli',type=Path,default=REPO/'cli/bin/dist/bin.js')
    p.add_argument('--kb-cwd',type=Path,default=REPO)
    p.add_argument('--kb-env',action='append',default=[])
    p.add_argument('--kb-require',type=Path)
    p.add_argument('--engine',choices=['both','codex','kb'],default='both')
    p.add_argument('--tasks',default=','.join(CASES))
    p.add_argument('--timeout',type=int,default=180)
    p.add_argument('--effort',choices=['low','medium','high'],default='high')
    p.add_argument('--proxy-url',default='http://127.0.0.1:8317/v1')
    p.add_argument('--proxy-key-env')
    p.add_argument('--codex',default='codex')
    a = p.parse_args()
    a.tasks = a.tasks.split(',')
    if len(set(a.tasks))!=len(a.tasks) or not set(a.tasks)<=CASES.keys(): p.error('Unknown or repeated task')
    if not a.dry_run and not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9._-]*',a.label or ''): p.error('Provide a fresh --label')
    if a.timeout<1: p.error('Timeout must be positive')
    if not re.fullmatch(r'http://(?:localhost|127\.0\.0\.1):[0-9]+/v1',a.proxy_url): p.error('Expected loopback URL ending in /v1')
    if a.proxy_key_env and not re.fullmatch('[A-Za-z_][A-Za-z0-9_]*',a.proxy_key_env): p.error('Use an environment variable name')
    if any(not re.match(r'^[A-Za-z_][A-Za-z0-9_]*=',s) for s in a.kb_env): p.error('Use --kb-env NAME=VALUE')
    a.cli=a.cli.resolve()
    a.kb_cwd=a.kb_cwd.resolve()
    return a

def command(a,engine,name,idx,work,sid):
    task=prompt(name,idx)
    writable=bool(CASES[name].get('target'))
    if engine=='kb':
        return ['node',str(a.cli),'agent','run',*(['--verify-go=.:.'] if CASES[name].get('go') else []),'--tier=small','--reasoning-effort='+a.effort,
                '--tool-policy='+('auto' if writable else 'ask'),'--working-dir='+str(work),
                '--session-id='+sid,'--timeout='+str(a.timeout),'--json','--task='+task]
    provider='model_providers.vibe={name="VibeProxy",base_url="'+a.proxy_url+'",wire_api="responses"'
    if a.proxy_key_env: provider+=',env_key="'+a.proxy_key_env+'"'
    cmd=[a.codex,'exec','-s','workspace-write' if writable else 'read-only',
         '--web-search','disabled','-c','project_doc_max_bytes=0','-c','model_provider="vibe"',
         '-c',provider+'}','-c','model_reasoning_effort="'+a.effort+'"']
    if idx: cmd+=['resume']
    else: cmd+=['--no-read-memories']
    cmd+=['--ignore-user-config','--skip-git-repo-check','--json','-m',MODEL]
    if idx: cmd+=[sid]
    return cmd+[task]

def execute(cmd,cwd,env,timeout):
    proc = subprocess.Popen(cmd,cwd=cwd,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,start_new_session=True)
    try:
        out,err=proc.communicate(timeout=timeout)
        return proc.returncode,out,err
    except BaseException as ex:
        for sig in (signal.SIGTERM,signal.SIGKILL):
            try: os.killpg(proc.pid,sig)
            except ProcessLookupError: pass
            try:
                out,err=proc.communicate(timeout=3)
                break
            except subprocess.TimeoutExpired: continue
        else:
            proc.wait(timeout=2)
            out,err=b'',b''
        if not isinstance(ex,subprocess.TimeoutExpired): raise
        return 'timeout',out,err

def events(data):
    for line in data.splitlines():
        try: d=json.loads(line)
        except (ValueError,UnicodeError): continue
        if isinstance(d,dict): yield d

def diagnostic(value):
    """Keep only fixed error vocabulary. No raw content, paths or opaque identifiers."""
    words=set(('agent action all approval approved authorization bad blocked budget cancelled canceled cannot capacity changed check code command completion configuration connection context could denied did disabled does empty end exceeded execute execution expected failed failure file final finish found gateway generic incomplete input insufficient internal invalid iteration iterations limit local max maximum message missing model network no not null of on out output package permission policy provider quota rate report request required response retry run runtime sandbox server service session size status stopped stream summary syntax task terminal test tests the time timed timeout to tool tools transport unable unavailable unknown unsupported usage verification verify was without workflow write wrong').split())
    phrases=[]
    for token in re.findall('[a-zA-Z]+|[0-9]+',str(value).lower()[:3000]):
        if token in words or token in ('400','401','403','404','408','409','413','422','429','500','502','503','504'):phrases.append(token)
        elif not phrases or phrases[-1]!='…':phrases.append('…')
    return ' '.join(phrases[:45]).strip(' …') or 'no classified terminal detail'

def safe(text):
    text=str(text or '')
    text=re.sub(r'(?i)\b(?:token|bearer|password|api[-_]?key|secret|authorization)\b[^\n]*','[redacted]',text)
    text=re.sub(r'[A-Za-z0-9_+=-]{32,}', '[redacted]',text)
    text=re.sub(r'(?i)https?://\S+|/Users/\S+', '[redacted]',text)
    return text[:6000]

def summarize(engine,sid,stdout,log):
    answer=''; usage=[]; actions=[]; ok=False; models=[]; pending={}
    reason=''; reports=0; verification=None
    def add(tool,path,failed,verified=False):
        nonlocal reports
        if tool=='report':
            reports+=1
            return
        # Retain a path relative to the fixture even when the CLI supplied an absolute path.
        relative=str(path or '').split('/project/')[-1]
        actions.append(dict(name=safe(tool),path=safe(relative)[:500],failed=failed,verified=verified))
    if engine=='codex':
        for e in events(stdout):
            kind=e.get('type')
            if kind=='thread.started':
                thread=e.get('thread_id')
                if sid and sid!=thread: raise ValueError('thread mismatch')
                sid=thread
            if kind=='turn.completed':
                ok=True
                usage.append(e.get('usage',{}))
            if kind in ('error','turn.failed'):
                reason=e.get('error') or e.get('message')
                if kind=='turn.failed':ok=False
            if kind=='item.completed':
                item=e.get('item',{})
                category=item.get('type','')
                if category=='agent_message': answer=item.get('text','')
                elif category in ('command_execution','file_change','report') or category.endswith(('_tool_call','_search')):
                    tool=item.get('tool') or item.get('name') or category
                    cmd=item.get('command') or ''
                    args=item.get('arguments') or {}
                    path=cmd or (args.get('path') if isinstance(args,dict) else '')
                    checked=item.get('exit_code')==0 and bool(re.search(r'\bgo\s+test\b',cmd)) and bool(re.search(r'(?m)^ok\s+example\.invalid/lab\s+',item.get('aggregated_output',''))) and '[no tests to run]' not in item.get('aggregated_output','')
                    add(tool,path,item.get('exit_code') not in [None,0] or item.get('status')=='failed',checked)
    else:
        try: response=json.loads(stdout)
        except ValueError: response={}
        data=response.get('data') or {}
        ok=response.get('ok') and data.get('success') and data.get('sessionId')==sid
        answer=data.get('summary','')
        err=response.get('error') or {}
        reason=err.get('message') if isinstance(err,dict) else str(err)
        for e in events(log):
            d=e.get('data') or {}
            kind=e.get('type')
            if kind=='agent:end':
                cv=d.get('changeVerification')
                if isinstance(cv,dict):
                    status=cv.get('status')
                    if status=='unverified':
                        verification={'status':status}
                    elif status in ('pending','passed','failed') and isinstance(cv.get('tool'),str):
                        verification={'status':status,'tool':safe(cv['tool'])}
            if kind=='agent:end' and not d.get('success'):
                reason=reason or d.get('summary') or d.get('stopReason')
            if kind=='llm:end':
                models.append(safe(d.get('model')))
                usage.append(dict(input_tokens=d.get('promptTokens'),cached_input_tokens=d.get('cachedTokens'),output_tokens=d.get('completionTokens')))
            if kind=='tool:start':
                args=d.get('input') or {}
                k=d.get('toolName')
                pending.setdefault(k,[]).append(str(args.get('path') or args.get('filePath') or args.get('command') or ''))
            if kind=='tool:end':
                k=d.get('toolName')
                checked=k=='verify_go' and bool(d.get('success')) and (d.get('metadata') or {}).get('passedTests',0)>0
                add(k,(pending.get(k) or ['']).pop(0),not d.get('success'),checked)
        for k,paths in pending.items():
            for path in paths:add(k,path,True)
    result=dict(ok=bool(ok and answer and sid),session=sid,answer=safe(answer),tools=actions,usage=usage,models=models,reports=reports,changeVerification=verification)
    if not result['ok']:result['terminalSummary']=diagnostic(reason or answer)
    return result

def trial(a,engine,name,base,cache):
    folder=base/(name+'-'+engine)
    work=folder/'project'
    work.mkdir(parents=True)
    files=CASES[name]['files'].copy()
    for file,body in files.items():
        p=work/file
        p.parent.mkdir(parents=True,exist_ok=True)
        p.write_text(body)
    env={k:os.environ[k] for k in ['PATH','HOME','LANG','LC_ALL','USER','TMPDIR','SHELL'] if k in os.environ}
    env.update(GOPROXY='off',GOMAXPROCS='2',GOTOOLCHAIN='local',OMP_NUM_THREADS='1',UV_THREADPOOL_SIZE='2',
               npm_config_offline='true',NO_COLOR='1')
    sid=None
    if engine=='codex':
        home=folder/'codex-home'
        home.mkdir()
        env.update(CODEX_HOME=str(home))
        if a.proxy_key_env: env[a.proxy_key_env]=os.environ[a.proxy_key_env]
    else:
        env.update(dict(s.split('=',1) for s in a.kb_env))
        if 'VIBEPROXY_API_KEY' in os.environ: env['VIBEPROXY_API_KEY']=os.environ['VIBEPROXY_API_KEY']
        if a.kb_require: env['NODE_OPTIONS']=env.get('NODE_OPTIONS','')+' --require='+json.dumps(str(a.kb_require.resolve()))
        sid='eval-'+secrets.token_hex(8)
        eventfile=work/'.kb/agents/sessions'/sid/'events.ndjson'
    turns=[]
    for idx in range(len(CASES[name]['turns'])):
        update=CASES[name].get('append',{}).get(idx)
        if update:
            file,extra=update
            p=work/file
            if p.is_symlink() or p.resolve()!=p or p.stat().st_nlink!=1 or p.read_bytes()!=files[file].encode(): break
            with p.open('a') as f: f.write(extra)
            files[file]+=extra
        cmd=command(a,engine,name,idx,work,sid)
        offset=eventfile.stat().st_size if engine=='kb' and eventfile.is_file() else 0
        start=time.monotonic()
        rc,out,err=execute(cmd,work if engine=='codex' else a.kb_cwd,env,a.timeout)
        elapsed=round(time.monotonic()-start,3)
        log=b''
        if engine=='kb' and eventfile.is_file():
            with eventfile.open('rb') as f:
                f.seek(offset)
                log=f.read()
        turn=summarize(engine,sid,out,log)
        sid=turn['session']
        turn.update(exit=rc,seconds=elapsed,ok=turn['ok'] and rc==0,
                    stderrBytes=len(err),stderrHash=hashlib.sha256(err).hexdigest())
        if not turn['ok']:
            if rc=='timeout': turn['terminalSummary']='external timeout'
            elif turn.get('terminalSummary') in (None,'no classified terminal detail'):
                turn['terminalSummary']=diagnostic(err.decode(errors='replace')[-1600:])
            turn['answer']=''
        turn['checkpoint']=assess(name,idx,work,files,turn)
        if update:
            turn['update']={'file':file,'sha256':hashlib.sha256(files[file].encode()).hexdigest()}
        turns.append(turn)
        save(folder/'turns.json',turns)
        print(name,engine,idx+1,rc,elapsed,flush=True)
        if not turn['ok']: break
    result=dict(name=name,engine=engine,turns=turns,**grade(name,work,turns,files,cache))
    if CASES[name].get('go') and (work/'.gocache').is_dir() and not (work/'.gocache').is_symlink():
        shutil.rmtree(work/'.gocache')
    return result

def run_round(a,suite,r,cache):
    base=HERE/'runs'/a.label/('r'+str(r))
    base.mkdir(parents=True,exist_ok=False)
    save(base/'manifest.json',dict(suite=suite,tasks=a.tasks,engine=a.engine,model=MODEL,effort=a.effort,
         timeout=a.timeout,cli=str(a.cli),kbCwd=str(a.kb_cwd),proxy=a.proxy_url,repeat=r,
         runner='recovery-v1',order='paired-alternating',
         fixtureDigests={n:hashlib.sha256(json.dumps(CASES[n],sort_keys=True).encode()).hexdigest() for n in a.tasks},
         prompts={n:[prompt(n,i) for i in range(len(CASES[n]['turns']))] for n in a.tasks}))
    results=[]
    for name in a.tasks:
        i=list(CASES).index(name)
        engines=(['kb','codex'] if (i+r)%2==0 else ['codex','kb']) if a.engine=='both' else [a.engine]
        for engine in engines:
            try: result=trial(a,engine,name,base,cache)
            except Exception as e:
                result=dict(name=name,engine=engine,passed=False,error=type(e).__name__)
            results.append(result)
            save(base/'results.json',results)
            print('r'+str(r),name,engine,'PASS' if result['passed'] else 'FAIL',result.get('error',''),flush=True)

def main():
    a=parse()
    digest=hashlib.sha256()
    for file in ('cases.py','grade.py','run.py','verify.py','protocol.txt'):
        digest.update(file.encode()+b'\0'+(HERE/file).read_bytes()+b'\0')
    suite=digest.hexdigest()
    frozen=HERE/'suite.sha256'
    if frozen.exists() and frozen.read_text().strip()!=suite: raise SystemExit('Suite hash mismatch')
    if not frozen.exists() and not a.dry_run: raise SystemExit('No frozen hash')
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir=HERE) as tmp:
        if a.dry_run:
            from verify import verify
            verify(Path(tmp),a,trial,command,summarize,execute)
            print('dry-run',suite,len(a.tasks),'tasks',sum(len(CASES[n]['turns']) for n in a.tasks),'turns per engine per repeat')
            return
        for r in ([a.repeat] if a.repeat else [1,2,3]): run_round(a,suite,r,Path(tmp))
if __name__=='__main__': main()

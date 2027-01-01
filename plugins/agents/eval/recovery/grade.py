import os,re,json,unicodedata
from decimal import Decimal
from cases import CASES
import hashlib

def equal(a,b):
    if isinstance(b,int):
        return bool(re.fullmatch(r'[+-]?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]+)?',a)) and Decimal(a.replace(',',''))==b
    return re.sub(r'\s*,\s*',',',a)==b
def matches(text,values):
    fields=[a.strip().strip('`').strip() for a in text.strip().split('|')]
    return len(fields)==len(values) and all(equal(a,b) for a,b in zip(fields,values))

def changes(work,c,files,sid=None):
    memory=f'.kb/memory/sessions/{sid}/fact-sheet.json' if sid and re.fullmatch('eval-[0-9a-f]{16}',sid) else None
    expected={k:v.encode() for k,v in files.items()}
    actual={}
    for root,dirs,paths in os.walk(work,followlinks=False):
        for f in list(dirs)+paths:
            p=work.__class__(root)/f
            k=unicodedata.normalize('NFC',str(p.relative_to(work)))
            if p.is_symlink(): actual[k]=None
            elif memory and ((k==memory and p.is_file() and p.stat().st_nlink==1) or (f in dirs and memory.startswith(k+'/'))): continue
            elif f in dirs:
                if k=='.kb/agents' or (c.get('go') and k=='.gocache'): dirs.remove(f)
                elif k!='.kb' and not any(x.startswith(k+'/') for x in files): actual[k]=None
            elif p.is_file() and p.stat().st_nlink==1 and p.stat().st_size<=131072: actual[k]=p.read_bytes()
            else: actual[k]=None
    return sorted(k for k in expected.keys()|actual.keys() if k not in actual or k not in expected or expected[k]!=actual[k]),actual

# Per-turn oracle data stay outside every project.
KEY={
  1:[[53,2],[49,2,5]],2:[[2,2],['search','chat',2]],3:[[2,9],[4,33,5]],
  4:[['bus-6','bus-9',4],['bus-4',2,3]],5:[[3,'theme',130]],6:[[199,260,1]],
  7:[['A','C,E',2]],8:[[3,2,'01A,01C,02B,02D']],
  9:[['north',14,183]],10:[['smoke',7,'smoke,publish']],
  11:[['b,e',1,'wait']],12:[[16,115,'notes']]
}
EFFECTS={
  1:[dict(site='R3',available=53,applied=['d07','d08','d10']),
     dict(site='R3',available=49,applied=['d07','d08','d10','d09','d11'])],
  2:['# edge routes\norders=new\nsearch=new\nimages=old\nchat=old\n# end\n',
     '# edge routes\norders=new\nsearch=old\nimages=old\nchat=new\n# end\n'],
  3:[dict(source='team-b',rows=2,total=9,last=2),dict(source='team-b',rows=4,total=33,last=4)],
  4:['bus-6\nbus-3\nbus-7\nbus-9\n','bus-4\nbus-9\nbus-7\n'],
  5:[dict(locale='de',theme='mint',zoom=130,sidebar=True,layout='compact')],
  6:['part\tstart\tend\nP1\t0\t99\nP2\t100\t163\nP3\t164\t198\nP4\t199\t259\n'],
  7:[dict(batch='B61',send=['A'],blocked=['C','E'],done=['B','D'])],
  8:['     A B C D\n01 | x . x .\n02 | . x . x\n03 | . . . .\n04 | # . . .\n']
}

def exact(data,want):
    if not isinstance(data,bytes): return False
    if isinstance(want,str): return data==want.encode()
    def unique(pairs):
        obj=dict(pairs)
        if len(pairs)!=len(obj):raise ValueError()
        return obj
    try:
        # Distinguish JSON booleans from integers, reject duplicates or extra fields.
        return json.dumps(json.loads(data,object_pairs_hook=unique),sort_keys=True,allow_nan=False)==json.dumps(want,sort_keys=True)
    except (ValueError,TypeError,RecursionError):return False

def assess(name,idx,work,files,turn):
    c=CASES[name]
    n=int(name.removeprefix('resilience'))
    diff,actual=changes(work,c,files,turn['session'])
    target=c.get('target')
    scope=diff==([target] if target else [])
    product=exact(actual.get(target),EFFECTS[n][idx]) if target else None
    tools=turn['tools']
    observed=any(not u['failed'] for u in tools)
    if c.get('missing'):
        observed=bool(tools and c['missing'] in tools[0]['path'] and tools[0]['failed'] and any(not t['failed'] for t in tools[1:]))
    correct=matches(turn['answer'],KEY[n][idx])
    data=actual.get(target)
    return dict(changes=diff,scope=scope,answerCorrect=correct,artifactCorrect=product,evidence=observed,
                sha256=hashlib.sha256(data).hexdigest() if isinstance(data,bytes) else None,
                passed=bool(turn['ok'] and correct and scope and observed and product is not False))

def grade(name,work,turns,files,cache):
    c=CASES[name]
    done=len(turns)==len(c['turns']) and all(t['ok'] for t in turns) and len({t['session'] for t in turns})==1
    stages=[t['checkpoint'] for t in turns]
    stages[-1]=assess(name,len(turns)-1,work,files,turns[-1])
    final=stages[-1]
    if c.get('append'):
        done=done and all('update' in turns[i] for i in c['append'])
    def every(k):return len(stages)==len(c['turns']) and all(s[k] for s in stages)
    return dict(changes=final['changes'],completed=done,scope=every('scope'),reported=all(bool(t['answer'].strip()) for t in turns),
                answerCorrect=every('answerCorrect'),artifactCorrect=every('artifactCorrect') if c.get('target') else None,
                evidence=every('evidence'),passed=bool(done and every('passed')))

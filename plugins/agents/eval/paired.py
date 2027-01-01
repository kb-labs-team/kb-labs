"""E05 paired statistics. Never publish model output or session identifiers."""
from pathlib import Path
import argparse
import hashlib
import json
import random
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / 'independent'))
from evaluate import CASES, FAMILIES, MODEL, PROXY, TIMEOUT, suite_digest
from results import ENGINES, ROUNDS, quantile, summarize


def read(folder):
    meta = json.loads((folder/'manifest.json').read_text())
    finished = folder/'finished.json'
    digest = suite_digest()
    fixtures = {n:hashlib.sha256(json.dumps(c,sort_keys=True).encode()).hexdigest() for n,c in CASES.items()}
    for key,expected in dict(suite=digest, model=MODEL, effort='high', proxy=PROXY, timeout=TIMEOUT,
                             fixtures=fixtures, repeats=len(ROUNDS)).items():
        if meta.get(key) != expected:
            raise ValueError(f'Unexpected manifest field {key}')
    if digest != (HERE/'independent/suite.sha256').read_text().strip():
        raise ValueError('Frozen suite changed')
    if finished.exists() and meta != json.loads(finished.read_text()):
        raise ValueError('Mismatched finish record')
    rows = {}
    for path in folder.glob('r*/*/*.json'):
        name = path.parent.name
        engine = path.stem
        repeat = int(path.parents[1].name.removeprefix('r'))
        key = name,repeat,engine
        a = json.loads(path.read_text())
        if (key in rows or name not in CASES or engine not in ENGINES or repeat not in ROUNDS
                or a['name'] != name or a['engine'] != engine):
            raise ValueError('Unexpected trial')
        turns = a['turns']
        expected = len(CASES[name]['turns'])
        if a['completed'] is not (len(turns) == expected and all(t['ok'] for t in turns)):
            raise ValueError(f'Invalid completion {key}')
        if a['passed'] is not (a['completed'] and all(t['checkpoint']['passed'] for t in turns)):
            raise ValueError(f'Invalid grade {key}')
        for t in turns:
            g = t['checkpoint']
            if g['passed'] is not (t['ok'] and g['scope'] and g['answerCorrect'] and g['evidence']
                                   and g['artifactCorrect'] is not False):
                raise ValueError(f'Inconsistent checkpoint {key}')
        rows[key] = a
    if finished.exists() and len(rows) != len(CASES)*len(ENGINES)*len(ROUNDS):
        raise ValueError('Missing finished trials')
    return rows, finished.exists()


def interval(groups):
    rng = random.Random(473)
    ratios = []
    for _ in range(20000):
        a,b = 0,0
        for group in groups:
            for x,y in rng.choices(group,k=len(group)):
                a += x
                b += y
        if b:
            ratios.append(a/b)
    return dict(ratio95=[quantile(ratios,q) for q in (.025,.975)],undefined=20000-len(ratios))


def metrics(attempts):
    flat = [dict(a, **{k:all(t['checkpoint'][k] is not False for t in a['turns'])
                        for k in ('answerCorrect','artifactCorrect')}) for a in attempts]
    out = summarize(flat,'total')
    turns = [t for a in attempts for t in a['turns']]
    checks = [t['checkpoint'] for t in turns]
    out.update(turns=len(turns), noTerminal=len(attempts)-sum(a['completed'] for a in attempts),
               noEvidence=sum(not c['evidence'] for c in checks), outOfScope=sum(not c['scope'] for c in checks),
               correctEditWrongAnswer=sum(c['artifactCorrect'] is True and not c['answerCorrect'] for c in checks),
               failedPrivateAfterPublicPass=sum(bool(c['checks'] and c['evidence'] and not c['artifactCorrect']) for c in checks),
               models=sorted({m for t in turns for m in t['models']}))
    return out


def compute(rows, finished):
    pairs = [(n,r) for n in CASES for r in ROUNDS if all((n,r,e) in rows for e in ENGINES)]
    failures = []
    for (n,r,e),a in rows.items():
        if not a['passed']:
            issues = [[i+1, [k for k in ('scope','artifactCorrect','answerCorrect','evidence') if g[k] is False]]
                      for i,g in enumerate(t['checkpoint'] for t in a['turns']) if not g['passed']]
            failures.append(dict(task=n, repeat=r, engine=e, completed=a['completed'],
                                 error=a.get('error'), failedChecks=issues))
    result = dict(attempts=len(rows), pairs=len(pairs), finished=finished, failures=failures)
    if finished and len(pairs) != len(CASES)*len(ROUNDS):
        raise ValueError('Incomplete pairs')
    for f in (*FAMILIES,'overall'):
        sample = [(n,r) for n,r in pairs if f=='overall' or n.startswith(f)]
        stats = {e:metrics([rows[n,r,e] for n,r in sample]) for e in ENGINES}
        stats.update(pairs=len(sample),ratio=None,interval=None)
        if finished:
            clusters = {n:tuple(sum(rows[n,r,e]['passed'] for r in ROUNDS) for e in ENGINES)
                        for n in sorted({n for n,_ in sample})}
            stats['byTaskKbCodex'] = clusters
            if stats['codex']['solved']:
                stats['ratio'] = stats['kb']['solved']/stats['codex']['solved']
            groups = [[x for n,x in clusters.items() if n.startswith(group)] for group in FAMILIES]
            stats['interval'] = interval([g for g in groups if g])
        result[f] = stats
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    a = parser.parse_args()
    print(json.dumps(compute(*read(a.folder)),indent=2))

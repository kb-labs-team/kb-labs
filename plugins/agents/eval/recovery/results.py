"""Summarize recovery-v1 without publishing model text or session data."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import random
import statistics

from cases import CASES, prompt

ENGINES = ('kb', 'codex')
ROUNDS = (1, 2, 3)


def index_rows(rows, repeat, attempts):
    for attempt in attempts:
        name, engine = attempt['name'], attempt['engine']
        key = name, repeat, engine
        if key in rows or name not in CASES or engine not in ENGINES or type(attempt['passed']) is not bool:
            raise ValueError(f'Unexpected or duplicate attempt at repeat {repeat}')
        rows[key] = attempt


def read_run(folder):
    expected = dict(suite=Path(__file__).with_name('suite.sha256').read_text().strip(),
                    tasks=list(CASES), engine='both', model='gpt-6-luna', effort='high',
                    timeout=180, order='paired-alternating', runner='recovery-v1',
                    fixtureDigests={n: hashlib.sha256(json.dumps(c, sort_keys=True).encode()).hexdigest()
                                    for n, c in CASES.items()},
                    prompts={n: [prompt(n, i) for i in range(len(c['turns']))] for n, c in CASES.items()})
    rows = {}
    for repeat in ROUNDS:
        path = folder / f'r{repeat}' / 'results.json'
        if not path.exists():
            continue
        manifest = json.loads(path.with_name('manifest.json').read_text())
        expected.update(repeat=repeat)
        for key in ('cli', 'kbCwd', 'proxy'):
            expected.setdefault(key, manifest[key])
        for key, value in expected.items():
            if manifest.get(key) != value:
                raise ValueError(f'Manifest mismatch at repeat {repeat}: {key}')
        attempts = json.loads(path.read_text())
        order = [(name, e) for i, name in enumerate(CASES)
                 for e in (ENGINES if (i + repeat) % 2 == 0 else ENGINES[::-1])]
        if [(a['name'], a['engine']) for a in attempts] != order[:len(attempts)]:
            raise ValueError(f'Order mismatch at repeat {repeat}')
        index_rows(rows, repeat, attempts)
    if not rows:
        raise ValueError('No recovery results')
    return rows


def quantile(values, q):
    return sorted(values)[math.ceil(len(values) * q) - 1] if values else None


def interval(clusters):
    """Resample complete paired tasks with all three repeats kept together."""
    rng = random.Random(473)
    ratios = []
    margins = []
    for _ in range(20000):
        kb, codex = map(sum, zip(*rng.choices(clusters, k=len(clusters))))
        if codex:
            ratios.append(kb / codex)
        margins.append((kb - .8 * codex) / (len(ROUNDS) * len(clusters)))

    def band(values):
        return [quantile(values, q) for q in (.025, .975)] if values else None
    return dict(ratio95=band(ratios), margin95=band(margins), undefined=20000 - len(ratios))


def counters(usage, basis):
    """Pre-H03 Messages logs omit cache creation. Never guess its value."""
    accounted = cache = unknown = missing = output = 0
    for u in usage:
        tokens = u.get('input_tokens')
        hits = u.get('cached_input_tokens')
        unknown += hits is None
        output += u.get('output_tokens') or 0
        if tokens is None:
            missing += 1
            continue
        if basis == 'total' and (hits or 0) > tokens:
            raise ValueError('Cache exceeds total input. Verify the adapter version and --kb-input.')
        accounted += tokens
        cache += hits or 0
    if basis == 'fresh':
        accounted += cache
    return dict(inputBasis=basis, records=len(usage), unknownCache=unknown, missingInput=missing,
                knownInput=accounted, knownCache=cache, inputLessKnownCache=accounted - cache,
                totalInput=accounted if basis == 'total' and usage and not missing else None,
                knownOutput=output)


def attempt_usage(attempt):
    """Native emits per-call deltas. Codex turn.completed reports session totals on resume."""
    records = [u for turn in attempt.get('turns', []) for u in turn['usage']]
    if attempt['engine'] != 'codex':
        return records
    for previous, current in zip(records, records[1:]):
        for key in ('input_tokens', 'cached_input_tokens', 'output_tokens'):
            if previous.get(key) is not None and current.get(key) is not None and current[key] < previous[key]:
                raise ValueError(f'Codex session counter reset: {key}. Check the CLI and the raw usage records.')
    return records[-1:]


def summarize(attempts, basis):
    turns = [t for a in attempts for t in a.get('turns', [])]
    durations = [sum(t['seconds'] for t in a['turns']) for a in attempts if a.get('turns')]
    wrong = [a for a in attempts if a.get('completed') and not a['passed']]
    checks = [(t.get('changeVerification') or {}).get('status') for t in turns]
    return dict(verificationByTurn={state: checks.count(state)
                                    for state in ('passed', 'unverified', 'pending', 'failed')},
                noVerificationSignal=checks.count(None),
                solved=sum(a['passed'] for a in attempts), completedWrong=len(wrong),
                wrongArtifacts=sum(a.get('artifactCorrect') is False for a in wrong),
                wrongAnswers=sum(a.get('answerCorrect') is False for a in wrong),
                timeouts=sum(t.get('exit') == 'timeout' for t in turns),
                noUsage=sum(not t.get('usage') for t in turns),
                tools=sum(len(t['tools']) for t in turns),
                toolErrors=sum(u['failed'] for t in turns for u in t['tools']),
                p50=statistics.median(durations) if durations else None,
                p95=quantile(durations, .95),
                usage=counters([u for a in attempts for u in attempt_usage(a)], basis))


def compute(rows, basis):
    planned = [(n, r) for n in sorted(CASES) for r in ROUNDS]
    pairs = [(n, r) for n, r in planned if all((n, r, e) in rows for e in ENGINES)]
    result = dict(plannedPairs=len(planned), observedAttempts=len(rows), pairs=len(pairs),
                  ratio=None, interval=None)
    for e in ENGINES:
        result[e] = summarize([rows[n, r, e] for n, r in pairs], basis if e == 'kb' else 'total')
    result['failures'] = [dict(task=n, repeat=r, engine=e, completed=bool(a.get('completed')),
                                failed=[k for k in ('completed', 'scope', 'evidence', 'answerCorrect',
                                                     'artifactCorrect') if a.get(k) is False])
                          for (n, r, e), a in rows.items() if not a['passed']]
    if len(pairs) == len(planned):
        clusters = {n: tuple(sum(rows[n, r, e]['passed'] for r in ROUNDS) for e in ENGINES)
                    for n in sorted(CASES)}
        result['byTaskKbCodex'] = clusters
        result['interval'] = interval(list(clusters.values()))
        if result['codex']['solved']:
            result['ratio'] = result['kb']['solved'] / result['codex']['solved']
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    parser.add_argument('--kb-input', required=True, choices=['fresh', 'total'],
                        help='fresh for unnormalized Messages input in H02, total for core6 or H03')
    args = parser.parse_args()
    print(json.dumps(compute(read_run(args.folder), args.kb_input), indent=2))

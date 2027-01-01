"""Score a complete screen, with interrupted trials retained and unknown cache bounded."""
from pathlib import Path
import json
import sys

from screen import ARMS, run_parity, schedule
import evaluate as e
import paired
from results import attempt_usage


def measure(rows):
    summary = paired.metrics(rows)
    usage = summary['usage']
    turns = [t for row in rows for t in row['turns']]
    records = [r for row in rows for r in attempt_usage(row)]
    upper = usage['inputLessKnownCache']
    lower = upper - sum(r['input_tokens'] or 0 for r in records if r.get('cached_input_tokens') is None)
    if lower < 0:
        raise ValueError('Invalid cache counters')
    complete = not summary['noUsage'] and not usage['missingInput'] and all(
        r.get('output_tokens') is not None for r in records)
    seconds = round(sum(t['seconds'] for t in turns), 3)
    solved = summary['solved']
    costs = dict(tools=summary['tools'], seconds=seconds)
    if complete:
        costs.update(input=usage['totalInput'], output=usage['knownOutput'],
                     freshMin=lower, freshMax=upper)
    return dict(attempts=len(rows), solved=solved, completedWrong=summary['completedWrong'],
                unfinished=summary['noTerminal'], errors=summary['toolErrors'],
                reports=sum(t['reports'] for t in turns), unknownCache=usage['unknownCache'],
                missingUsage=not complete, total=costs,
                perSolved={k:round(v / solved, 2) for k,v in costs.items()} if solved else None)


def read(folder):
    run_parity.check_freeze()
    meta = json.loads((folder / 'manifest.json').read_text())
    plan = list(schedule(e.FAMILIES))
    if (meta != json.loads((folder / 'finished.json').read_text())
            or meta['plan'] != json.loads(json.dumps(plan))
            or meta['model'] != e.MODEL or meta['effort'] != 'high'
            or meta['suite'] != e.suite_digest()
            or meta['fixtures'] != e.sha(run_parity.HERE / 'freeze.json')):
        raise ValueError('Mismatched or unfinished experiment')
    rows = {arm:[] for arm in ARMS}
    for name, order in plan:
        for arm in order:
            row = json.loads((folder / name / (arm + '.json')).read_text())
            turns = row['turns']
            engine = 'codex' if arm == 'codex' else 'kb'
            completed = len(turns) == len(e.CASES[name]['turns']) and all(t['ok'] for t in turns)
            if (row['name'] != name or row['engine'] != engine or not turns
                    or row['completed'] is not completed
                    or row['passed'] is not (completed and all(t['checkpoint']['passed'] for t in turns))):
                raise ValueError(f'Invalid trial {name}/{arm}')
            rows[arm].append(row)
    return rows


def compare(rows):
    common = {r['name'] for r in rows['base'] if r['passed']}
    for group in rows.values():
        common.intersection_update(r['name'] for r in group if r['passed'])
    return {arm:dict(all=measure(group),
                     failed=[r['name'] for r in group if not r['passed']],
                     shared=measure([r for r in group if r['name'] in common]) if common else None,
                     families={f:measure([r for r in group if r['name'].startswith(f)])
                               for f in e.FAMILIES}) for arm,group in rows.items()}


if __name__ == '__main__':
    print(json.dumps(compare(read(Path(sys.argv[1]))), indent=2))

"""Counterbalanced CLI screen. Keep the existing tasks and graders frozen."""
import argparse
import itertools
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'parity'))
import run_parity

ARMS = ('base', 'candidate', 'codex')


def schedule(families):
    orders = itertools.cycle(itertools.permutations(ARMS))
    for index in (5, 2):
        for family in families:
            yield family + str(index), next(orders)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', type=Path)
    parser.add_argument('candidate', type=Path)
    parser.add_argument('results', type=Path)
    args = parser.parse_args()
    run_parity.check_freeze()
    import evaluate as e
    if e.suite_digest() != (run_parity.BASE / 'suite.sha256').read_text().strip():
        raise SystemExit('E05 freeze mismatch')
    for family in ('code_cases', 'memory_cases', 'platform_cases', 'recovery_cases'):
        if Path(sys.modules[family].__file__).resolve() != run_parity.HERE / (family + '.py'):
            raise SystemExit('Unexpected fixture source')
    roots = {arm: getattr(args, arm).resolve() for arm in ARMS[:2]}
    folder = args.results.resolve()
    folder.mkdir(mode=0o700)
    plan = list(schedule(e.FAMILIES))

    def fingerprint():
        return dict(plan=plan, model=e.MODEL, effort='high', suite=e.suite_digest(),
                    fixtures=e.sha(run_parity.HERE / 'freeze.json'), codex=e.sha(e.CODEX),
                    runner=e.sha(Path(__file__)),
                    builds={k: e.installation(p) for k, p in roots.items()})

    manifest = fingerprint()
    if len(set(manifest['builds'].values())) != 2:
        raise SystemExit('Expected different builds')
    e.save(folder / 'manifest.json', manifest)
    for name, order in plan:
        for arm in order:
            target = folder / name
            engine = 'codex' if arm == 'codex' else 'kb'
            result = e.trial(roots.get(arm, roots['base']), target / arm, name, engine)
            e.save(target / (arm + '.json'), result)
            print(name, arm, result['passed'], sum(t['seconds'] for t in result['turns']), flush=True)
            if any(m != e.MODEL for t in result['turns'] for m in t['models']):
                raise SystemExit('Model drift')
    run_parity.check_freeze()
    if manifest != fingerprint():
        raise SystemExit('Experiment drift')
    e.save(folder / 'finished.json', manifest)


if __name__ == '__main__':
    main()

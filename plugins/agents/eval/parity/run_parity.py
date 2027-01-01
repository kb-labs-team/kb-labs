"""E12 fixture selection. Use the same frozen grader, launcher and statistics as E05."""
from pathlib import Path
import hashlib
import json
import sys
import unittest

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / 'independent'
sys.path[:0] = [str(HERE), str(BASE), str(HERE.parent)]


def check_freeze():
    files = sorted(HERE.glob('*.py')) + [HERE/'protocol.txt', HERE.parent/'paired.py',
                                         HERE.parent/'recovery/results.py', BASE/'suite.sha256']
    hashes = {str(f.relative_to(HERE.parent)):hashlib.sha256(f.read_bytes()).hexdigest() for f in files}
    if hashes != json.loads((HERE/'freeze.json').read_text()):
        raise SystemExit('E12 freeze mismatch')


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    mode = sys.argv.pop(1)
    check_freeze()
    import evaluate
    if evaluate.suite_digest() != (BASE/'suite.sha256').read_text().strip():
        raise SystemExit('E05 freeze mismatch')
    for name in ('code_cases', 'memory_cases', 'platform_cases', 'recovery_cases'):
        if Path(sys.modules[name].__file__).resolve() != HERE/(name+'.py'):
            raise SystemExit('Unexpected fixture source')
    if mode == 'controls':
        import controls
        for c in sys.modules['code_cases'].CASES.values():
            if len(c['checks']) != 10:
                raise SystemExit('Invalid check count')
        tests = unittest.main(module=controls, exit=False, argv=[sys.argv[0]], verbosity=2)
        if not tests.result.wasSuccessful():
            sys.exit(1)
    elif mode == 'run':
        evaluate.main()
    elif mode == 'summary' and len(sys.argv) == 2:
        import paired
        print(json.dumps(paired.compute(*paired.read(Path(sys.argv[1]))), indent=2))
    else:
        raise SystemExit('Expected controls, run INSTALLATION RESULTS [--resume], or summary RESULTS')
    check_freeze()


if __name__ == '__main__':
    main()

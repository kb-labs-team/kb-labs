"""One serial paired run. Never replace a recorded trial or silently skip a pair."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import secrets
import shutil
import sys
import time

sys.dont_write_bytecode = True
from suite import CASES, FAMILIES, HERE, MODEL, assess, diagnostic, execute, prompt, save, summarize, tested_after_edit, sources_read

TIMEOUT = 180
PROXY = 'http://127.0.0.1:8317/v1'
BUILD = HERE.parents[3] / '.kb/run-artifacts'
CODEX = Path(shutil.which('codex') or 'codex').resolve()


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def suite_digest():
    files = sorted(HERE.glob('*.py')) + [HERE / 'private.cjs', HERE / 'protocol.txt']
    files += [HERE.parent / 'recovery' / x for x in ('run.py', 'grade.py', 'cases.py')]
    return hashlib.sha256(json.dumps({str(p.relative_to(HERE.parent)): sha(p) for p in files}, sort_keys=True).encode()).hexdigest()


def installation(root):
    # Reject drift across rounds, including files added to a distribution.
    paths = sorted(p for p in root.rglob('*') if p.is_file() and not p.is_symlink()
                   and '.kb' not in p.relative_to(root).parts)
    paths += [root / '.kb/kb.config.jsonc', root / '.kb/marketplace.lock']
    files = {str(f.relative_to(root)): sha(f) for f in paths}
    for path in root.glob('node_modules/@kb-labs/*'):
        if not path.resolve(strict=True).is_relative_to(root):
            raise ValueError('Live workspace dependency')
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def command(root, work, name, engine, i, sid):
    task = prompt(name, i)
    write = 'target' in CASES[name]
    if engine == 'kb':
        return ['node', 'cli/bin/dist/bin.js', 'agent', 'run', '--tier=small', '--reasoning-effort=high',
                *(['--verify-node=public.cjs,example.cjs'] if name.startswith('code') else []),
                '--tool-policy=' + ('auto' if write else 'ask'), '--working-dir=' + str(work),
                '--session-id=' + sid, '--timeout=' + str(TIMEOUT), '--json', '--task=' + task]
    provider = 'model_providers.vibe={name="VibeProxy",base_url="' + PROXY + '",wire_api="responses"}'
    cmd = [str(CODEX), 'exec', '-s', 'workspace-write' if write else 'read-only',
           '--disable', 'plugins', '--web-search', 'disabled', '-c', 'project_doc_max_bytes=0',
           '-c', 'model_provider="vibe"', '-c', provider, '-c', 'model_reasoning_effort="high"']
    cmd += ['resume'] if i else ['--no-read-memories']
    cmd += ['--ignore-user-config', '--skip-git-repo-check', '--json', '-m', MODEL]
    return cmd + ([sid] if i else []) + [task]


def public_turn(t):
    clean = {k:v for k,v in t.items() if k not in ('session','answer','tools')}
    clean['tools'] = [{k:v for k,v in a.items() if k != 'path'} for a in t['tools']]
    return clean


def trial(root, folder, name, engine):
    c = CASES[name]
    files = c['files'].copy()
    work = folder / 'project'
    work.mkdir(parents=True)
    for k, body in files.items():
        path = work / k
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)
    env = {k: os.environ[k] for k in ('PATH','HOME','LANG','TMPDIR','USER','LC_ALL','SHELL') if k in os.environ}
    env.update(GOMAXPROCS='1', UV_THREADPOOL_SIZE='2', NO_COLOR='1', npm_config_offline='true')
    if engine == 'kb':
        sid = 'eval-' + secrets.token_hex(8)
        env.update(KB_PLATFORM_ROOT=str(root), NODE_OPTIONS='--max-old-space-size=620')
        if 'VIBEPROXY_API_KEY' in os.environ:
            env['VIBEPROXY_API_KEY'] = os.environ['VIBEPROXY_API_KEY']
        trace = work / '.kb/agents/sessions' / sid / 'events.ndjson'
    else:
        sid = None
        home = folder / 'codex-home'
        home.mkdir()
        env.update(CODEX_HOME=str(home))
    turns = []
    for i in range(len(c['turns'])):
        if i and c.get('updates'):
            for key, body in c['updates'].items():
                path = work / key
                if path.resolve() != path or path.stat().st_nlink != 1 or path.read_bytes() != files[key].encode():
                    raise ValueError('Input changed before handoff')
                path.write_text(body)
                files[key] = body
        offset = trace.stat().st_size if engine == 'kb' and trace.exists() else 0
        start = time.monotonic()
        rc, out, err = execute(command(root, work, name, engine, i, sid), root if engine == 'kb' else work, env, TIMEOUT)
        elapsed = round(time.monotonic() - start, 3)
        log = trace.read_bytes()[offset:] if engine == 'kb' and trace.is_file() else b''
        t = summarize(engine, sid, out, log)
        sid = t.pop('session')
        t.update(session=sid, exit=rc, seconds=elapsed, ok=bool(t['ok'] and rc == 0),
                 reads=sources_read(engine, log if engine == 'kb' else out, files),
                 testedAfterEdit=tested_after_edit(engine, log if engine == 'kb' else out))
        if engine == 'kb' and name.startswith('code'):
            t['testedAfterEdit'] &= t['changeVerification'] == {'tool': 'verify_node', 'status': 'passed'}
            for action in t['tools']:
                if action['name'] == 'verify_node':
                    action['verified'] = t['testedAfterEdit'] and not action['failed']
        if not t['ok']:
            t['diagnostic'] = diagnostic((out[-1300:] + err[-1300:]).decode(errors='replace'))
        t['checkpoint'] = assess(name, work, files, t, i)
        # Shared summaries contain no tool arguments, session IDs or free-form answers.
        turns.append(t)
        save(folder / 'turns.json', [public_turn(x) for x in turns])
        if not t['ok']:
            break
    done = len(turns) == len(c['turns']) and all(t['ok'] for t in turns) and len({t['session'] for t in turns}) == 1
    turns = [public_turn(t) for t in turns]
    passed = done and all(t['checkpoint']['passed'] for t in turns)
    return dict(name=name, engine=engine, completed=done, passed=passed, turns=turns)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('installation', type=Path)
    parser.add_argument('results', type=Path)
    parser.add_argument('--resume', action='store_true')
    a = parser.parse_args()
    root = a.installation.resolve()
    folder = a.results.resolve()
    if not folder.is_relative_to(BUILD) or folder.is_relative_to(root):
        parser.error('Use a fresh results directory in the project run-artifacts folder outside the installation')
    os.umask(0o077)
    digest = suite_digest()
    if digest != (HERE / 'suite.sha256').read_text().strip():
        raise SystemExit('Suite hash mismatch')
    info = dict(suite=digest, runtime=installation(root), codex=sha(CODEX), model=MODEL, effort='high',
                proxy=PROXY, timeout=TIMEOUT, repeats=3,
                fixtures={n: hashlib.sha256(json.dumps(c, sort_keys=True).encode()).hexdigest() for n,c in CASES.items()})
    if a.resume:
        if json.loads((folder / 'manifest.json').read_text()) != info:
            raise SystemExit('Resume manifest mismatch')
    else:
        folder.mkdir(parents=True)
        save(folder / 'manifest.json', info)
    names = [f + str(i) for i in range(1,7) for f in FAMILIES]
    assert set(names) == set(CASES)
    for r in range(1,4):
        for j, name in enumerate(names):
            pair = folder / f'r{r}' / name
            order = ('kb','codex') if (r+j+j//4) % 2 == 0 else ('codex','kb')
            for engine in order:
                output = pair / (engine + '.json')
                if a.resume and output.is_file():
                    continue
                if shutil.disk_usage(folder).free < 2_000_000_000:
                    raise SystemExit('Low disk space. Resume the same manifest when space is available.')
                if (pair / engine).exists():
                    raise SystemExit('Unsettled attempt present, inspect before continuing')
                try:
                    row = trial(root, pair / engine, name, engine)
                except Exception as error:
                    row = dict(name=name, engine=engine, completed=False, passed=False, turns=[], error=type(error).__name__)
                save(output, row)
                print(r, name, engine, 'pass' if row['passed'] else 'FAIL',
                      sum(len(t['tools']) for t in row['turns']), row.get('error',''), flush=True)
            if info['runtime'] != installation(root) or info['codex'] != sha(CODEX) or suite_digest() != digest:
                raise SystemExit('Runtime or benchmark changed. Keep attempts for diagnosis only.')
    save(folder / 'finished.json', info)


if __name__ == '__main__':
    main()

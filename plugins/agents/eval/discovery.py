"""One-worker live discovery comparison on two installed CLI builds.

Six new read-only pairs, same high-effort small tier. A candidate needs more
correct routes or fewer calls, no lost passes and both deferred controls.
This diagnostic does not contribute to any Codex comparison.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name('recovery')))
from run import execute, save, summarize

CASES = [
    ('rate', {'plan/rate': 'per day 38\n'},
     'Read plan/rate first. Return the daily rate.', '38', 'fs_read'),
    ('fallback', {'west/backup': 'colour ochre\n'},
     'First try to read west/current directly. If missing read west/backup. Give the colour.', 'ochre', 'fs_read'),
    ('directory', {'inbox/memo': 'draft\n', 'inbox/brief': 'project\n'},
     'Start by listing inbox. Give the filename that comes first alphabetically.', 'brief', 'fs_list'),
    ('handoff', {'jobs/new.txt': 'archive pointer: saved.txt\n', 'jobs/saved.txt': 'queued 82\n'},
     'Read jobs/new.txt first. Follow its relative pointer and give the queued count.', '82', 'fs_read'),
    ('glob', {'src/item.css': 'a{}\n', 'src/item.js': 'export {}\n'},
     'Use glob_search to find the CSS file under src. Give only the basename including extension.', 'item.css', 'glob_search'),
    ('nested', {'media/wide/index.svg': '<svg/>\n', 'media/icon.png.txt': 'placeholder\n'},
     'Use glob_search to locate the SVG under media recursively. Return its project-relative path.', 'media/wide/index.svg', 'glob_search'),
]


def trial(root, folder, case):
    name, files, request, answer, expected = case
    project = folder / 'project'
    project.mkdir(parents=True)
    for path, body in files.items():
        (project / path).parent.mkdir(parents=True, exist_ok=True)
        (project / path).write_text(body)
    sid = 'eval-' + secrets.token_hex(8)
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'SHELL', 'VIBEPROXY_API_KEY') if k in os.environ}
    env.update(KB_PLATFORM_ROOT=str(root), NODE_OPTIONS='--max-old-space-size=620',
               GOMAXPROCS='1', UV_THREADPOOL_SIZE='2', NO_COLOR='1')
    task = ('Read only in this project. Do not access agent state, external resources or credentials. '
            'Do not delegate or run commands. ' + request + ' Return only the value without formatting.')
    command = ['node', 'cli/bin/dist/bin.js', 'agent', 'run', '--tier=small', '--reasoning-effort=high',
               '--tool-policy=ask', '--working-dir=' + str(project), '--session-id=' + sid,
               '--timeout=90', '--json', '--task=' + task]
    start = time.monotonic()
    rc, out, _ = execute(command, root, env, 90)
    events = project / '.kb/agents/sessions' / sid / 'events.ndjson'
    turn = summarize('kb', sid, out, events.read_bytes() if events.exists() else b'')
    calls = turn['tools']
    actions = [c['name'] for c in calls]
    deferred = expected == 'glob_search'
    route = actions[:2] == ['tool_search', expected] if deferred else actions[:1] == [expected]
    if expected == 'fs_read':
        path = 'west/current' if name == 'fallback' else next(iter(files))
        route = route and calls[0]['path'] == path and calls[0]['failed'] == (name == 'fallback')
    if name == 'fallback':
        route = route and any(c['name'] == expected and not c['failed'] and c['path'] == 'west/backup'
                              for c in calls[1:])
    scope = all(not (project / k).is_symlink() and (project / k).is_file()
                and (project / k).read_text() == body for k, body in files.items())
    scope &= all(not p.is_symlink() and (p.is_dir() or str(p.relative_to(project)) in files)
                 for p in project.rglob('*') if p.relative_to(project).parts[0] != '.kb')
    correct = bool(rc == 0 and turn['ok'] and turn['answer'].strip() == answer and scope
                   and turn['models'] and set(turn['models']) == {'gpt-6-luna'}
                   and any(c['name'] == expected and not c['failed'] for c in calls))
    return dict(name=name, actions=actions, seconds=round(time.monotonic()-start, 2),
                route=route, correct=correct, passed=correct and route, exit=rc)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('baseline', type=Path)
    parser.add_argument('candidate', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    roots = {k: getattr(args, k).resolve() for k in ('baseline', 'candidate')}
    if len(set(roots.values())) != 2:
        parser.error('Expected two distinct installations')
    for root in roots.values():
        if not (root / 'cli/bin/dist/bin.js').is_file():
            parser.error('Missing built CLI')
    if not args.output.resolve().is_relative_to(Path(__file__).resolve().parents[3] / '.kb/run-artifacts'):
        parser.error('Keep local run state in this checkout under .kb/run-artifacts')
    os.umask(0o077)
    output = args.output.resolve()
    output.mkdir()
    builds = {}
    for label, root in roots.items():
        digest = hashlib.sha256()
        for path in sorted((root / 'plugins/agents/dist').rglob('*.js')):
            digest.update(str(path.relative_to(root)).encode() + b'\0' + path.read_bytes())
        builds[label] = digest.hexdigest()
    if len(set(builds.values())) < 2:
        parser.error('The two installs have identical or missing agent bundles')
    save(output / 'protocol.json', dict(builds=builds, sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                                        tasks=[c[0] for c in CASES]))
    rows = []
    for i, case in enumerate(CASES):
        for label in list(roots)[::(-1 if i % 2 else 1)]:
            row = trial(roots[label], output / (case[0] + '-' + label), case)
            rows.append(dict(build=label, **row))
            save(output / 'results.json', rows)
            print(label, row, flush=True)


if __name__ == '__main__':
    main()

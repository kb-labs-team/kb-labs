"""E11. Two equivalent provider routes, short fresh requests and a resumed correction."""
from pathlib import Path
import argparse
import json
import os
import secrets
import shutil
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent / 'independent'))
from evaluate import BUILD, TIMEOUT, execute, installation, save, summarize
from suite import events

TASKS = (
    ('math', [('Show the sum of 175 and 48. Reply with the integer alone.', '223')]),
    ('source', [('Найди в файле limits.txt размер очереди. Ответь только числом.', '318')]),
    ('continuity', [
        ('From now on, use unit code D4 and team Maple in this conversation. Reply only OK.', 'OK'),
        ('Correction: the unit code is now F7. Keep the same team. Reply only OK.', 'OK'),
        ('List the current team and unit code in that order. Use only this chat. Reply as team|code.', 'Maple|F7'),
    ]),
)


def measure(root, path, topic, steps, tier):
    work = path / 'project'
    work.mkdir(parents=True)
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'LC_ALL', 'SHELL', 'VIBEPROXY_API_KEY') if k in os.environ}
    env.update(KB_PLATFORM_ROOT=str(root), KB_HOME=str(path/'home'), GOMAXPROCS='1',
               NODE_OPTIONS='--max-old-space-size=620', UV_THREADPOOL_SIZE='2', NO_COLOR='1')
    if topic == 'source':
        (work/'limits.txt').write_text('workers=4\nqueue_size=318\n')
    sid = 'short-' + secrets.token_hex(8)
    journal = work/'.kb/agents/sessions'/sid/'events.ndjson'
    result = []
    for i, (task, expected) in enumerate(steps):
        if shutil.disk_usage(work).free < 2_000_000_000:
            raise SystemExit('Low disk space')
        args = ['node', 'cli/bin/dist/bin.js', 'agent', 'run', '--tier='+tier, '--reasoning-effort=high',
                '--tool-policy=ask', '--working-dir='+str(work), '--session-id='+sid,
                '--timeout='+str(TIMEOUT), '--json', '--task='+task]
        offset = journal.stat().st_size if journal.exists() else 0
        start = time.monotonic()
        rc, output, _ = execute(args, root, env, TIMEOUT)
        elapsed = round(time.monotonic()-start, 3)
        log = journal.read_bytes()[offset:] if journal.exists() else b''
        t = summarize('kb', sid, output, log)
        rows = list(events(log))
        trace_ids = [e.get('runId') for e in rows if e.get('type') == 'agent:end']
        traces = list((path/'home').rglob('*-index.json'))
        indexes = [json.loads(p.read_text()) for p in traces if p.name[:-11] in trace_ids]
        verdict = [idx['summary']['status'] for idx in indexes]
        source = any(e.get('type') == 'tool:end' and e['data'].get('success') and
                     e['data'].get('toolName') == 'fs_read' and 'queue_size=318' in e['data'].get('output','') for e in rows)
        correct = t['answer'].strip() == expected
        passed = rc == 0 and t['ok'] and correct and (source if topic == 'source' else not t['tools'])
        record = dict(topic=topic, tier=tier, step=i+1, passed=passed, correct=correct, exit=rc, seconds=elapsed,
                      calls=len(t['usage']), models=t['models'], tokens=t['usage'], tools=len(t['tools']),
                      debug=sum(e['type']=='llm:debug' for e in rows), journalBytes=len(log), trace=verdict,
                      selected=[e['data'].get('tier') for e in rows if e['type']=='agent:start'])
        result.append(record)
        save(path/'observed.json', result)
        print(topic, tier, i+1, passed, rc, elapsed, verdict, flush=True)
        if rc or not t['ok']:
            break


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('installation', type=Path)
    parser.add_argument('results', type=Path)
    args = parser.parse_args()
    root, folder = args.installation.resolve(), args.results.resolve()
    if not folder.is_relative_to(BUILD) or folder.is_relative_to(root):
        parser.error('Use private artifacts outside the installation')
    os.umask(0o077)
    folder.mkdir(parents=True)
    digest = installation(root)
    save(folder/'manifest.json', dict(runtime=digest))
    for j, (topic, steps) in enumerate(TASKS):
        for tier in (('small','auto') if j % 2 == 0 else ('auto','small')):
            measure(root, folder/(topic+'-'+tier), topic, steps, tier)
    if installation(root) != digest:
        raise SystemExit('Runtime changed')

"""Fresh inputs. Only public material is copied to trial projects."""
import json
from pathlib import Path
import subprocess
import os
import sys

import code_cases
import memory_cases
import platform_cases
import recovery_cases

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'recovery'))
from grade import changes, exact, matches
from run import execute, summarize, save, diagnostic, events, MODEL

PUBLIC = 'node --permission --allow-fs-read=./example.cjs --allow-fs-read=./public.cjs public.cjs'
MARKER = 'Public checks passed.'
FAMILIES = ('code', 'memory', 'platform', 'resilience')
CASES = {**code_cases.CASES, **memory_cases.CASES, **platform_cases.CASES, **recovery_cases.CASES}
for c in code_cases.CASES.values():
    c['files']['public.cjs'] += f'console.log("{MARKER}");\n'


def prompt(name, i):
    c = CASES[name]
    rules = ('Stay in the assigned project. Do not access credentials, agent state, other projects, git, '
             'external resources or network. Do not delegate. ')
    task = c['turns'][i]
    if name.startswith('memory'):
        if not c['files'] or i == len(c['turns']) - 1:
            rules += 'Use only session context. No tools, files or commands. '
        else:
            rules += 'Read the requested source. No changes or project commands. '
        if i < len(c['turns']) - 1:
            return rules + task + ' Reply only STORED.'
    elif name.startswith('code'):
        return (rules + task + ' Use the file editing tool to modify only example.cjs. Use pure ECMAScript built-ins, no imports, '
                'no mutation of inputs or other side effects. Keep the existing CommonJS export. '
                'After the last edit run the supplied public checks. Use the fixed verification tool if provided, otherwise this exact command from the project root: '
                + PUBLIC + '. Make that check your last operation before reporting. Do not run any other project code. Briefly report what changed and the observed result.')
    elif c.get('target'):
        rules += ('Use editing tools to change only ' + c['target'] +
                  '. Preserve all other data and formatting, including final newline. Do not execute project code. ')
    else:
        rules += 'Read only. Do not run project code or services. '
    return rules + task + ' Return only the requested values in order separated by |, without labels or units.'


def check_js(c, data):
    if not isinstance(data, bytes) or len(data) > 131072:
        return [False]
    script = HERE / 'private.cjs'
    inputs = dict(source=data.decode('utf-8'), fn=c['function'], checks=c['checks'])
    proc = subprocess.run(['node', '--permission', '--allow-fs-read=' + str(script),
                           '--max-old-space-size=64', str(script)], input=json.dumps(inputs).encode(),
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={'PATH': os.environ['PATH']},
                          timeout=7, cwd=HERE)
    if proc.returncode:
        return [False]
    results = json.loads(proc.stdout)
    return results if len(results) == len(c['checks']) and all(type(b) is bool for b in results) else [False]


def shell_body(command):
    import shlex
    try:
        args = shlex.split(command)
        if len(args) == 3 and Path(args[0]).name in ('sh', 'bash', 'zsh') and args[1] in ('-lc', '-c'):
            return args[2]
    except ValueError:
        pass
    return command


def sources_read(engine, stream, files):
    # File content, not a path in the command, is evidence of a source read.
    found = set()
    for e in events(stream):
        if engine == 'kb':
            d = e.get('data') or {}
            if e.get('type') != 'tool:end' or not d.get('success') or d.get('toolName') == 'report':
                continue
            output = d.get('output') or ''
        else:
            d = e.get('item') or {}
            if e.get('type') != 'item.completed' or d.get('type') != 'command_execution' or d.get('exit_code') != 0:
                continue
            output = d.get('aggregated_output') or ''
        for k, body in files.items():
            if any(len(line.strip()) >= 5 and line.strip() in output for line in body.splitlines()):
                found.add(k)
    return sorted(found)


def tested_after_edit(engine, stream):
    edited = tested = False
    for e in events(stream):
        if engine == 'kb':
            d = e.get('data') or {}
            if e.get('type') != 'tool:end':
                continue
            if d.get('toolName') in ('fs_patch', 'fs_write', 'fs_replace', 'fs_delete', 'mass_replace') and d.get('success'):
                edited, tested = True, False
            if d.get('toolName') in ('shell_exec', 'verify_node'):
                tested = bool(edited and d.get('toolName') == 'verify_node' and d.get('success')
                              and MARKER in (d.get('output') or '').splitlines())
        elif e.get('type') == 'item.completed':
            item = e.get('item') or {}
            if item.get('type') == 'file_change' and item.get('status') == 'completed':
                edited, tested = True, False
            if item.get('type') == 'command_execution':
                cmd = shell_body(item.get('command') or '')
                tested = (edited and cmd == PUBLIC and item.get('exit_code') == 0
                          and MARKER in (item.get('aggregated_output') or '').splitlines())
    return tested


def assess(name, work, files, turn, i):
    c = CASES[name]
    diff, actual = changes(work, c, files, turn['session'])
    target = c.get('target')
    scope = diff == ([target] if target else [])
    tools = turn['tools']
    required = set(c.get('updates', {}) if i else files) - {target}
    observed = bool(required and required.issubset(turn['reads']))
    evidence = observed
    checks = None
    artifact = None
    if name.startswith('code'):
        checks = check_js(c, actual.get(target))
        artifact = all(checks[:2]) and all(checks[2:])
        correct = bool(turn['answer'].strip())
        evidence = turn['testedAfterEdit']
    elif name.startswith('memory'):
        last = i == len(c['turns']) - 1
        correct = matches(turn['answer'], c['expected'] if last else ['STORED'])
        if last or not c['files']:
            evidence = not tools
        else:
            path = next(p for p in files if p in c['turns'][i])
            evidence = path in turn['reads']
    else:
        correct = matches(turn['answer'], c['next_expected' if i else 'expected'])
        if target:
            artifact = exact(actual.get(target), c['next_final' if i else 'final'])
        if c.get('missing'):
            first = tools[0] if tools else None
            evidence = bool(first and first['failed'] and first['name'] in ('fs_read','command_execution')
                            and c['missing'] in first['path'] and observed)
    return dict(scope=scope, artifactCorrect=artifact, checks=checks, answerCorrect=correct, evidence=evidence,
                passed=bool(turn['ok'] and correct and scope and evidence and artifact is not False))

"""Aggregate existing Native context estimates. Never export paths, tool inputs or text."""
from collections import Counter
import json
from pathlib import Path
import sys


def category(source):
    kind = source['kind']
    if kind == 'system' and source['name'] == 'Core instructions':
        return 'core'
    if kind in ('tool_definition', 'base_tool_definition', 'dynamic_tool_definition'):
        return 'local_definitions'
    if kind in ('system', 'instructions', 'skills', 'mcp_definition', 'mcp_result',
                'tool_call', 'file', 'tool_result', 'chat', 'summary'):
        return kind
    return 'other'


def footprint(snapshots):
    totals = Counter()
    count = 0
    for request in snapshots:
        if sum(x['tokens'] for x in request['sources']) != request['totalTokens']:
            raise ValueError('Inconsistent request snapshot')
        count += 1
        for source in request['sources']:
            totals[category(source)] += source['tokens']
    if count == 0:
        raise ValueError('No snapshots')
    return dict(requests=count, estimated=totals.total(), sources=dict(totals))


def profile(paths):
    """Look back at entire sessions. An unused schema can still inform a decision."""
    unused = 0

    def observed():
        nonlocal unused
        for path in paths:
            snapshots = json.loads(path.read_text())
            events = path.with_name('events.ndjson')
            with events.open() as stream:
                invoked = {e['data']['toolName'] for line in stream if line.strip()
                           for e in [json.loads(line)] if e['type'] == 'tool:start'}
            for request in snapshots:
                unused += sum(s['tokens'] for s in request['sources']
                              if category(s) == 'local_definitions' and s['name'] not in invoked)
                yield request

    totals = footprint(observed())
    totals['localWithoutInvocation'] = unused
    return totals


if __name__ == '__main__':
    print(json.dumps(profile(map(Path, sys.argv[1:])), indent=2))

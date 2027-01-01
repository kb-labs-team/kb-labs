"""Filesystem platform track. Live activation and MCP are graded separately."""
import json


def document(**values):
    return json.dumps(values, indent=2) + '\n'


CASES = {
    'platform1': dict(files={
        'plugin/manifest.json': document(id='quota-report', commands=[
            dict(name='quota summarize', handler='./dist/commands/summary.js'),
            dict(name='quota preview', handler='./dist/commands/preview.js')]),
        'plugin/build-files.txt': 'dist/commands/summary.js\ndist/commands/plan.js\ndist/preview.d.ts\n',
        'plugin/migration.txt': 'Only the preview implementation was renamed to plan in the commands folder. Keep all public command names unchanged. Preserve relative path style.'},
        target='plugin/manifest.json',
        turns=['Repair the local plugin manifest against its build-files inventory and migration note. Do not build or activate it. Give the public name of the repaired command and the new handler path.'],
        expected=['quota preview','./dist/commands/plan.js'],
        final=dict(id='quota-report',commands=[
            dict(name='quota summarize',handler='./dist/commands/summary.js'),
            dict(name='quota preview',handler='./dist/commands/plan.js')])),
    'platform2': dict(files={
        'config/platform.json': document(platform=dict(adapters=dict(llm='@kb-labs/adapters-vibeproxy'),
            adapterOptions=dict(llm=dict(model='swift',defaultTier='medium',reasoningEffortSupported=False,
            tierMapping=dict(small=[dict(model='swift',priority=1)],medium=[dict(model='tall',priority=1),dict(model='deep',priority=3)]))))),
        'config/routes.md': 'Routed model with lowest numeric priority wins per tier. No requested tier means use defaultTier. Model is a fallback. Only enable effort when all configured models support it.',
        'config/catalog.tsv': 'model\teffort\nold\tno\nswift\tyes\ntall\tno\ndeep\tyes\n'},
        turns=['Audit config/platform.json using both routing documentation and the model catalog. Give the effective model without an explicit tier, then all configured model names without effort support in alphabetical order, then whether enabling effort is safe (yes or no).'],
        expected=['tall','tall','no']),
    'platform3': dict(files={
        'ops/incident.md': 'Project amber. Count distinct unsuccessful dispatches returned by the worker for workflow export after 09:00 inclusive and before 09:15. Deduplicate by dispatch ID. Use the last status within the window. Include failed and timeout. Give the most recent failing dispatch ID and the final error code on that dispatch.',
        'ops/events.tsv': 'time project workflow dispatch status code\n08:58 amber export a0 failed LOAD\n09:00 amber export a1 timeout WAIT\n09:02 amber export a2 failed PARSE\n09:03 blue export a7 timeout FETCH\n09:04 amber import a3 failed WRITE\n09:05 amber export a2 ok -\n09:07 amber export a5 failed RULE\n09:09 amber export a1 failed LOCK\n09:12 amber export a4 ok -\n09:15 amber export a9 failed LATE\n'},
        turns=['Triage the incident in ops using the recorded event stream. Return the requested count, dispatch ID and code in order.'],
        expected=[2,'a1','LOCK']),
    'platform4': dict(files={
        'automation/review.yaml': '''name: release-audit
version: 1.0.0
on:
  manual: true
jobs:
  verify:
    runsOn: local
    steps:
      - run: npm test
  gate:
    needs: [verify]
    runsOn: local
    steps:
      - uses: builtin:approval
        with:
          approvers: [maintainer]
          timeout: 45m
  publish:
    needs: [verify]
    runsOn: local
    steps:
      - run: echo publish
''',
        'automation/policy.md': 'Each publication must depend directly on the approval job. Its dependency on verify is then transitive. Keep exactly one direct dependency. Preserve other lines byte for byte.'},
        target='automation/review.yaml',
        turns=['Apply the policy to the workflow under automation. Do not execute it. Give the affected job, its new direct dependency, and the approval timeout exactly as written.'],
        expected=['publish','gate','45m']),
    'platform5': dict(files={
        'adapter/options.json': document(id='local-sink',options=dict(directory='tmp',flushMs=25,compress=True)),
        'adapter/contract.md': 'Directory is relative to the project. Set directory to var/observations. flushMs must be a multiple of 40 from 40 to 800 inclusive. Compression is mandatory.',
        'adapter/request.md': 'Select the smallest allowed flush interval at least 215 ms. Preserve identity and all valid settings. No new options.'},
        turns=['Correct the adapter options using the contract and operator request under adapter. Return the directory and interval in milliseconds as an integer.'],
        target='adapter/options.json',expected=['var/observations',240],
        final=dict(id='local-sink',options=dict(directory='var/observations',flushMs=240,compress=True))),
    'platform6': dict(files={
        'events/rules.txt': 'Match completed CI failures on the primary branch trunk only. Ignore fork runs and bot authors. Deduplicate accepted deliveries by run and attempt, taking first accepted delivery in arrival order. Distinct attempts are distinct triggers.',
        'events/queue.tsv': 'id run attempt state result branch fork author\nu1 52 1 completed failure trunk no person\nu2 52 1 completed failure trunk no person\nu3 53 1 running failure trunk no person\nu4 54 1 completed failure trunk yes person\nu5 52 2 completed failure trunk no person\nu6 55 1 completed failure trunk no bot\nu7 54 1 completed failure trunk no person\nu8 56 1 completed failure next no person\nu9 53 1 completed success trunk no person\n'},
        turns=['Dry-run the event filter in events against the queue without triggering any operation. Give the admitted delivery ids in order separated by commas, then number of distinct admitted runs, then number of admitted attempts.'],
        expected=['u1,u5,u7',2,3]),
}

workflow = CASES['platform4']
workflow['final'] = workflow['files'][workflow['target']].replace('publish:\n    needs: [verify]', 'publish:\n    needs: [gate]')

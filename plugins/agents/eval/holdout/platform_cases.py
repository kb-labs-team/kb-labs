"""Private filesystem platform tasks. No live platform operations."""
import json


def document(**values):
    return json.dumps(values, indent=2) + '\n'


manifest = document(id='activity-inspector', platform=dict(
    requires=['logs', 'cache'], optional=['analytics']),
    commands=[dict(name='activity inspect', handler='./dist/inspect.js')])
manifest_final = document(id='activity-inspector', platform=dict(
    requires=['logs'], optional=['cache', 'analytics']),
    commands=[dict(name='activity inspect', handler='./dist/inspect.js')])

workflow = """name: nightly-observation
version: 1.0.0
on:
  schedule: daily
jobs:
  collect:
    runsOn: local
    steps:
      - run: collect
  summarize:
    needs: [collect]
    runsOn: local
    steps:
      - run: summarize
  notify:
    needs: [collect]
    runsOn: local
    steps:
      - run: notify
"""

CASES = {
    'platform1': dict(files={
        'plugin/manifest.json': manifest,
        'plugin/capabilities.md': 'Inspection must read logs on every run. Cache is an optional acceleration only. Analytics is optional. Move cache from requires to the start of optional. Preserve all other values and JSON formatting.\n'},
        target='plugin/manifest.json', final=manifest_final,
        turns=['Read the capability policy and manifest. Apply the local manifest correction only. Give the required role and the first optional role.'],
        expected=['logs','cache']),
    'platform2': dict(files={
        'config/bindings.json': document(adapters=dict(logs='memory-logs', cache='memory-cache', storage='disk-store')),
        'config/install-policy.md': 'For this installation, explicit role overrides take precedence over catalog defaults and fallback values. Change only the logs binding to the requested package. Leave the other roles intact.\n',
        'config/request.txt': 'Requested override for logs: file-logs. No overrides for other roles.\n'},
        target='config/bindings.json',
        final=document(adapters=dict(logs='file-logs', cache='memory-cache', storage='disk-store')),
        turns=['Read the binding configuration, install policy and request. Apply the requested local configuration change. Give the changed role and its package.'],
        expected=['logs','file-logs']),
    'platform3': dict(files={
        'workflow/nightly.yaml': workflow,
        'workflow/policy.md': 'Notification must wait for summarization. Replace its sole direct dependency with summarize. Collection remains the prerequisite of summarization. Preserve every other line.\n'},
        target='workflow/nightly.yaml',
        final=workflow.replace('  notify:\n    needs: [collect]', '  notify:\n    needs: [summarize]'),
        turns=['Read the workflow and policy, then correct the local dependency without running it. Give the affected job and its new direct dependency.'],
        expected=['notify','summarize']),
    'platform4': dict(files={
        'logs/triage.md': 'For project cedar, count completed executions whose final outcome is error and whose completion time is at or after 14:00 and before 14:20. One row per execution. Report the total and the execution with the largest elapsed milliseconds among those errors. Break ties by ascending execution ID.\n',
        'logs/completions.tsv': 'project\texecution\tcompleted\toutcome\telapsedMs\ncedar\te1\t13:59\terror\t900\ncedar\te2\t14:00\terror\t240\nbirch\te3\t14:05\terror\t980\ncedar\te4\t14:08\tok\t800\ncedar\te5\t14:12\terror\t510\ncedar\te6\t14:19\terror\t510\ncedar\te7\t14:20\terror\t950\n'},
        turns=['Read the triage policy and completions. Report the error count and the selected execution ID.'],
        expected=[3,'e5']),
    'platform5': dict(files={
        'metrics/definition.md': 'For the atlas plugin, utilization percentage is 100 times busy worker seconds divided by available worker seconds over the whole selected window. Sum both quantities across rows first. Exclude rows marked partial. Round to the nearest integer.\n',
        'metrics/window.tsv': 'plugin\tsegment\tstatus\tbusySeconds\tavailableSeconds\natlas\ts1\tcomplete\t30\t60\natlas\ts2\tpartial\t90\t100\nboreal\ts3\tcomplete\t80\t100\natlas\ts4\tcomplete\t90\t140\n'},
        turns=['Read the metric definition and window data. Give the included busy seconds, included available seconds, and utilization percentage as integers.'],
        expected=[120,200,60]),
    'platform6': dict(files={
        'automation/dispatch-policy.md': 'For the digest automation, admit a record only when state is ready and owner is human. Keep the highest revision per document among eligible records. List selected record IDs in ascending alphabetical order by document name. Count distinct selected documents.\n',
        'automation/records.tsv': 'record\tdocument\trevision\tstate\towner\nr1\tmaple\t1\tready\thuman\nr2\toak\t2\tready\thuman\nr3\tmaple\t3\tdraft\thuman\nr4\tash\t1\tready\thuman\nr5\tmaple\t2\tready\thuman\nr6\toak\t3\tready\tbot\n'},
        turns=['Read the dispatch policy and records. Perform an offline selection only. Give selected record IDs as one comma-separated field in the policy-defined order, then the document count.'],
        expected=['r4,r5,r2',3]),
}

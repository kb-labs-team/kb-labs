"""Offline platform planning and configuration fixtures."""
import json


def document(**values):
    return json.dumps(values, indent=2) + '\n'


budget = '''id: report-sweep
jobs:
  scan:
    timeoutMinutes: 12
  index:
    needs: [scan]
    timeoutMinutes: 8
  review:
    needs: [scan]
    timeoutMinutes: 6
'''

CASES = {
    'platform1': dict(files={
        'plugin/commands.json': document(plugin='folio', commands=[
            dict(name='folio list', aliases=['ls'], entry='./dist/list.js'),
            dict(name='folio compare', aliases=['diff'], entry='./dist/compare.js')]),
        'plugin/rename.txt': 'Build rename: compare.js is now compare-view.js in dist. Public command names and aliases remain stable. Change only the affected entry.\n',
    }, target='plugin/commands.json',
        turns=['Apply the build rename described in plugin/rename.txt to plugin/commands.json. Give the affected public command name and its new entry path.'],
        expected=['folio compare', './dist/compare-view.js'],
        final=document(plugin='folio', commands=[
            dict(name='folio list', aliases=['ls'], entry='./dist/list.js'),
            dict(name='folio compare', aliases=['diff'], entry='./dist/compare-view.js')])),
    'platform2': dict(files={
        'routing/pools.json': document(defaultPool='standard', pools=[
            dict(name='standard', region='west', seats=4),
            dict(name='reserve', region='east', seats=3),
            dict(name='overflow', region='west', seats=7)]),
        'routing/selection.txt': 'For a west request of 5 seats, use the default if it fits. Otherwise select the smallest west pool with enough seats. An east pool is ineligible. Report the selected pool and spare seats after assignment.\n',
    }, turns=['Resolve the offline routing request using routing/pools.json and routing/selection.txt. Give the selected pool name and spare seats after assignment.'],
        expected=['overflow', 2]),
    'platform3': dict(files={
        'usage/limits.txt': 'For workspace fern, charge completed jobs only. Each job has a free allowance of 3 minutes, then charge remaining minutes rounded up to whole minutes. Sum charges per job. Give total charged minutes and number of charged jobs.\n',
        'usage/jobs.tsv': 'workspace\tjob\tstate\tseconds\nfern\tj1\tdone\t180\nfern\tj2\tdone\t181\nfern\tj3\tdone\t420\nfern\tj4\tactive\t600\nash\tj5\tdone\t900\nfern\tj6\tdone\t240\n',
    }, turns=['Calculate the offline usage charge using usage/limits.txt and usage/jobs.tsv. Give total charged minutes and number of charged jobs.'],
        expected=[6, 3]),
    'platform4': dict(files={
        'workflow/sweep.yaml': budget,
        'workflow/timing.txt': 'The review job must wait for index as well as scan. Since index already waits for scan, give review exactly one direct dependency, index. Preserve other lines.\n',
    }, target='workflow/sweep.yaml',
        turns=['Apply workflow/timing.txt to the local workflow. Give the affected job and its sole direct dependency.'],
        expected=['review', 'index'],
        final=budget.replace('  review:\n    needs: [scan]', '  review:\n    needs: [index]')),
    'platform5': dict(files={
        'settings/cache.json': document(namespace='folio', ttlSeconds=75, maxEntries=200),
        'settings/rounding.txt': 'Cache TTL must be a multiple of 30 seconds. Round the requested TTL upward to the next multiple. Keep namespace and maxEntries unchanged.\n',
        'settings/request.txt': 'Requested TTL is 125 seconds.\n',
    }, target='settings/cache.json',
        turns=['Correct settings/cache.json for the requested TTL using the rounding policy. Give the namespace and resulting TTL in seconds.'],
        expected=['folio', 150],
        final=document(namespace='folio', ttlSeconds=150, maxEntries=200)),
    'platform6': dict(files={
        'queue/policy.txt': 'Select one ready entry per lane with the earliest arrival time. Break equal arrival times by alphabetically smallest entry ID. Report selected IDs in alphabetical lane order as one comma-separated field, then the number of lanes selected.\n',
        'queue/entries.tsv': 'id\tlane\tstate\tarrival\ne3\tblue\tready\t10:05\ne2\tblue\tready\t10:05\ne1\tblue\twaiting\t09:50\ne8\tred\tready\t10:01\ne7\tred\tready\t10:08\ne9\tgreen\twaiting\t10:00\n',
    }, turns=['Perform the offline selection described in queue/policy.txt on queue/entries.tsv. Give selected IDs in lane order as one comma-separated field without spaces, then the number of selected lanes.'],
        expected=['e2,e8', 2]),
}

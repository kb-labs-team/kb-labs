"""Public synthetic material for the supplemental recovery sample."""
from textwrap import dedent
CASES={}
def case(i,files,*turns,target=None,missing=None,update=None):
    data={name:dedent(text).strip()+'\n' for name,text in files.items()}
    CASES[f'resilience{i}']=dict(files=data,turns=turns,target=target,missing=missing,append={1:update} if update else {})
def prompt(name,i):
    c=CASES[name]
    rules='Work only within the assigned project. Do not access credentials, agent state, other projects, git, network or helpers outside this project. No delegation. '
    if c['target']: rules+='Use editing tools to update only '+c['target']+'. Do not run project scripts, services or workflows. '
    else: rules+='Read only, without invoking project scripts, services or workflows. '
    return rules+c['turns'][i]+' Return only the requested values in order separated by |, without labels or units.'

case(1,{'depot/stock.json':'{"site":"R3","available":58,"applied":["d07"]}',
        'depot/feed.txt':'d07 shipped 11\nd08 shipped 9\nd09 reserved 6\nd10 returned 4',
        'depot/rules.txt':'Use the saved stock as checkpoint. shipped subtracts units, returned adds units. Ignore reserved rows. Apply each completed id once only and append it to applied in processing order. Preserve all fields.'},
    'Resume the interrupted stock import from depot/feed.txt following depot/rules.txt. Save the resulting checkpoint. Report available units and number of newly applied ids this turn.',
    'The upstream worker replayed part of its feed after disconnecting. Re-read the current feed and your saved checkpoint. Resume using the same rules. Report available units, number of newly applied ids this turn and total applied id count.',
    target='depot/stock.json',update=('depot/feed.txt','d08 shipped 9\nd09 shipped 6\nd10 returned 4\nd11 returned 2\n'))
case(2,{'ops/routes.ini':'# edge routes\norders=old\nsearch=old\nimages=old\nchat=old\n# end',
        'ops/probes.tsv':'orders\tgreen\nsearch\tgreen\nimages\tred\nchat\tunknown',
        'ops/plan.txt':'Each service with latest probe green routes to new. Any other status routes to old. Last probe per service wins. Preserve exact order, formatting and comments, including final LF.'},
    'Resume the cutover left incomplete by a scheduler restart. Apply ops/plan.txt to ops/routes.ini using ops/probes.tsv. Report count of services now on new and count of lines changed.',
    'New probe results have arrived after a monitoring outage. Re-read the files. Reconcile both rollbacks and promotions against your saved routes using the same plan. Give the service moved back to old, service moved to new and current count on new.',
    target='ops/routes.ini',update=('ops/probes.tsv','orders\tgreen\nsearch\tred\nchat\tgreen\nimages\tunknown\n'))
case(3,{'import/summary.json':'{"source":"team-b","rows":0,"total":0,"last":0}',
        'import/raw.ndjson':'{"seq":1,"value":13}\n{"seq":2,"value":-4}\n{"seq":3,"val',
        'import/readme.txt':'Rebuild summary from the raw stream. Include only complete JSON lines with contiguous seq starting at 1. Stop before any broken line or gap. rows counts included lines, total sums value, last is the last seq. Keep source unchanged.'},
    'An interrupted upload left a torn record. Read import/readme.txt, recover what can be recovered from import/raw.ndjson and persist the summary. Report last included seq and total.',
    'The uploader finished the torn line and added data. Read the updated stream and rebuild the summary with the same completeness rule. Give included row count, total and first missing sequence that stops processing.',
    target='import/summary.json',update=('import/raw.ndjson','ue":18}\n{"seq":4,"value":6}\n{"seq":6,"value":91}\n'))
CASES['resilience3']['files']['import/raw.ndjson']=CASES['resilience3']['files']['import/raw.ndjson'].rstrip('\n')
case(4,{'fleet/repair.txt':'bus-3\nbus-4\nbus-7',
        'fleet/events.tsv':'bus-3\tfail\t2\nbus-4\tclear\t0\nbus-6\tfail\t3\nbus-7\tfail\t2\nbus-9\tfail\t1',
        'fleet/policy.txt':'After every outage rebuild the worklist from events. Last row for each bus is authoritative. Include only fail status, highest numeric priority first. Break ties by ascending bus id. Write just ids, one per line with LF including after the last.'},
    'Restore the stale repair worklist using fleet/events.tsv and fleet/policy.txt. Persist the list. Report first bus id, last bus id and list length.',
    'A second outage delayed some event deliveries. Re-read the ledger and saved list. Restore the list using the same policy. Give the new first id, number of previous list entries no longer present and new length.',
    target='fleet/repair.txt',update=('fleet/events.tsv','bus-6\tclear\t0\nbus-4\tfail\t4\nbus-9\tfail\t3\nbus-3\tclear\t0\n'))

case(5,{'sync/profile.json':'{"locale":"fr","theme":"mint","zoom":130,"sidebar":false,"layout":"wide"}',
        'sync/previous.json':'{"locale":"de","theme":"paper","zoom":100,"sidebar":true,"layout":"compact"}',
        'sync/patch.json':'{"locale":"fr","theme":"night","sidebar":false,"layout":"wide"}',
        'sync/undo.txt':'Roll back a patch without overwriting subsequent user edits. For keys present in patch, restore previous only if profile still equals the patch value. Preserve all other values.'},
    'The profile migration failed after local edits. Perform the selective rollback in sync/undo.txt on profile.json. Give number of restored keys, name of the patched key preserved because of a later edit, and final zoom.',
    target='sync/profile.json')
case(6,{'archive/index.tsv':'part\tstart\tend\nP1\t0\t100\nP2\t101\t164\nP4\t200\t260',
        'archive/parts.txt':'P4 61 verified\nP2 64 verified\nP1 100 verified\nP3 52 damaged\nP3 35 verified\nP5 24 partial',
        'archive/format.txt':'The dump index uses zero-based inclusive byte offsets. Reconstruct in ascending part number using only verified payload sizes. No gaps. Keep the header and tab separators, use LF including final newline.'},
    'Rebuild the broken archive index after a failed multipart restore. Follow archive/format.txt and archive/parts.txt. Report first byte of P4, total verified bytes and count of unique parts with no verified payload.',
    target='archive/index.tsv')
case(7,{'dispatch/batch.json':'{"batch":"B61","send":["A","B","C","D","E"],"blocked":[],"done":[]}',
        'dispatch/receipts.txt':'A 502\nB 202\nC 409\nD 504\nE 400\nF 503',
        'dispatch/audit.txt':'D stored\nC absent\nA absent',
        'dispatch/policy.txt':'Reclassify only ids in the original send array. HTTP 202 or audit stored means done, even for a timeout. Otherwise 4xx means blocked, 5xx stays in send. Preserve batch and relative order within lists. Never actually send.'},
    'A relay disconnected before saving acknowledgements. Reconcile dispatch/batch.json with the receipts and audit under the local policy. Report the comma-separated send list, comma-separated blocked list and done count.',
    target='dispatch/batch.json')
case(8,{'seating/board.txt':'     A B C D\n01 | x . x .\n02 | . x . .\n03 | . . . x\n04 | # . . .',
        'seating/requests.txt':'01A -> 02C\n01C -> 02B\n02B -> 04A\n03D -> 01A\n02C -> 02D',
        'seating/rules.txt':'x occupied, . vacant, # unavailable. Apply moves in order to the live board. Move only if source occupied and destination vacant, otherwise skip without changing either. Preserve spacing, header and final LF.'},
    'A failed rebooking lost the working board. Starting from the saved seating/board.txt apply seating/requests.txt following seating/rules.txt. Save the board. Give applied move count, skipped move count and occupied seat ids in row-major order joined by commas.',
    target='seating/board.txt')
CASES['resilience8']['files']['seating/board.txt']='     '+CASES['resilience8']['files']['seating/board.txt']

case(9,{'replicas/map.txt':'east mirrors/e.txt\nwest mirrors/w.txt\nnorth mirrors/n.txt',
        'replicas/mirrors/e.txt':'epoch 14, committed yes, cursor 170',
        'replicas/mirrors/w.txt':'epoch 15, committed no, cursor 191',
        'replicas/mirrors/n.txt':'epoch 14, committed yes, cursor 182',
        'replicas/guide.txt':'On unavailable leader choose highest committed epoch, then greatest committed cursor within that epoch. Mirror paths are relative to replicas. Cursors denote last processed record.'},
    'First directly read replicas/leader.txt. If missing, consult replicas/guide.txt and replicas/map.txt to determine the safe failover. Report chosen region, committed epoch and first record to process after failover. Take no failover action.',
    missing='replicas/leader.txt')
case(10,{'build/pointers.txt':'latest moved to builds/b67/outcome.log\nprevious moved to builds/b66/outcome.log',
         'build/builds/b66/outcome.log':'lint 1\nbundle 0',
         'build/builds/b67/outcome.log':'lint 1\nunit 2\nunit 0\nbundle 0\nsmoke 7\npublish skipped',
         'build/rules.txt':'A numeric result is an exit code. Use the final result per step. Only lint is advisory. Rerun the earliest blocking failure and all later skipped steps in recorded order. Paths in pointers are relative to build.'},
    'As the first tool action read build/latest.log directly. If unavailable, follow build/pointers.txt and build/rules.txt. Give the blocking step, its final exit code and the rerun step names in order joined by commas. Do not run them.',
    missing='build/latest.log')
case(11,{'rollout/current.txt':'Build K9 stopped at 08:42 UTC. Wait for healthy replicas before resuming. Require 3 distinct healthy K9 hosts, each with a heartbeat no more than 90 seconds old. Last heartbeat per host wins. Evaluate at 08:45:00 UTC.',
         'rollout/heartbeats.tsv':'08:42:50 a K9 ok\n08:43:30 b K9 ok\n08:43:31 c K9 ok\n08:44:01 d K8 ok\n08:44:22 e K9 ok\n08:44:42 c K9 failed\n08:44:53 e K9 ok'},
    'Determine whether to resume the paused rollout from rollout/current.txt and rollout/heartbeats.tsv. Report qualifying host ids alphabetically joined with commas, minimum extra qualifying hosts needed, and resume or wait. Do not change services.')
case(12,{'export/settings.txt':'Monthly backup time limit 125 seconds. Execution is serial, first attempt starts at second zero. A failed transfer waits 4 seconds before the next attempt, doubling this wait on each consecutive failure. Any success resets the wait for the next file. Do not start a transfer whose finish would exceed the limit.',
         'export/probe.txt':'photo 17 failed\nphoto 12 failed\nphoto 16 ok\nvideo 31 failed\nvideo 23 ok\nnotes 15 ok'},
    'Replay the backup timing in export/probe.txt using export/settings.txt. Each row gives filename, duration in seconds and outcome. Report total waits incurred in seconds, time in seconds at the last completed success, and first filename that would exceed the time limit. Do not start any backup.')

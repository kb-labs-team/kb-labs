# Compare a harness change against Native and Codex

Use this screen to reject an idea cheaply before a full evaluation. It uses
eight familiar E12 tasks, two each for code, memory, project files and
recovery. Every task has three isolated projects. The [runner](screen.py)
executes one agent at a time, cycling through all six orders before
repeating any order. Order counts can differ by one. Each attempt counts,
including a timeout or a terminal answer that fails an independent check.

## Run an isolated comparison

Use Node 24, Python 3.11 or later, the installed workspace dependencies,
Codex CLI and a configured local VibeProxy on port 8317. Run from
`plugins/agents`. Provide two disposable copies of the same offline
[installation](../independent/evaluate.py) with internal packages resolved
within their own roots, a writable project area and identical tier settings.
Both copies must map the small tier to gpt-6-luna. Never point them at a
live project. Set BASE, CANDIDATE and OUTPUT to distinct absolute paths.
OUTPUT must be an existing private directory outside the installations.

```bash
python3 -B eval/experiments/test_screen.py
python3 -B eval/parity/run_parity.py controls
node eval/experiments/prompt-build.mjs "$OUTPUT/control"
node eval/experiments/prompt-build.mjs "$OUTPUT/short" eval/experiments/short.txt
```

The two builds read the same source. The build hook replaces only the
literal returned by buildStaticPrompt in the second bundle. Compare
the control with the disposable baseline before copying the alternative.
Confirm that the diff is confined to the instructions. Both output
directories must be new.

```bash
set -e
cmd=cli/commands/run.js
cmp "$OUTPUT/control/$cmd" "$BASE/plugins/agents/dist/$cmd"
cmp "$BASE/plugins/agents/dist/$cmd" "$CANDIDATE/plugins/agents/dist/$cmd"
cp "$OUTPUT/short/$cmd" "$OUTPUT/short/$cmd.map" "$CANDIDATE/plugins/agents/dist/cli/commands/"
nice -n 16 python3 -B eval/experiments/screen.py "$BASE" "$CANDIDATE" "$OUTPUT/results"
python3 -B eval/experiments/score.py "$OUTPUT/results"
```

Expect 24 attempts. A finished run must have matching manifests. The
runner checks the frozen suite, local builds, model observations and
Codex executable. Installation hashes exclude mutable runtime state
and external dependencies. Keep dependencies fixed. The two Native arms
use the same CLI tool policy per task. Codex uses its own sandbox and
Responses instead of Messages. Compare Native to itself for attribution.
All three use the same requested model and high reasoning effort.

## Read the result

- A solved task requires every turn to pass the [grader](../independent/suite.py).
  `completedWrong` means the process returned an answer that failed
  at least one check. Inspect the trace before attributing a false claim.
- `perSolved` divides the cost of all attempts by verified outcomes.
  `shared` includes only tasks solved by all three agents. Count reports
  separately. A shell command can include multiple operations.
- Native usage is per call. Codex counters accumulate across resumed
  turns. Unknown cache counters give lower and upper bounds on fresh
  input. Missing turn usage suppresses token ratios. Treat timing and
  cache as observations on this host. Neither establishes billing.
- To inspect the composition of Native requests, run
  `python3 -B eval/experiments/footprint.py "$OUTPUT"/results/*/base/project/.kb/agents/sessions/*/context-snapshots.json`.
  It needs adjacent events.ndjson files. Counts use the existing
  character-based estimates. Each snapshot contributes once, including
  repeated cached prefixes. The recorder retains the last 100 per
  session. The unused count covers local definitions with no invocation
  anywhere in that session. It cannot predict savings from hiding tools.

A positive screen only qualifies a change for independent tasks. Check
the effect on each family, completion errors and authorization before
considering cost. Preserve all failed trials. Keep raw logs, local
configuration, session state and Codex homes in private artifact storage.

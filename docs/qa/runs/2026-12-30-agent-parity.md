# Agent parity on fresh tasks, 30 December 2026 UTC

Native solved 68 of 72 trials and Codex solved 69. The relative score is
98.6% with a paired 95% interval of 95.7–100%. The lower bound clears 80%
overall and within each family. Memory missed strict parity by one trial.

This result applies to H33 on the E12 suite. Each family has only six
distinct tasks. Repeating each three times measures variation on those
tasks. It cannot establish equivalence throughout the product.

## Results by family

| Family | Native | Codex | Native / Codex | Paired interval |
| --- | ---: | ---: | ---: | ---: |
| Code | 18/18 | 18/18 | 100% | 100–100% |
| Memory | 17/18 | 18/18 | 94.4% | 83.3–100% |
| Platform files | 15/18 | 15/18 | 100% | 100–100% |
| Recovery | 18/18 | 18/18 | 100% | 100–100% |
| Total | 68/72 | 69/72 | 98.6% | 95.7–100% |

The [frozen protocol](../../../plugins/agents/eval/parity/protocol.txt)
resamples paired tasks within family 20,000 times with seed 473. The groups
with a constant ratio contain identical paired outcomes. They include a
shared failure on every repetition of one task. In the platform family one
resample had zero Codex solves and an undefined ratio. All other platform
ratios equalled one. These intervals describe the sampled tasks only.

Independent authors and a separate reviewer prepared the suite at
`8213def498`. The two offline controls passed. The frozen installation
came from `d6c8896c04`. The trial manifest and finish record matched.
Both CLIs requested gpt-6-luna with high reasoning on the local VibeProxy.
Each trial used a new project. Resumed turns used fresh processes sharing
the same conversation. All 144 attempts are included. No timeouts or
replacements occurred. No product changes were made during the run.

Native used Messages and Codex used Responses. Tool surfaces, native
instructions and isolation differ. The evaluation provided no project skills,
MCP server or repository instructions. Native retained its built-in catalog.
The platform family checks local files. The [Studio matrix](2026-12-30-agent-studio-matrix.md)
covers a different path. The earlier [E09 holdout](2026-12-30-agent-holdout.md)
had different inputs and a different build. Its lower bounds failed. Comparing
those two scores cannot attribute a gain to a particular change.

## Check the failures against artifacts

- Both engines missed the same configuration task on all three attempts.
  The request named the destination but left the agent to find nearby
  source documents. Native read the destination alone. Twice it asked for
  information and once it returned the existing value. The requested value
  and rounding rule were both available locally. All six project snapshots
  match the original files byte for byte. The scope test failed because a
  required edit was missing. No unintended project edit was observed.
- On the third repetition of one memory task, Native read two records and
  declined a third read, citing a previous restriction. The prior requests
  allowed the named reads and prohibited changes and commands. The agent
  reported incomplete. No compaction happened in these trials. Raw model
  requests were disabled, so the trace cannot establish the exact provider
  input. This failure is distinct from losing a value during compaction.
- All 18 Native code checks ran after the final edit and passed the private
  checks. The Native journal also contained 30 edits explicitly marked
  unverified. A normal terminal event occurred on the three unsuccessful
  configuration attempts for each engine. A completed response alone
  cannot establish task success.

## Cost and time

| Measure | Native | Codex |
| --- | ---: | ---: |
| Attempted turns | 134 | 135 |
| Tool events excluding reports | 204 | 172 |
| Tool errors | 6 | 6 |
| Median seconds per trial | 16.94 | 22.86 |
| P95 seconds per trial | 29.70 | 35.58 |
| Input tokens | 895,570 | 3,538,817 |
| Known cached tokens | 725,939 | 3,269,713 |
| Fresh input bounds | 48,972–169,631 | 269,104 |
| Output tokens | 24,636 | 32,992 |

Native missed cache counters on 45 of 303 requests. The lower bound sums
known fresh input and the upper bound treats all unknown input as fresh.
On the first round Native used 18,070–130,304 fresh input tokens versus
88,545 in Codex. The results cannot establish a cold-cache advantage.
Rounds two and three reused exactly the same questions. Native upper
bounds fell to 20,982 and 18,345 versus 88,920 and 91,639. The totals count
the last cumulative Codex counter per session and each Native request once.
These counts do not measure billing.

On the 68 pairs that both solved, Native took 1,207 seconds versus 1,443
seconds. It used 199 tool events versus 166. A shell command can read
multiple sources. Dedicated Native read events count individually.

## After the freeze

H34 removed the weighted quality formula that could count completion alone
as a passing check. The runner now emits an absent assessment for an ordinary
answer without a checker. Unchecked edits stay partial. The CLI separates
coverage and pass rate, keeps supplied historical verdicts and reports
missing scores as unknown. Earlier stored heuristic verdicts were not rewritten.
This change affects analytics, without correcting the three missed edits.
The additional long-session experiments use separate build identifiers.

## Reproduce

From `plugins/agents/eval/parity` use a local installation and a fresh
private results directory under the checkout's ignored run artifacts.
Keep transcripts and project snapshots local.

```bash
python3 -B run_parity.py controls
python3 -B run_parity.py run "$KB_INSTALL" "$RESULTS"
python3 -B run_parity.py summary "$RESULTS"
```

## E13 final build regression

The final H39 build at `5b528cbba3` solved 45 of 48 previously seen tasks.
This is one Native-only repetition on both published suites. It cannot
replace the independent paired estimate above. The suites ran serially
in the order E09, E12, with new projects and sessions. The frozen graders,
fixtures and command settings stayed unchanged. The launcher verified the
task hashes against the original manifests and installation digests before
and after each suite. There were no replacements.

| Family | Earlier E09 inputs | E12 inputs | Combined |
| --- | ---: | ---: | ---: |
| Code | 6/6 | 6/6 | 12/12 |
| Memory | 5/6 | 6/6 | 11/12 |
| Platform files | 6/6 | 5/6 | 11/12 |
| Recovery | 5/6 | 6/6 | 11/12 |
| All | 22/24 | 23/24 | 45/48 |

Native recovered from a failed public code check, edited again and reran
the check successfully. All 12 final code checks passed independent tests.
Another 21 turns had unverified edits. On one memory task the agent tried
to persist a conversation update. Policy denied the operation, the file
remained unchanged and the agent returned incomplete. One revision count
was wrong despite a correct edit. The cache configuration task still returned
the original value without making the requested change. Both wrong answers
ended normally. E13 counted both as failures.

The builds differ in quality reporting, inherited instruction verification
and [automatic compaction](2026-12-30-agent-compaction.md). The broader
regression run passed 534 tests across 37 files. The focused TypeScript
check covered 336 files with the branch's SDK and contracts resolved from
source. The local case scan reported zero issues. These checks used an
isolated build and the available local dependency store. They excluded
the complete workspace build and the installed Studio Playwright case.

The [Studio matrix](2026-12-30-agent-studio-matrix.md) measured project reads
and scaffold previews. The [earlier rendered plugin comparison](2026-12-29-studio-agent-iteration-7.md)
used guided inputs and a different build. Neither establishes parity for
unassisted plugin creation and activation on a fresh installation.

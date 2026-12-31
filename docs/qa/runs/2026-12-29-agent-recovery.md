# Agent recovery comparison, 29 December 2026

Native solved 27 of 36 attempts and Codex solved 31. The paired ratio was 87.1% with a 95% task-cluster bootstrap interval of 64.7% to 114.3%. The 80% target remains unconfirmed. This rerun measures recovery with familiar fixtures. It does not certify performance on new coding, memory, platform or Studio tasks.

## Reproduce the comparison

Use the [frozen protocol](../../../plugins/agents/eval/recovery/protocol.txt) at `b04d0fc121` and an isolated platform installation with the agent bundle at `1262231dc9` (H02). The CLI and VibeProxy adapter used the cached 2.124.0 build. Configure its small tier to use `gpt-6-luna` with reasoning effort enabled. Run the two engines sequentially through the same local proxy. Each pair uses equivalent task inputs, with Native using Messages and Codex using Responses. The permission modes differ as described in the protocol. Codex may populate its local plugin catalog during startup. This adds disk and network overhead outside the requested task.

From the workspace root set `KB_INSTALL` to the absolute path of that isolated installation. Use a fresh label on every execution.

```bash
cd plugins/agents/eval/recovery
python3 -B run.py --dry-run
python3 -B test_results.py
python3 -B run.py --label recovery-recheck --engine both --effort high --timeout 180 \
  --cli "$KB_INSTALL/cli/bin/dist/bin.js" --kb-cwd "$KB_INSTALL" \
  --kb-env KB_PLATFORM_ROOT="$KB_INSTALL" --kb-env NODE_OPTIONS=--max-old-space-size=620
python3 -B results.py runs/recovery-recheck --kb-input fresh
```

The analysis at `96161b6526` checks the suite digest, prompt and fixture manifests, repeated attempts and pair order. It estimates the interval by drawing 20,000 samples of 12 whole task clusters with replacement. Each cluster retains all three pairs. No trial timed out. Both engines passed 23 pairs, only Native passed four, only Codex passed eight, and both failed one.

| Run | Native | Codex | Native / Codex | 95% interval |
|---|---:|---:|---:|---:|
| Earlier recovery6 | 29/36 | 33/36 | 87.9% | 69.4% to 106.5% |
| H02 round 1 | 9/12 | 10/12 | | |
| H02 round 2 | 9/12 | 10/12 | | |
| H02 round 3 | 9/12 | 11/12 | | |
| H02 combined | 27/36 | 31/36 | 87.1% | 64.7% to 114.3% |

## What failed

Seven Native attempts and five Codex attempts completed but failed independent checks. The grader leaves these failures in the denominator. The two remaining Native failures stopped before finishing the task.

| Native failure | Attempts | Observation |
|---|---:|---|
| Incorrect summary after correct work | 3 | The stock import added two IDs and reported zero. Two rollbacks restored three keys but reported four and two. |
| Incorrect first action | 3 | The agent searched for a tool before the required direct read. The final answers were correct. |
| Incorrect file and answer | 1 | The seating update lost a reservation. |
| Premature stop | 1 | The agent declared missing rollback inputs before listing the directory. |
| Incorrect rejection | 1 | After two valid edits, an identical replacement triggered an unresolved failure. The first checkpoint stopped the rest of that trial. |

Codex completed three trials with incorrect files and two with correct files but incorrect answers. Native exposed 34 turns with unverified changes. No independent execution profile was selected for these data edits. A successful process exit or read-back does not provide an independent correctness signal.

## Resource use

| Engine | p50 per task | p95 per task | Tool calls | Reported cache reads | Input less known cache | Output |
|---|---:|---:|---:|---:|---:|---:|
| Native | 27.0 s | 53.9 s | 265 | 639,286 | 133,939 | 19,454 |
| Codex | 28.7 s | 43.9 s | 139 | 1,788,846 | 134,405 | 20,667 |

The timer includes all CLI turns per attempt. Native can use several file tools where Codex uses a single shell command. The Messages adapter in H02 exported fresh input separately and omitted cache creation from the event stream. Cache reads were absent in 28 of 221 Native usage records. The corrected Codex figures use 36 session totals. The original sum over 48 cumulative turn records counted resumed input and output twice. The final session counters agree with per-request records. These figures cannot establish a monetary saving. Use `--kb-input total` for the older recovery6 data or the corrected adapter from H03 onward.

## Follow-up changes

H03 preserves per-call errors in Messages and includes cache creation and reads exactly once. H04 passes a separate blocker through output validation. H05 handles reasoning effort on configured tier models. H06 preserves a current write after an exact redundant edit and leaves earlier failures unresolved. The H02 comparison excludes all four changes. The fixed regressions receive no retrospective pass credit.

## Tool discovery follow-up

The [six-pair CLI diagnostic](../../../plugins/agents/eval/discovery.py) at `edb3f1531f` uses four direct tasks and two deferred searches. A pass requires the requested first action, a successful operation, the expected answer and unchanged project files. Each comparison used the same H06 agent bundle and test digest, one worker and fresh projects. The results below are separate from the recovery scores.

| Comparison | Passed | Correct first route | Calls | Total elapsed |
|---|---:|---:|---:|---:|
| H06 control, first run | 3/6 | 5/6 | 17 | 101.70 s |
| H07 instruction change | 4/6 | 5/6 | 27 | 124.39 s |
| H06 control, second run | 4/6 | 5/6 | 18 | 103.40 s |
| H08 project-relative search | 5/6 | 5/6 | 8 | 55.05 s |

H07 failed a deferred control and increased calls. Commit `6d228351b` reverted it. The experiment exposed a separate traversal defect. Absolute paths let an excluded parent such as `.kb` or `dist` hide every file in a valid project. H08 fixed the search root. In the second comparison the two affected tasks required eleven calls with H06 and four with H08. Both H08 searches passed. The earlier recovery and transfer traces contain no calls to the three affected tools.

H08 lost the fallback case during CLI startup. A local host log recorded a missing `llm-router/dist/index.js` entry before any model request. The dependency cache was shared with an active build and the entry's modification time coincided with the failure. Neither the timing nor the six-pair comparison establishes an overall speedup. Two extra diagnostic attempts both answered correctly. Only one followed the requested first action. Both remain outside the table. The acceptance rule for changing discovery instructions remains unsatisfied. The search fix has independent regression coverage in [S-491.68](../scenarios/S-491-agent-tool-input-recovery.md).

With two built installations and distinct unused output paths, run from the workspace root.

```bash
python3 -B plugins/agents/eval/discovery.py "$H06_INSTALL" "$H08_INSTALL" \
  "$PWD/.kb/run-artifacts/discovery-recheck"
```

For the next full comparison, pin the CLI, runtime dependencies and adapter binaries for the entire run. Keep both startup failures and out-of-order actions visible. Use a fresh independent sample for each of the four families before drawing a conclusion about the target.

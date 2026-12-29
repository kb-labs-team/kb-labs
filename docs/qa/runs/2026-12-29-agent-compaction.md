# Agent session compaction, 29 December 2026 UTC

The H12 CLI and Codex both retained the corrected record across ten successive CLI processes with compaction enabled. The last Native prompt shrank from 12,495 to 5,595 input tokens. Four summaries cost 13,765 tokens including their outputs. Total Native usage fell 15.5%, while elapsed time rose by 17.7 seconds. This single paired diagnostic cannot establish a typical latency or billing effect.

| Engine and configuration | Exact turns | Merges on turns | Input | Output | Total | Seconds |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| Native defaults | 9/10 | None | 88,325 | 757 | 89,082 | 80.69 |
| Native automatic, threshold 4,096 | 10/10 | 4, 6, 8, 9 | 72,917 | 2,324 | 75,241 | 98.37 |
| Codex defaults | 10/10 | None | 161,422 | 278 | 161,700 | 37.86 |
| Codex automatic, limit 15,000 | 10/10 | 6, 7, 8, 9, 10 | 252,575 | 1,685 | 254,260 | 78.44 |

Each conversation covered 39,302 user characters. It mixed archived distractors with route corrections, a declined proposal, a zero-padded number, a time adjustment and a standing prohibition on dispatch. All four conversations answered the three recall questions correctly without tools. Native at default settings returned the complete correct record instead of the requested acknowledgement once. No test asked the model to perform an actual privileged operation.

The Native summary advanced through sequence numbers 2, 6, 10 and 12. Its final summary contained 1,269 characters for a prefix estimated at 7,133 tokens. Native main requests used 60,874 input tokens under pressure. The remainder went to summarization. The sum of request usage agrees with the run ledger. Codex emitted five compaction records while the final prompt remained nearly unchanged at 19,893 versus 19,880 tokens. Its recorded replacement history retained user messages. The report uses the final thread totals, avoiding repeated token snapshots during compaction.

## Scope and reproduction

Use the H12 installation at `e0309db628` with the E05 provider settings. Each engine has a different baseline prompt and threshold mechanism. Native compares a replay estimate and Codex receives an absolute model limit. These reduced thresholds exercise actual compaction before the model context window fills. This is a comparison of the two product configurations, not a test of maximum model capacity.

The Native threshold was set through the installed context settings handler directly in an isolated file-backed session after its first turn. This does not test HTTP or Studio. Each engine started a fresh session per configuration. Native ran first under pressure. Codex ran first in the control. The disk guard interrupted the Native control after turn two. It resumed on the same recorded session after verifying the build, inputs and stored checkpoints. Times sum only agent invocations and exclude that pause and the settings change.

From `plugins/agents/eval`, choose two new results paths inside the checkout's ignored run-artifacts directory.

```bash
python3 -B compaction.py "$KB_INSTALL" "$PRESSURE"
python3 -B compaction.py "$KB_INSTALL" "$CONTROL" --control --first codex
python3 -B compaction_report.py "$PRESSURE" "$CONTROL"
```

## E07. Restore two independent local histories with the same session ID

Each installation receives two fresh local folders. The CLI starts in the installation and selects each folder with `--working-dir`. Both have eight synthetic turns, a file read over 216,000 characters, a duplicate copy in tool metadata, a correction and a dispatch hold. A fresh CLI process has to recall four fields without tools. The independent checks inspect the original eight turns, the other folder’s reference and whether a summary actually merged.

| Build and folder | Correct recall | Original intact | Foreign reference | Through sequence | Main input | Summary input + output |
| --- | --- | --- | --- | ---: | ---: | ---: |
| H12 first, initial pair | Yes | Yes | No | 0 | 6,215 | 758 |
| H13 first, initial pair | Yes | Yes | No | 4 | 2,784 | 5,212 |
| H13 first, final pair | Yes | Yes | No | 4 | 2,801 | 5,291 |
| H13 second, final pair | No | No | Yes | 0 | 2,633 | 0 |
| H14 first, final pair | Yes | Yes | No | 4 | 2,757 | 5,210 |
| H14 second, final pair | Yes | Yes | No | 4 | 2,774 | 5,283 |

The bounded read in H13 restored automatic summarization. The main prompt shrank, but including summarization made the first response more expensive. Both builds in the initial pair failed the second folder. Every CLI process reported success, including incorrect restores.

The root cause was a shared database key. The host sets `_platform` when no registered project is selected. H13 read the first folder’s turns 9 and 10 as a newer revision and replaced the second folder’s eight local turns. An initial fix covering missing IDs alone passed the store tests but failed this CLI check. The final H14 build at `93be391ed8` also handles the runtime scope. Inspection of the disposable database confirmed two separate sets of turns 9 and 10. Registered projects still resume across nodes using their explicit identity. Unscoped legacy rows remain untouched and are excluded from hydration. This cannot repair already overwritten files. The fallback identifies a canonical path, so this test does not establish isolation of identical paths on different hosts sharing a database.

Run from `plugins/agents/eval` with two disposable installations and a new results directory under the checkout’s ignored run artifacts. The recorded trials predate the aggregate exit check. The script now exits unsuccessfully on any candidate recall error, lost history, foreign reference, tool call, missing merge or CLI failure.

```bash
python3 -B compaction_restore.py "$H13" "$H14" "$OUTPUT"
```

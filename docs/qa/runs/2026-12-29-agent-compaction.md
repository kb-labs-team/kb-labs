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

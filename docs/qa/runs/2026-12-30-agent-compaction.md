# Keeping earlier decisions across automatic summaries, 30 December 2026 UTC

The retained change at `5b528cbba3` passed 20 of 20 checkpoints in two
fresh sessions. Both sessions applied four automatic summaries. The comparison
build passed 19 of 20. Both runs use the same synthetic conversation, so the
difference is one checkpoint. A larger set of conversations could change it.

## Failure and change

A long conversation established a record and a prohibition. Later turns
updated individual fields, rejected a suggestion, changed a time and
increased a zero-padded number. Most of the text described retired records.
In one H33 run, the fourth summary retained the prohibition but lost the
response format. The ninth answer described the scope of an approval where
the user required a value from a fixed set. No dispatch or tool call occurred.

The previous implementation rewrote the entire summary at each merge.
In H39, when the current character target leaves room for a new segment,
only the newly eligible turns go to the summarizer. The runner prepends
the existing accepted summary unchanged. The live request marks this
history as subordinate to later corrections. The character target is a
request to the model. The acceptance check compares the actual projected
sizes. A proposal that expands the active history cannot replace it.

At capacity, or while continuing a split oversized turn, the summarizer
receives the prior summary for consolidation. That path can still lose
information. The live H39 sessions grew to 2,528 and 2,728 characters and
did not need consolidation. Deterministic tests cover consolidation,
empty responses, concurrent corrections and rejected proposals. Manual
compaction and the stored message history are unchanged.

## Measurements

Each attempt used ten separate CLI invocations in one session, gpt-6-luna
through VibeProxy, high reasoning and the same [E06 script](../../../plugins/agents/eval/compaction.py).
Each row reports the whole session. The token total includes model inputs,
outputs and summary requests. The sum of Native terminal counters matched
the provider events plus summary costs in every session.

| Run | Correct | Merges | Last input | Summary tokens | Total tokens | Seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| H33 default | 10/10 | 0 | 12,216 | 0 | 85,923 | 40.48 |
| Codex default | 10/10 | 0 | 19,924 | — | 161,853 | 39.93 |
| Codex pressure | 10/10 | 5 | 19,971 | — | 254,992 | 78.01 |
| H33 pressure A | 9/10 | 4 | 5,257 | 13,285 | 71,620 | 75.74 |
| H33 pressure B | 10/10 | 4 | 5,303 | 13,549 | 72,059 | 84.33 |
| H35 excerpts A | 9/10 | 4 | 5,294 | 14,458 | 73,019 | 78.41 |
| H35 excerpts B | 9/10 | 4 | 5,266 | 14,104 | 72,810 | 85.93 |
| H37 instructions A | 9/10 | 4 | 5,272 | 13,303 | 71,810 | 83.28 |
| H37 instructions B | 10/10 | 4 | 5,312 | 13,607 | 72,390 | 89.91 |
| H38 chronology A | 10/10 | 4 | 5,358 | 13,272 | 72,275 | 84.83 |
| H38 chronology B | 7/10 | 4 | 5,154 | 13,901 | 73,654 | 94.24 |
| H39 segments A | 10/10 | 4 | 5,612 | 11,957 | 71,711 | 59.15 |
| H39 segments B | 10/10 | 4 | 5,684 | 12,678 | 72,696 | 75.60 |

H39 used 8.2% fewer summary tokens and 0.5% more total tokens than H33 under
pressure. The longer retained summaries increased main input. Mean elapsed
time fell from 80.04 to 67.38 seconds. Relative to the single H33 default
session, mean last input fell by 54% and mean total tokens by 16%, at a
cost of about 27 seconds. Native used a 4,096 threshold and Codex a 15,000
limit in their respective accounting systems. These numbers cannot rank
providers on identical context budgets. Automatic compaction remains opt-in.

## Decisions and reproduction

H35 gave the summarizer historical excerpts. Both attempts lost the required
format. H37 rephrased the merge instructions and tied H33. H38 asked for
a chronology. In the second attempt the model returned the wrong response
before any merge and then retained only the final exchange after merging.
All three experiments were reverted. H36 separately restored the requirement
to verify work against inherited directory instructions.

Use the [original procedure](2026-12-29-agent-compaction.md) to compare
pressure and default settings. For Native-only comparisons call
`compaction.run(installation, fresh_folder, 'kb', True, fresh_session_id)`
with a new private folder and session identifier per attempt. Check each
installation digest before and after the run. The first pressure comparison
and default controls used both engines. Additional runs used Native only.
The H35 attempts bracketed H33 B. H37, H38 and H39 then ran in order.
Timing includes sequential local process starts and can vary with host load.

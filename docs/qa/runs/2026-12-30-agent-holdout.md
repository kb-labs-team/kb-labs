# Independent agent comparison, 30 December 2026 UTC

Native solved 59 of 72 trials. Codex solved 71. The relative score was
83.1%, with a paired 95% interval of 73.2–91.7%. The earlier
[68–68 tie](2026-12-29-agent-independent.md) did not carry over to new tasks.
Memory and recovery both fell below the 80% target. Keep the two suites separate.

## Frozen E09 results

| Task family | Native | Codex | Native / Codex | 95% interval |
| --- | ---: | ---: | ---: | ---: |
| Code | 17/18 | 18/18 | 94.4% | 83.3–100% |
| Memory | 12/18 | 17/18 | 70.6% | 50.0–88.9% |
| Platform files | 17/18 | 18/18 | 94.4% | 83.3–100% |
| Recovery | 13/18 | 18/18 | 72.2% | 38.9–94.4% |

Six new tasks per family ran three times. One bad checkpoint fails a trial.
The [protocol](../../../plugins/agents/eval/holdout/protocol.txt) and inputs
were frozen at `faed58f8d7`. The installed Native runner came from
`25645c8b96`. Both CLIs used the local VibeProxy with gpt-6-luna and high
reasoning. The provider interfaces, system messages, tools and execution
isolation differ. The platform family checks local files. It does not test
Studio, live services or installation. The paired bootstrap resamples whole
tasks within each family, keeping the three repeats together.

## Where the 13 Native failures occurred

- Three launches failed before a model request. The package store supplying
  the test installations disappeared during round three. Two tasks required
  edits and produced no edits, which also failed the exact file-change check.
  No unexpected write was observed. I reconnected 239 external dependency
  links per installation to matching package and peer versions in the local
  store. Two unused Studio UI packages remained absent. Subsequent CLI starts
  worked. The installation digest covers built files and excludes external
  symlink targets. All three failures remain in the score.
- Three read-only conversation updates stopped early. Native understood the
  new values but sought permission for a file edit. The corresponding records
  were supposed to change only in the conversation.
- Two intermediate acknowledgements used the wrong response format. Both
  final answers included the correct updated values. On those turns the
  model saw the user's instruction followed by runtime counters in another
  user message. This establishes ordering, without assigning causality.
- The same revision task failed three times. The edited notice and second
  answer were correct every time. The first answer undercounted ignored
  revisions. One platform answer also failed the requested output format
  after a correct edit.
- One recovery run issued a shell operation before the required missing-file
  read. Its final file and answer were correct.

Seven Native runs and one Codex run ended normally but failed an independent
check. Codex missed an intermediate response in a read-only update. All 17
Native code runs that reported a passing check passed the private assertions.
An ordinary completion signal cannot prove the answer correct.

## Work per suite

| Measure | Native | Codex |
| --- | ---: | ---: |
| Attempted turns | 126 | 135 |
| Tool events excluding reports | 253 | 200 |
| Median seconds per trial | 19.30 | 20.80 |
| P95 seconds per trial | 35.43 | 35.72 |
| Recorded input tokens | 1,095,432 | 3,696,312 |
| Known cached input | 888,709 | 3,423,128 |
| Input less known cache reads | ≤206,723 | 273,184 |
| Output tokens | 26,300 | 34,645 |

Native lacked cache counters on 51 of 338 requests. Codex uses the last
cumulative counter per session. Tool event granularity differs. Three short
launch failures and three early stops reduce the Native totals. Repeated
prompts also benefit from warm caches. These figures cannot establish
a price advantage or a speed advantage on equally completed work.

## Compare the same completed work

Both engines passed 59 pairs. Restricting cost comparisons to those pairs
removes failed launches and early stops. It also excludes the hardest misses.
The table reports total wall time and bounds on fresh input. The lower bound
counts only requests with known cache usage. The upper bound treats every
unknown input token as fresh.

| Paired successes | Count | Native seconds | Codex seconds | Native fresh input | Codex fresh input |
| --- | ---: | ---: | ---: | ---: | ---: |
| Code | 17 | 313.2 | 456.6 | 13,012–31,636 | 76,614 |
| Memory | 12 | 326.3 | 250.8 | 7,907–71,897 | 42,908 |
| Platform files | 17 | 275.9 | 258.8 | 15,152–31,713 | 55,175 |
| Recovery | 13 | 223.4 | 255.7 | 9,046–30,671 | 48,228 |
| All four families | 59 | 1,138.8 | 1,221.9 | 45,117–165,917 | 222,925 |

In the first round, the 21 shared successes used 16,567–124,686 fresh Native
input tokens versus 78,076 in Codex. The data cannot establish which route
used less fresh input on new tasks. In rounds two and three the Native upper
bounds fell to 24,257 and 16,974 against 81,586 and 63,263. Repeated inputs
explain why the aggregate comparison looks more favorable. Memory remained
30% slower on the shared successes despite equal tool counts.

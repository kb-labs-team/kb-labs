# Independent CLI comparison, 29 December 2026 UTC

Native H09 and Codex both solved 68 of 72 trials. The 95% paired interval for the ratio of solved trials was 94.4–106.2%. All four families cleared the 80% lower bound in the [frozen protocol](../../../plugins/agents/eval/independent/protocol.txt). The sample has only six distinct tasks per family. Repeats measure consistency on the same inputs. A perfect code score on six small JavaScript repairs tells us little about large repositories.

| Family | Native | Codex | Relative score | Paired 95% interval |
| --- | ---: | ---: | ---: | ---: |
| Code | 18/18 | 18/18 | 100% | 100–100% |
| Session memory | 17/18 | 17/18 | 100% | 83.3–120% |
| Platform files | 16/18 | 15/18 | 106.7% | 100–133.3% |
| Recovery | 17/18 | 18/18 | 94.4% | 83.3–100% |
| All | 68/72 | 68/72 | 100% | 94.4–106.2% |

The measurements cover file work, CLI session resumption and model-visible checks. They do not certify live Studio, external harness orchestration, MCP permissions, workflow execution or automatic compaction. H10 and H11 were developed while this installation was frozen. Their regression tests are separate from E05. The [earlier recovery run](2026-12-29-agent-recovery.md) remains separate.

## Where the score changes

- Both engines passed all 18 code trials, including an observed successful check after editing and eight additional hidden cases per repair. Native recorded 18 passed checks and 33 unverified changes on other tasks. No hidden failure followed a green code check. No out-of-scope project diff or timeout was observed.
- The first two workflow repairs by each engine and the third by Codex missed the required local policy. On the first attempt both produced the right file. On the second both kept an extra dependency. Native read the shipped workflow skill in that attempt. On the third only Native read the policy and made the required edit. A markdown file here is project documentation. No approval was requested, granted or executed.
- The generic format rule asked for no units but the workflow task requested the timeout exactly as written. Native reported 45 instead of 45m once. This trial also missed the policy. Removing the whole ambiguous task yields 67/69 for Native and 68/69 for Codex, with a paired interval of 94.1–103.0%.
- Native updated the schedule correctly in round two but reported one ignored revision instead of two. In round three it treated a memory correction as a file edit and ended incomplete without writing. Three of its four misses had successful terminal responses. A finished turn cannot establish that the work is correct.
- Codex recalled the correct direction with an initial capital in round two. Accepting East for east changes its total to 69/72. Native then reaches 98.6% relative to Codex, with a paired interval of 94.2–103.2%. The primary score uses the original exact comparison.

## Work and cache accounting

| Metric | Native | Codex |
| --- | ---: | ---: |
| Finished or attempted turns | 133 | 135 |
| Tool events excluding final reports | 284 | 197 |
| Median seconds per trial | 22.8 | 22.5 |
| P95 seconds per trial | 38.8 | 36.1 |
| Total recorded input tokens | 1,218,250 | 3,637,581 |
| Reported cache reads | 996,565 | 3,362,559 |
| Input less known cache reads | 221,685 | 275,022 |
| Output tokens | 26,856 | 33,301 |

Correction after a session-level audit — Codex reports cumulative totals across resumed turns. Summing all 135 reports counted earlier requests more than once. The final counter from each of 72 sessions matches the sum of its individual requests across all 338 request records. All trial grades and timing measurements remain unchanged.

Native omitted cache-read counts in 52 of 368 records. Input less known reads is an upper bound on fresh input for recorded requests. First-round values were 150,631 and 92,343. Later rounds reused the exact prompts. Native fell to 35,094 and 35,960 while Codex reported 93,545 and 89,134. Do not extrapolate warm repeats to new tasks or treat token counts as billing. Native emits a separate event for each dedicated read. One Codex command can contain several reads.

## Reproduction

The installed agents bundle came from `b23618700e`, the suite from `811417c802`, and the [paired report](../../../plugins/agents/eval/paired.py) from `577a41f8c3`. Both CLIs requested `gpt-6-luna` with high reasoning through the same local VibeProxy. The Native trace reported that model. Codex used the configured Responses route. Native used Messages. Both could execute the public script. Native used an isolated macOS Node check and Codex used a workspace sandbox. The isolation mechanisms differ. Codex plugins were disabled. Native retained its built-in skill catalog. No operator-installed skills were added to either trial project.

Run the frozen protocol from the independent directory and pass the same results path to the report. The report checks for all 144 attempts and a matching finish record before estimating relative quality. It draws 20,000 paired, family-stratified bootstrap samples with seed 473. Session stores and tool outputs stay local.

```bash
cd plugins/agents/eval/independent
python3 -B controls.py
python3 -B evaluate.py "$KB_INSTALL" "$RESULTS"
python3 -B ../paired.py "$RESULTS"
```

| SHA-256 | Digest |
| --- | --- |
| Suite | `147af3cdc74d74e6256fa86ae79eb960ad00470ae41ed4d1dee018b8c9e9a250` |
| Installation | `d1873e7c3afb8503df7c83c7f6213956fdd5715d298947ae5cc752cf2c502a88` |
| Codex executable | `50ab38ba21d0d9f8346f32f41848382f15b556190f3c7a07e885a4fb73e379c8` |

## Follow-up experiments on the same branch

H10 (`4d98e77191`) removes built-in keyword-based terminal replies and a separate history read triggered by prompt wording. A regression reproduced an unchanged Draft file after a mixed recall and edit request. It now checks the actual Ready file. H11 (`97c7446f76`) removes two overlapping keyword lists that stripped the current source requirement and working context when the user mentioned a previous run. Explicit SDK requirements still apply.

H12 (`e0309db62`) removes a repeated instruction to inspect a file after an edit already supplied a matching read-back. The general instructions still require resolving outstanding questions, checking derived values and running relevant tests. The edit record still reminds the agent to run checks after compaction.

The H11 versus H12 diagnostic reused E05 inputs code1, code4, platform5 and resilience5. It used the same Native trial command and grader, three repetitions in alternating order and one worker. These four familiar tasks were selected before the comparison to test the read-back hypothesis. They are excluded from the independent score.

| Measurement | H11 | H12 |
| --- | ---: | ---: |
| Solved | 11/12 | 12/12 |
| Tool events | 70 | 53 |
| Reads of the target after a write in the same turn | 11 | 0 |
| Calls to the code verifier | 8 | 6 |
| Code trials with passing verification and hidden checks | 6/6 | 6/6 |
| Recorded input tokens | 250,800 | 193,942 |
| Output tokens | 5,331 | 4,473 |
| Median seconds | 25.7 | 18.6 |

Keep H12. Tool events dropped 24.3% and all written artifacts were correct in both variants. H11 missed the second report on resilience5 once. One differing report on this sample does not establish a general quality improvement. The full independent series predates these three changes.

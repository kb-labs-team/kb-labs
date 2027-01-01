# Studio tools, skills and prompt cost, 30 December 2026 UTC

Native passed all 12 Studio checks in E10b. Codex passed 9 of 12.
Both engines reached the selected live source on every MCP trial with
one approval. Native needed fewer requests with MCP available. Offering
the two skills gave no measured quality gain on these three lookup tasks.

## What was exercised

The [Studio protocol](../../../plugins/agents/eval/studio/protocol.txt)
uses the REST handler, Activity, a project gateway and the HTTP MCP daemon.
Each disposable project offered a file export. Half also offered one MCP
method with a temporary project token. Both engines had the same project
grant, Dev profile and Ask policy. A simulated operator approved only the
first matching method. Separate controls checked denial and revocation.
The [authorization report](2026-12-30-agent-authority.md) describes the checks.

The scaffold preview ran the real generator. Log storage and workflow
responses were fixtures. The test excluded browser sign-in, worker IPC,
installation and activation. The independent CLI comparison answers a
different question. These numbers cannot rank Studio against CLI.

Native used VibeProxy. The isolated Codex App Server used an existing
subscription. Both requested gpt-6-luna with provider defaults. The providers
may have used different model revisions, reasoning settings and cache state.
Each cell contains one log summary, one workflow lookup and one scaffold
preview. No cell was selected for a retry.

## E10b results

| Engine | Available integrations | Passed | Successful skill reads | Approvals | Input tokens | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Native | Neither | 3/3 | 0 | 0 | 25,173 | 22.32 |
| Native | MCP | 3/3 | 0 | 3 | 18,552 | 18.44 |
| Native | Skills | 3/3 | 1 | 0 | 41,552 | 33.64 |
| Native | MCP and skills | 3/3 | 0 | 3 | 19,150 | 20.75 |
| Codex | Neither | 3/3 | 0 | 0 | 15,988 | 18.11 |
| Codex | MCP | 1/3 | 0 | 3 | 11,868 | 16.78 |
| Codex | Skills | 3/3 | 2 | 0 | 22,618 | 18.35 |
| Codex | MCP and skills | 2/3 | 2 | 3 | 15,627 | 18.35 |

The three Codex misses were completed responses with three fields. In both
MCP previews the menu identifier matched and the first two fields did not.
The remaining miss failed all log fields. The evaluator kept field matches,
without retaining the raw answers. Formatting and factual errors cannot
be separated afterwards. All 24 projects passed the export and directory
checks. Those checks cover the export contents and top-level entries only.

With the two skill settings combined, Native used 12 model requests with
MCP versus 20 without it. Input fell from 66,725 to 37,702 tokens and time
from 55.96 to 39.19 seconds. The no-skills comparison alone was smaller,
from 25,173 to 18,552 input tokens. Results describe six matched lookups
per engine. The run did not measure long authoring tasks. Skill availability
and successful reading are different. Native read one guide in six enabled
trials. Codex read four. Codex also attempted unavailable skill reads when
skills were disabled.

## Why the first matrix failed

The first E10 matrix passed 15/24. All four workflow MCP calls reached the
test transport and failed. It compared the entire URL to a bare route,
although the MCP schema permits a boolean JSON output flag. Both forms
of the flag failed the original transport. The workflow daemon matches the
pathname. The evaluator now accepts the bare GET and either boolean form
on the exact same workflow. Controls compare all three responses and check
that revocation prevents another service call.

E10b ran all 24 trials again after the transport fix at `e14ba131a9` and
the H32 request ordering change at `136a28401c`. Three token controls and
nine simulated approval, decline and revocation trials passed. The original
matrix and the connectivity pilot stay separate. The score change cannot
be attributed to a single intervention.

## E11 short CLI checks

Each route ran arithmetic, one file lookup and three turns with a correction.
All ten steps passed on each build. Both runs recorded all terminal statuses
and emitted zero provider debug events. Both tiers used gpt-6-luna, with Auto
selecting medium. This cannot measure the price difference between models.

| Build and route | Passed | Model requests | Input | Output | Seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| H31 Small | 5/5 | 7 | 18,335 | 245 | 24.24 |
| H31 Auto | 5/5 | 7 | 18,343 | 195 | 22.78 |
| H33 Small | 5/5 | 7 | 16,585 | 128 | 21.61 |
| H33 Auto | 5/5 | 6 | 13,959 | 152 | 20.05 |

H32 places startup context before the latest request and replays that
position after tool calls. H33 scopes editing instructions to requested
changes and shortens the common prompt. Combined input fell by 16.7%.
Five request records per build lacked cache counts. The H33 Auto route
also made one fewer request. The sample cannot isolate a latency effect
or a billing effect. Run [short_turns.py](../../../plugins/agents/eval/short_turns.py)
against each installation and a fresh private output directory to repeat.

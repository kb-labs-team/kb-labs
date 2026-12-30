# Studio agent efficiency on clean projects, 30 December 2026

## What the 69 actions measured

The earlier [E15 run](2026-12-30-studio-mcp-agent-e15.md) included a first-write approval expiry on both sides, a continuation on both sides and one extra Native turn for the menu. Native made 29 file reads, 14 edits, nine shell calls, six directory listings, three skill reads, two previews, two searches, one tool lookup and three reports. Nine reads after resuming covered files seen before the interruption. The model also requested five separate substitutions to the same page. Replaying a previous turn's file contents would require new freshness and access checks.

## Conditions and scoring

Each repetition started with a separate platform root, registry and home directory. Both project folders started with only the same reviews.json fixture, without agent instructions, a dependency tree or an existing plugin. The operator used local Studio, Dev and Ask, a project-bound grant for projects:read, workflows:read and project-log-summary:read, and the same ten read-only MCP tools. Only those MCP confirmations were automated. Write and command requests were inspected in the chat. Each activation required one explicit click.

The platform used 2.125.0-canary.de6f11378, a local mirror of the release binary, the candidate installer and local candidate builds for the changed packages. Marketplace installed Agents, Mind and Workflow Studio through the canary selector. The operator replaced the registry Agents package with the locally built linked candidate and granted trust for that specific path. Installing the VibeProxy adapter returned KB_RUNTIME_UNEXPECTED on both fresh roots while the installation continued. The operator waited for the installed package in the registry and checked its identity and digest before granting trust. A published single-command installation remains unverified.

Native used gpt-6-luna through VibeProxy. Codex used the signed-in CLI runner with provider defaults. These runs compare delivered user experiences. Provider, model, cold caches, approval delays and generation variance confound any attribution to a single change. We used the nine prompts from E15. The workflow source was inspected before the Studio runs. The reviewer used the generated step names and measured timestamps as ground truth.

Count each tool:end event once, including failures and Native report calls. Count each pending confirmation once. Active time sums agent wall time less observed confirmation waits. Activation, browser checks and operator-triggered workflow runs are outside agent time. Input without cache, cache reads and output sum to total token traffic. Provider accounting differs, so token traffic is not a bill. Plugin results include all turns. We distinguish final behavior, first-turn success and reported execution status.

## E16 observations

A grouped edit accepts up to six unique non-overlapping changes in one file against one source snapshot. It requires one permission decision and validates every match before the write. It preserves the same path restrictions and stale-read checks. The core also directs the model to read for a specific reason and group related edits.

The Native plugin required 37 actions on the first attempt and six to correct the menu and repeat verification. Thirteen reads, twelve edits, nine shell calls and three reports account for 37 of the 43 actions across those turns. Native did not use the new grouped replacement field. Codex completed the plugin in 14 actions and used a single grouped write for four files. Both builds initially failed. Codex corrected a typing error. Native lost the failing test location when the first stack frame belonged to a dependency. It edited the component, repeated verification, added the test environment directive to the component and removed it again. It eventually replaced the failing component tests with tests of the selection function. We checked the UI separately.

The passing verification left two different failed commands unresolved. A reminder named only shell_exec. The model repeated the last successful inspection. Studio withheld activation until the menu follow-up and successful build. Native's page listed an extra reviewer with no eligible items. In the separate run-comparison task Native requested a full list and both individual runs, consuming 27,905 characters of MCP output. Codex requested the projected list, logs and definition, consuming 2,984 characters.

## E17 changes

The shell diagnostic follows a failing Vitest stack past dependency frames to the first local location and stops at the next failure. The total summary stays within 280 characters. Replaying the three E16 test failures returned the two missing document locations at line 7 and the failed assertion at line 10. Pending operations now refer to the unresolved tool call IDs and completed build steps. This feedback grants no permissions and executes nothing. The core distinguishes grouped whole-file rewrites with tests from small substitutions and directs failure recovery to the reported location.

## Results from the second clean run

| Task | Native outcome | Codex outcome | Actions N / C | Approvals N / C |
| --- | --- | --- | ---: | ---: |
| Workflow health and manual catalog | Correct, repeated health | Correct | 5 / 3 | 4 / 2 |
| Project log summary | Correct time range and counts | Correct | 2 / 1 | 1 / 1 |
| Scaffold preview | Invalid arguments and no answer | Correct | 2 / 2 | 1 / 1 |
| MCP catalog diagnostics | Correct | Correct | 2 / 1 | 1 / 1 |
| Author workflow | Passed both real runs | Passed both real runs | 10 / 5 | 5 / 3 |
| Diagnose failed run | Right ID, step, output and exit, wrong cause | Correct | 6 / 7 | 4 / 3 |
| Compare the last two runs | Correct IDs, durations, inputs and explanation | Correct | 6 / 6 | 4 / 3 |
| Plugin including follow-ups | Connected and exercised | Built, no activation button | 37 / 26 | 19 / 17 |
| Diagnose missing dependencies | Correct failure and advice | Correct failure and advice | 5 / 6 | 2 / 3 |
| Total | 7 of 9 | 8 of 9 | 75 / 57 | 41 / 34 |

- Native's first plugin turn took 33 actions, 17 approvals and 226,482 tokens. The button appeared. The operator asked for a Russian menu label before connecting. The second turn used four actions and two approvals. The page showed #43, #41 and #42 in order. Filtering for Анна and Борис returned the correct subsets, reset and reload restored all three. The selector still included Вера without eligible reviews, and the count read “3 запросов”. Native requested two identical replacements that wrote no bytes. The event trace showed no use of additionalReplacements or additionalFiles by Native in either E16 or E17.
- Codex's first plugin turn took 12 actions, seven approvals and 69,688 tokens. It copied a fixture, installed dependencies and verified in a single shell chain. The build passed but Studio did not offer activation. One continuation added an executable check that loaded the built remote and passed. A final request explicitly asked for the button. The agent still could not offer it and left the plugin disconnected. All three turns reported success. The operator did not link the plugin via CLI. Studio requires a change in the current turn and recognizes particular shell strings in built-plugin.ts and build-commands.ts. Adding one more recognized shell command would leave this coupling in place.
- Failed-run diagnosis is an independent task. Native treated the literal failure message as evidence of external unavailability. The generated script deliberately emitted it on queue=offline and made no network request. In a separate chat Native correctly explained the two runs. Native durations were 429 and 454 ms. Codex durations were 489 and 422 ms. Both projects retained exactly two runs and unchanged workflow hashes. During diagnosis the Native browser observed eight HTTP 500 responses submitting an approval and three fetching sessions before recovery. The confirmation metric counts pending events, not HTTP attempts. Cause remains open.
- Both clean build-check packages lacked dependencies. Both agents retained the diagnostic after reloading the chat, named tsc and exit 127 and left the failed command unsuccessful. This counts as passing a diagnosis task.
- After the scored run, E17b exposed the generator's choices and actionable field errors through MCP. Two separate fresh chats per runner then returned the page, command handler, manifest, CLI command and Studio route without writing files. This did not change the original score. The projects already contained the earlier tasks during the targeted retest.

## What moved across the whole harness

| Observation | E15 Native / Codex | E16 Native / Codex | E17 Native / Codex |
| --- | ---: | ---: | ---: |
| Plugin actions | 69 / 21 | 43 / 14 | 37 / 26 |
| Plugin approvals | 25 / 8 | 22 / 7 | 19 / 17 |
| Other eight actions | 39 / 31 | 32 / 29 | 38 / 31 |
| Other eight approvals | 18 / 16 | 18 / 16 | 22 / 17 |
| Other eight MCP calls | 15 / 12 | 15 / 12 | 19 / 13 |
| Other eight MCP output characters | 31,981 / 8,580 | 43,703 / 8,450 | 34,743 / 8,684 |
| All actions | 108 / 52 | 75 / 43 | 75 / 57 |
| All approvals | 43 / 24 | 40 / 23 | 41 / 34 |
| Uncached input | 69,403 / 37,957 | 73,220 / 32,390 | 45,641 / 46,075 |
| Cached input | 480,689 / 160,576 | 406,488 / 140,306 | 333,980 / 202,523 |
| Output | 10,150 / 5,571 | 9,895 / 5,482 | 6,941 / 6,895 |
| Total tokens | 560,242 / 204,104 | 489,603 / 178,178 | 386,562 / 255,493 |
| Active seconds | 429.1 / 334.9 | 439.7 / 304.2 | 345.2 / 417.5 |

The plugin accounts for 32 of 33 fewer Native actions versus E15. Approval demand outside the plugin increased. Eight of the 38 remaining actions are explicit Native reports. Codex has a different reporting protocol and can read multiple files through one shell command. In E17 both agents used six actions to compare runs, yet the MCP output sizes were 29,386 and 2,984 characters. Native fetched the full list and both complete statuses. These character counts measure tool output before context reduction. They do not measure billed tokens. Decreasing file reads alone can lose evidence, as happened in the diagnosis task.

The pilot does not establish 80 percent parity. The two clean repetitions produced different failures. A useful next experiment holds the model and permissions constant, alternates baseline and candidate order and includes unfamiliar tasks. Measure verified outcomes first, then approval requests, repeated reads of the same version, total MCP output, active time and uncached input per verified outcome. A claim of end-to-end completion needs evidence from the consumer, independent of the model's report.

## Verification and limits

197 focused agent tests, 40 MCP tests, two live Playwright scaffold cases and the release claim check passed. The MCP suites used the current core contracts. The older dependency cache initially caused three catalog failures. Comparing TypeScript diagnostics against cea2841cef with installed SDK declarations showed seven baseline errors and six after the changes, with none added. Existing mismatches concern requireBuiltin, waitUntil and publishWebSocketFrames. A standalone workspace typecheck without the dependency bridge cannot resolve several unbuilt packages. Full CI and production deployments were outside this check.

The operator revoked the temporary grants, verified connection refusal, closed Chromium and stopped each platform before moving on. Test dependency trees and generated package caches were removed after shutdown.

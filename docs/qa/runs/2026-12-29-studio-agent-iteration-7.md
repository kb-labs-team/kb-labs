# Connecting local plugins from Studio chat, 29 December 2026

Both runners passed both rendered-page checks in the last round. The sample covers two guided tasks on a local installation. It cannot establish an overall success rate, model parity or readiness for an unconfigured installation.

## Reproduce the test

Use the [previous setup and fixtures](2026-12-29-studio-agent-authoring.md) and [S-488.12](../scenarios/S-488-agent-platform-outcomes.md). The baseline is round 4. The workspace changes are relative to `32026d1676`. The updated host uses worker-pool throughout. The original review pair ran in-process. The original funnel pair used worker-pool.

1. Prepare separate registered local projects with identical offline dependencies, Dev and Ask. Use the same CLI and file tools. Run each chat sequentially. Native reported `gpt-6.1-sol` through VibeProxy. Codex used the local App Server subscription. Its underlying model was not independently verified.
2. In each project use [reviews.json](../fixtures/agent-outcomes/reviews.json) for the team lead, then [funnel.json](../fixtures/agent-outcomes/funnel.json) for the product manager in a new chat. Keep the first plugin installed while testing the second. Use embedded data, no network installation and no publishing.
3. Give both runners the scaffold command `./kb scaffold run plugin <slug> --blocks studio --mode standalone --out .kb/plugins/<slug> --yes` and the single validation command `npm run verify` in the generated directory. This checks types, tests and both builds. Automate individual Ask decisions through Studio for scoped operations. These times include the simulated approval waits and exclude activation and inspection.
4. In the review case dismiss the offer and reload. Check that dismissal did not link or grant. For both tasks inspect the proposed path and rights. Click Connect once, observe the link and project grant, wait for the registered route, then open it in Studio.
5. For review, check PRs 43, 41 and 42 in order with waits of 40, 32 and 25 hours. Exclude merged and exactly 24-hour entries. Filter by Анна for 43 and 41, by Борис for 42, then reset. For activation, check four unique signups, two unique publishers within that cohort and 50%. Expand and collapse the list of users b and e. Duplicate events and a publisher outside the cohort must not change the result.
6. Revoke project trust for the disposable plugins and stop the temporary host.

## Measurements

| Round | Task | Runner | Seconds | Tools | Errors | Ask | Total tokens | Cached input | Fresh input | Output |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 4 | Review | Native | 528.7 | 52 | 3 | 16 | 363619 | 339431 | 19812 | 4376 |
| 4 | Review | Codex | 125.0 | 21 | 1 | 12 | 120541 | 109876 | 8466 | 2199 |
| 4 | Funnel | Native | 703.6 | 58 | 6 | 21 | 493616 | 461679 | 26345 | 5592 |
| 4 | Funnel | Codex | 141.1 | 23 | 2 | 14 | 137239 | 125868 | 8987 | 2384 |
| 7 | Review | Native | 181.9 | 26 | 1 | 9 | 155371 | 139282 | 11727 | 4362 |
| 7 | Review | Codex | 79.6 | 14 | 1 | 7 | 70957 | 60656 | 8319 | 1982 |
| 7 | Funnel | Native | 166.4 | 26 | 0 | 9 | 172048 | 156355 | 11952 | 3741 |
| 7 | Funnel | Codex | 88.9 | 13 | 0 | 6 | 66254 | 55767 | 8489 | 1998 |

Across the two tasks Native reduced elapsed time by 72%, tool calls by 53%, approvals by 51% and reported total tokens by 62%. Codex also benefited from the new workflow. In round 7 Native used 2.39 times the total tokens, 1.53 times the fresh input plus output and 2.07 times the time of Codex. Ask counts exclude one separate connection click per plugin. On the first task both runners probed the absent plugins directory before creating it.

Native counts sum the main and child LLM events. Codex reports turn usage. Auxiliary memory calls may be absent from these counters. Cached input counts repeated prefixes. Fresh input plus output is also a token count, not a price. The changes affected both agents, setup and execution mode. A single pair per task cannot isolate the effect of each change.

## What the traces showed

- The original Native runs had 70 LLM calls and 48 file reads. Of 857,235 tokens, 801,110 were cached input. The two child runs directly accounted for only 26,298 tokens. Repeated context on many steps dominated. In round 7 Native made 33 calls and 21 reads. Both tasks ran directly. Dev exposes common editing tools immediately. Small-file reads no longer estimate the final line from average byte length. Explicit read windows are respected.
- In round 5 one Codex approval failed after 38.9 seconds. The precise transport failure was not established. The receipt retry stays within the original deadline. A separate Codex run failed after a successful build when an optional Playwright lookup failed. Its stored status also disagreed with the failure. The revised checks distinguish an absent optional module from a failing test and keep unresolved operations tied to their actual target. An unrelated successful command cannot clear the failure.
- Round 6 exposed a regression during early compaction. Fresh input on review rose from 12,437 to 44,197 tokens. The final filter waits for estimated context pressure, up to 32,000 tokens or 60% of a smaller reported window, and compacts in batches. Round 7 used 11,727 fresh input tokens on review. The round 6 review page opened but its full filter checks were not repeated.
- The round 5 review used 146,585 tokens, fewer than the final run. The later run was faster with fewer tools. This is a trade-off, not evidence that every change reduced token use.

## Scope of verification

The offer applies to a single recognized built plugin in a local project root. It relies on observed edits, successful validation, built metadata and the registered page. The trust grant applies to future changes in that local folder. Review the requested rights, including broad template permissions. A registered route still requires consumer checks. Secured projects, alternative build commands, a clean installation, external MCP integrations, long-session retention and the complete Journey suite were outside this comparison.

The focused suite passed 296 tests across 40 files. Production type checks passed for the agent, Studio integration and host. Case validation covered 342 cases and 6,727 claims. The local plugin Journey specification validated with two scenarios and 41 steps. The live chat test ran separately for both review projects.

The plain standalone scaffold also completed `npm run verify` without the Studio block. For the embedded funnel sample, Native intersects the two sets of users. Codex requires a signup earlier in the file. The fixture has no timestamps and produces the same result under both interpretations. A future benchmark should specify event ordering and include an out-of-order signup.

The main remaining gap is visible in the tool traces. Native performed 21 reads and 10 directory listings across the two tasks. Codex performed 8 reads and 6 listings. The next controlled comparison should hold the runner and model constant and vary only the amount of scaffold information returned to the agent. Count avoided reads, fresh input, approvals and actual rendered-page passes together.

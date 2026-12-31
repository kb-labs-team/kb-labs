# Studio agent authoring check, 29 December 2026

This local experiment exercises [S-488.5 and S-488.6](../scenarios/S-488-agent-platform-outcomes.md). Use the rendered consumer to decide whether a plugin works. A successful turn or passing build alone cannot establish that.

## How to repeat the comparison

1. Use two disposable registered local projects, a signed-in Codex CLI supporting isolated dynamic tools, and a configured Native provider. Keep separate sessions and project permissions. In this run the host was a private 2.124.0 installation with workspace changes based on `32026d1676`, a linked Agents package, and a locally built Studio. Native reported `gpt-6.1-sol` through VibeProxy. Codex used the locally configured App Server account. The model and billing plan were not independently verified.
2. Place [reviews.json](../fixtures/agent-outcomes/reviews.json) at each project root. Provide the workspace SDK, React and the test toolchain offline. Give both projects identical instructions for the local CLI, scaffold command, output directory, file tools and validation commands. Start fresh chats in Studio with Dev and Ask. Limit approvals to the disposable project. Exclude network installation and publishing.
3. Ask for a Russian Studio plugin named `review-queue` with open PRs waiting strictly over 24 hours, oldest first, and a reviewer filter. Ask for tests, build and confirmation before activation. Run both agents sequentially. This first pair used in-process execution.
4. Switch to worker-pool. Add [funnel.json](../fixtures/agent-outcomes/funnel.json) to both projects. Ask each runner in a fresh chat for `activation-funnel`, a Russian report showing unique signups, publishers among those users, activation rate and a clickable list of users without publications. Connect a second client during execution. Compare the terminal sequence and outcome across clients.
5. Check the Marketplace project lock before approval. In Studio import the built local folder from `.kb/plugins/<name>`, review its requested permissions and grant the local path only in that test project. Check the actual route, filters and drill-down in a fresh browser. Revoke temporary grants after verification.

The operator used the Marketplace UI for import and trust. The built-in enable proposal requires an already installed plugin. A chat-only approval for a newly created folder remains a separate product gap. This setup also leaves clean-install discovery, secure multi-user authoring and the decline-then-reapprove path for the same artifact unscored.

## Observations

| Project task | Runner | Seconds | Tool calls | Tool errors | Prompts | Approval seconds | Input | Cached input | Output | Total |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Review queue | Native | 528.7 | 52 | 3 | 16 | 87.3 | 359243 | 339431 | 4376 | 363619 |
| Review queue | Codex | 125.0 | 21 | 1 | 12 | 29.8 | 118342 | 109876 | 2199 | 120541 |
| Activation funnel | Native | 703.6 | 58 | 6 | 21 | 89.8 | 488024 | 461679 | 5592 | 493616 |
| Activation funnel | Codex | 141.1 | 23 | 2 | 14 | 40.9 | 134855 | 125868 | 2384 | 137239 |

- Both review pages rendered PRs 43, 41 and 42 in order. Filtering by Анна yielded 43 and 41. Борис yielded 42. Reset restored all three. Native ran six tests and Codex ran four.
- Both funnel pages showed four signups, two activated users and 50%. Opening the inactive list showed only b and e. Closing it hid the list. Native ran eight tests and Codex ran six. An independent observer received the same terminal frame as the operator once per session, at sequence 446 for Native and 76 for Codex.
- The four pages passed browser checks on the host serving the rebuilt Studio. All four imports returned 201, and the reviewed grants returned 200. Neither runner registered a plugin before the operator decision.
- For an extra check, call the generated calculation functions with the same events reversed. Native returned 50% and Codex returned 0%. Native intersects sets. Codex requires signup to precede publish in array order. The fixture lacks timestamps and promises no ordering. Both implementations handled empty input and a duplicated dataset. Treat ordering as a specification question outside the original score.

### Reading these numbers

Elapsed time runs from agent start through the final answer and includes approval wait time. It excludes Marketplace and independent browser verification. Approval seconds sum paired pending and resolved events. Tool errors include failed exploratory commands that the runners recovered from. The first review session reconnected after a child completed. An earlier Codex attempt with less guidance ended after denial of a compound shell command and is excluded from the paired table.

Native totals sum recorded LLM calls across parent and child agents. Codex totals use App Server turn usage. Cached input is a subset of input. The first Native parent reported 348757 tokens and omitted 14862 child tokens. These totals describe observed inference activity. They do not measure costs, context window size or a general quality ratio. The runners had the same Dev and Ask settings, task and fixtures. They used different model configurations and tool inventories. The native runner could delegate. The Codex Ask bridge exposed a selected set of project tools and no injected MCP servers.

### Reproduced failures and retests

- **Worker ownership.** A REST handler returned before background work finished. Its execution lease and live event subscriptions could end early. Worker acceptance now returns HTTP control while the pool tracks completion. Session frames travel via a scoped host relay. Both long-running funnel sessions delivered live confirmations and completion without reloading.
- **Access.** An internal transport credential incorrectly classified local workers as secured. Explicit local host settings now survive in the worker. Missing or conflicting settings retain the restrictive path. A separate MCP SDK probe listed seven workflow inspection tools and read workflow definitions with only projects:read and workflows:read. The other project returned 403. The original project returned 401 after revocation. This probe exercises the MCP boundary independently of plugin generation.
- **Trust.** A newly imported plugin was invisible to the trusted registry. The first Studio approval submitted empty permissions and returned 409. Marketplace now surfaces declared permissions only from a matching scoped manifest. Studio uses that declaration for the review, grant and drift indicator.
- **Verification cost.** The installed scaffold had a wrong test import and lacked CSS declarations. The checked-in template fixes passed regression tests. Both comparisons still used the installed generator. The Native funnel run repeated a failed test after seeing only a failed-suite banner. A later change prioritizes concrete diagnostic lines and preserves safe numeric worker limits and standard reporter options in approval prompts. No speedup is attributed to these changes without another paired run.
- **Delegation.** The first Native child reported that it could not write the requested tests even though its completion event reported success. The parent wrote and ran them. The second child performed a read-only check. A successful child turn alone remains insufficient evidence of task completion.
- **Change history.** The first Codex build wrote working files without creating native snapshots. After sharing the snapshot path, a separate live test rejected one write and allowed another. The rejected path did not exist and had no change record. The approved path contained the requested marker and Studio showed one new file.
- **Test limits.** A browser run serving locally substituted Studio assets hit a browser network error. The pending command expired without execution. A later overlapping load of two Studio clients produced transient HTTP 500 responses for some project assets and settings. The cause was not isolated. Final verification used the actual host-served build and sequential tests. This run establishes neither pool saturation capacity nor production reliability.

## Checks on the patched checkout

- 109 targeted tests across 16 suites, 11 Marketplace UI tests and two live Studio approval tests passed. The live tests exercise both deny and allow in one chat per runner and read the matching WebSocket completion.
- Run the live browser checks only on a disposable local project with Native configured and a supported local Codex login. Select the project in browser storage, point `GATEWAY_URL` at that host and run from `e2e/studio`.

```sh
KB_TEST_LIVE_AGENT=1 KB_TEST_CODEX_ASK=1 pnpm exec playwright test agent-live-approval.spec.ts --workers=1
```

This is a local engineering run. It does not certify release Journey coverage, subscription costs, external-client parity or production deployment.

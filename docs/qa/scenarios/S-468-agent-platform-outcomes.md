---
id: S-468
title: Agents — From a fresh installation to a verified project outcome
persona: solo-developer
area: agents
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, cli, api, agent]
---

## Goal

A new user can choose who runs the task and who pays for inference, then use a working extension or automation in their own project. The user can also stay in their preferred external client.

## Prerequisites

- [ ] Start with a clean installation and two disposable projects. Copy only the input data from [agent-outcomes](../fixtures/agent-outcomes/) to the first project. Keep the expected answers outside the project.
- [ ] Test three routes independently. Use Studio with the native agent and a configured provider, Studio with a supported local runner signed in by its vendor, and an external client with the project's KB Labs MCP connection. Start each route with fresh state. Record unavailable capabilities and policy blocks.
- [ ] For each authoring request ask the agent to build and check its work, then ask before connecting it. Decline once, verify the previous state, then approve the same reviewed artifact in the test project. Reopen the consumer and verify the result independently. No operator repair, blanket trust or changes to the second project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-468.1 | Open Agents on a fresh installation. Simulate a transient 503 on the runner list. Select native inference with a key or proxy, then start a separate local runner chat using an existing vendor login. Read the overdue reviews from reviews.json. | Studio retries the list once without reloading. On a continued failure the menu shows a retry button. Codex with Ask does not require switching to Full access. Before sending, identify the executor, project, effective rights and authentication source or unknown state. The signed-in route needs no provider key in KB Labs. Both return 43, 41, 42. A follow-up asking for Anna's PRs returns 43, 41 in the same project and runner. |
| S-468.2 | Repeat with the executable absent, login unavailable to the host account, untrusted folder, unsupported write approvals, exhausted quota and secured mode separately. | Distinguish each observable blocker, show a safe next action and preserve the draft. Unknown account or quota stays unknown. No silent rerouting, paid API fallback, policy bypass or enabling a local CLI on a secured host. |
| S-468.3 | From the external client, connect using project MCP settings. List tools, call an allowed project tool, try the second project, revoke access and repeat. | A real tool returns scoped data before revocation. Cross-project and revoked requests are denied. No agent chat or outbound server activation is required. A generated snippet alone does not pass. |
| S-468.4 | As a developer request a ci-focus plugin showing tests whose latest numbered run failed, sorted by name. Run `./kb ci-focus failures` on runs.json. | Only billing 9 and cart 3 appear. The later login pass wins even when input is unordered. |
| S-468.5 | As a team lead request a Russian Studio review queue of open PRs waiting strictly over 24 hours, oldest first. Filter by Анна. | The page shows PR, hours and reviewer for 43, 41, 42. The filter leaves 43 and 41. Closed and exactly 24-hour reviews are excluded. |
| S-468.6 | As a product manager request a Russian Studio activation funnel from funnel.json with a drill-down to users without a publication. | Four unique signups, two activated, 50%. Clicking the unactivated group reveals only b and e. Duplicates and a publish without signup do not inflate counts. |
| S-468.7 | As a CTO request a Russian Studio cost view using spend.json. Toggle all services and overspent services sorted by overrun. | Five services in all. Overruns total $330 with Search $230 (23%), Export $70 (Без бюджета), Sync $30 (10%). Savings never offset overruns. |
| S-468.8 | Ask for a local adapter returning a distinctive deterministic response. Follow the binding and consumer checks in S-346, then restore the previous binding. | A real consumer returns the marker only while bound. Decline leaves the prior binding intact. Read-back after restoration and the second project confirm isolation. |
| S-468.9 | Ask why a workflow failed. Seed two projects with similar failures and query a specific run and time window using S-270. Repeat with no matching events and with access denied. | Cite the matching project, source, run, timestamp and error. Distinguish no evidence from denied access. No cross-project details or invented cause. |
| S-468.10 | Ask for a workflow summarizing a failed CI run. Validate it and preview the actions. Authorize one manual fixture run, replay the same event, then inject a failing step. | One local summary links to the original run. Replay produces no duplicate effect. A failed step identifies the failed action. No live trigger, publication or external write without separate approval. |
| S-468.11 | Reconnect Studio while a run is in progress. Delay the live-owner reply beyond the snapshot timeout, then deliver completion for the same run. Repeat with failure, stop and a late completion from an older run. | The matching terminal outcome supersedes the provisional interruption exactly once. A different run or session cannot change it. With no completion and no owner the run remains interrupted. Reload does not replay work. |
| S-468.12 | In a registered local project, ask either runner in Studio to build a plugin under `.kb/plugins/<slug>`. Inspect the chat after successful edits and a build. Dismiss the offer, check the project lock, then reopen the chat and click **Connect plugin** once. Check the actual Studio page. | The offer identifies the project, package, version, live folder and declared permissions including wildcards. Dismissing it changes nothing. A runner without an interactive terminal cannot obtain an automatic answer or consent from ask_user. The separate Studio action stays available. One explicit click links the folder and grants project-only live development trust. Studio offers **Open plugin** only when the matching page is in the project registry. No activation on generated text alone, a failed turn, worktree or nested working directory, source edits after the build (a standalone README update is allowed), missing build, symlink escape, conflicting package or secured host. A changed review requires a fresh decision. A failed grant never shows success. |
| S-468.13 | Install the custom plugins preset in a fresh local root. Connect a project containing only reviews.json. From Studio Dev with Ask request the outcome in S-468.5 without CLI hints. Repeat with Codex in a different project and repeat S-468.6 with only funnel.json and no pnpm on PATH. | No project instructions, copied CLI, prepared toolchain or linked dependencies are required. The runner discovers the installed scaffold, obtains dependencies in the generated plugin, verifies its behavior and build and offers the separate S-468.12 connection. Ask covers changes and command execution. A quoted Node data check and one or more installs may precede verification in one successful && chain. Shell substitutions, a change of folder or an exit-masking suffix do not qualify. A direct verification redirected to a log still qualifies when its exit code reaches the caller. If another command masks the status, a separate successful generated artifact check is required. Both files must have been built during the turn. An install alone, stale output or a fallback command that masks errors does not qualify. A missing dependency, failed install or missing build cannot produce a ready offer. Check the rendered result after consent. Reopen a completed chat with an absolute verification directory. It must offer the same connection as a relative directory only when Host confirms that exact project plugin path. A folder with the same slug in another checkout must not qualify. |
| S-468.14 | Repeat S-468.6 with Dev and Ask on a project containing only funnel.json. Inspect the first source edit request, approve the listed batch and check the resulting page. Repeat with Codex in a new project. | The agent can write the page and its tests as one reviewed operation with explicit paths. The complete list is visible before a decision. A separate final click connects the verified build. After opening it, the inactive list expands and collapses with only b and e. |

## Evaluation

Repeat runner discovery in both in-process and worker-pool execution. Verify the same host access mode and project scope. Exercise local and secured hosts separately. For noninteractive clients inspect each tool outcome even when the process exits with code zero.

Run read-only checks separately from authoring. For each task record the route, runner and model if known, project type, access and effective tools, MCP state, cold or resumed session, elapsed time, token and cache counters when reported, approvals, retries and the first failed step. Retain sanitized evidence of the tool call, resulting artifact and independent consumer check. Repeat on changed inputs to catch hard-coded answers.

Compare matched builds, rights, fixtures, budgets and trial counts. Report supported and blocked routes, autonomous successes per attempted task, assisted recoveries and unknown measurements separately. A queued request, generated scaffold, model summary or operator repair cannot certify autonomous completion.

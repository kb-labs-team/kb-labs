# Agents migration plan

**Date** 2026-12-15 · **Status** Proposed delivery sequence

## Goal and scope

Deliver one dependable developer chat first. A developer can inspect a
workspace, redirect a running task, recover the conversation and review a
small change with test evidence. Expand after the pilot demonstrates that loop.

The [runtime audit](2026-12-15-agent-runtime-audit.md) records current source
evidence and gaps. The proposed decisions are
[Studio navigation panels](../adr/0057-studio-navigation-panels.md),
[agent execution policy](../adr/0058-agent-execution-policy.md) and
[agent domain teams](../adr/0059-agent-domain-teams.md) and
[agent thread tools](../adr/0060-agent-thread-tools.md). Review their status
before implementation. Existing cases [S-141](../qa/scenarios/S-141-agent-session-lifecycle.md),
[S-299](../qa/scenarios/S-299-agent-token-budget.md),
[S-337](../qa/scenarios/S-337-studio-agents-follow-selected-project.md) and
[S-360](../qa/scenarios/S-360-agent-activity.md) retain their claims.

This sequence is a recommendation. Proposed cases remain optional and planned.
No release gate, remote host support or domain team rollout is implied.

## Delivery sequence

### 1. Control and recovery in small PRs

1. **Reconnect and Stop** — S-365.4 and S-365.6 only. Restore the active
   run identity on snapshot after F5 and stop the actual owner. Exercise
   disconnect and reload during a gated tool call. Add Studio Playwright
   claims first, then stream and stop-handler integration tests, then reducer
   unit tests. Verify no second execution.
2. **Interruption** — S-365.5. Restart the host during a run. Show persisted
   history and an interrupted state without replay. Add the user-surface claim,
   then process-restart integration and state-transition unit tests.
3. **Correction** — S-365.1. Drain corrections at the iteration boundary.
   Add a user-surface claim, then a gated runner integration test proving
   delivery once and unit tests for ordering and stale requests.
4. **Pending messages** — S-365.2. Define edit, delete and dispatch ownership.
   Add the Studio claim, then dispatch-race integration and queue unit tests.
5. **Stop boundary** — S-365.3. Verify repeated stop and in-flight settlement
   through the user surface, then the runner and handler integration boundary.
6. **Child outcomes** — S-366.1–4. Correct resolved failures and cancellation
   first. Add Activity user-surface claims, then executor integration tests for
   siblings, queue and depth limits, followed by focused unit tests.
7. **Publication outage** — S-366.5 and S-360.3. Verify the caller receives
   the original result with publication unavailable. Add the user-surface
   claim, then publisher integration tests that count provider invocations.

Confirm each test fails for the intended reason before implementation. Keep
each PR independently reviewable and retain existing session claims.

### Proposed run-control contract

The run owner serializes control operations against dispatch and terminal
transitions. Each request carries a stable control ID scoped to the project,
run and operation. Repeating the same ID returns the existing receipt.
Acknowledged means the owner accepted the request. Applied means the owner
reached the relevant boundary and changed execution. Rejected, stale and
interrupted outcomes remain visible to the caller.

Reconnect reads a conversation snapshot with active run identity and a
sequence cursor, then resumes changes after that cursor. If the cursor is
unavailable, fetch a fresh snapshot. A host restart marks unresumable work
interrupted and never reconstructs execution from history alone. Children
settle as completed, failed or cancelled according to their actual result;
a resolved failure remains failed. Parent cancellation prevents queued
children from starting. This contract is proposed for implementation and
verification in the PRs above.

### 2. Shared panel and one-chat daily pilot

Deliver [S-363](../qa/scenarios/S-363-studio-plugin-contextual-panels.md) before
[S-364](../qa/scenarios/S-364-studio-agent-chats.md). Define the panel through
the public SDK and keep Studio responsible for navigation and access.
Preserve project selection and deep links. Implement one chat using the
existing session owner. Add Playwright claims for panel navigation and chat
selection first, then SDK contract and data-client integration tests, then
focused component tests.

The pilot exit is a complete audit → small edit → diff → tests loop in one
selected project. Verify [S-367.1–3](../qa/scenarios/S-367-agent-instructions-workspace.md)
for local instruction and skill scope, the selected worktree and its diff.
S-367.4–5 remote-host and MCP checks follow the pilot once their contracts
are defined. Record the base commit,
changed paths and test result. Exercise a failed test and interrupted run.
If the pilot fails, retain the original checkout and conversation, disable
the new panel through its registration boundary, and return to the existing
session surface while fixing the failing claim.

### 3. Complete the first migration

Implement [S-368](../qa/scenarios/S-368-agent-model-routing.md) capability
resolution and bounded escalation, followed by
[S-369](../qa/scenarios/S-369-agent-tool-policy.md) execution authority and
plan approval. Tool policy must precede enabling broader autonomous edits.
Then implement [S-370](../qa/scenarios/S-370-agent-context-accounting.md)
context accounting, compaction and branching. Retain S-299 budget behavior
and attribute usage once across main and child calls.

For each slice, add the case's user-surface claim first, then provider,
tool-policy or persistence integration tests, then unit tests for deterministic
decisions. Verify unsupported settings, denied or expired approvals, unknown
usage and branch recovery. Exercise S-141 session lifecycle and S-337 project
switching on the combined path. Retire superseded UI only after the new
surface passes the same claims.

### 4. Later work

Define a remote host ownership and transport contract before promising remote
execution. Verify a matrix of local and remote hosts, worktree ownership,
reconnect, host failure and MCP availability. Keep local failures actionable
while remote support is unavailable.

[S-371](../qa/scenarios/S-371-agent-domain-teams.md) is future domain-team
work. Revisit after single-chat and delegation limits are verified. Establish
team ownership, resource budgets and cancellation before any swarm rollout.
The proposed domain-teams ADR provides the design direction.

[S-373](../qa/scenarios/S-373-agent-thread-tools.md) and S-370.7 cover the
project-shared REST/Studio pilot. Reuse existing sessions and the shared context projection.
Verify project scope, existing tool policy in every mode, non-disclosing
failures, idempotent delivery and reviewed compaction. The project-shared pilot
introduces no per-thread access control or multi-user ownership. See
[ADR-0060](../adr/0060-agent-thread-tools.md).

## Verification and rollback

Follow case → user-surface test → integration → unit → implementation.
Keep step IDs stable. Use installed Journey evidence for release cases and
Studio Playwright claims for UI behavior. Build affected packages in
dependency order and run their checks. A passing unit test alone cannot
verify a user-visible case.

Roll back a failing slice at its owner boundary. Preserve persisted sessions
and failed attempts for inspection. Never replay a side-effecting task to
repair telemetry or reconnect state. Record any changed product decision in
the decisions log before expanding scope.

## Implementation and evidence matrix

The cases remain the source of the expected behavior. The entries below
identify available test boundaries and remaining verification. Studio
fixtures simulate REST and WebSocket responses. They exercise rendering and
interaction without establishing provider, persistence or host behavior.
Release status remains unchanged. The local verification reported 69 default Studio
checks, 128 supplemental checks and 3 CLI checks passing. These results cover
the selected test suites and fixture boundaries. Installed provider and host
verification remains open as described below.

| Case | Implementation and evidence | Remaining verification |
|---|---|---|
| [S-363](../qa/scenarios/S-363-studio-plugin-contextual-panels.md) | Studio registry navigation, panel loading and attention subscriptions. The [navigation fixture](../../e2e/studio/fixture-cases/plugin-navigation.spec.ts) covers history, keyboard focus, permission denial, project availability and page retry. The [dynamic panel fixture](../../e2e/studio/fixture-cases/dynamic-panel.spec.ts) covers panel failure and retry. [Access](../../studio/app/src/utils/plugin-access.test.ts), [history](../../studio/app/src/utils/navigation-history.test.ts) and [attention](../../studio/app/src/utils/plugin-attention.test.ts) units cover filtering, scope and subscription cleanup. Browser fixtures use simulated registry and identity responses. | Verify the full permission, install/disable, pin and project matrix with installed plugins and secured identities. |
| [S-364](../qa/scenarios/S-364-studio-agent-chats.md) | Agents panel and conversation use the project scope. [Chat browser fixtures](../../e2e/studio/scenarios/default/cases/agent-chats.spec.ts) cover selection, organization, unread, nested work, drafts, paste, lazy diff and keyboard access. The project-switch fixture requires two registered projects. [Draft tests](../../plugins/agents/tests/__tests__/studio-chat-workspace.spec.ts) cover scope keys and filtering. | Verify project switching with a streaming installed run, both themes, and a real file diff. Images can be previewed and removed; the current text-only model path rejects image submission. |
| [S-365](../qa/scenarios/S-365-agent-controls-recovery.md) | [Control fixtures](../../e2e/studio/scenarios/default/cases/agent-controls.spec.ts) and [recovery fixtures](../../e2e/studio/scenarios/default/cases/agent-recovery.spec.ts) exercise routing, queue controls, stop settlement, interruption and reload. [Recovery tests](../../plugins/agents/tests/__tests__/run-recovery.spec.ts) cover the stream and owner boundary. | Verify a gated tool and host restart with the installed runtime, including repeated stop and dispatch races. |
| [S-366](../qa/scenarios/S-366-agent-delegation-activity.md) | Child lifecycle and publication are covered by [Activity tests](../../plugins/agents/tests/activity/agent-activity.spec.ts) and [task lifecycle tests](../../plugins/agents/tests/__tests__/task-lifecycle.spec.ts). | Verify nested outcomes, limits, cancellation and publication outage through the installed Activity surface. |
| [S-367](../qa/scenarios/S-367-agent-instructions-workspace.md) | [Instruction tests](../../plugins/agents/tests/__tests__/project-instructions.spec.ts) cover scoped origins and skills. [Worktree tests](../../plugins/agents/tests/__tests__/worktree-run.spec.ts) and [workspace browser fixtures](../../e2e/studio/scenarios/default/cases/agent-workspace-context.spec.ts) cover selection and diff boundaries. | Verify nested instructions and actual edits in two checkouts. Remote workspace ownership remains outside the local pilot. Verify configured MCP availability and failure with a live server. |
| [S-368](../qa/scenarios/S-368-agent-model-routing.md) | [Model routing tests](../../plugins/agents/tests/__tests__/model-routing.spec.ts), [plan integration tests](../../plugins/agents/tests/__tests__/rest-agent-control.integration.spec.ts) and [model browser fixtures](../../e2e/studio/scenarios/default/cases/agent-model-routing.spec.ts) cover settings, supported effort and revision-bound approval. S-368.5 covers the [platform contract](../../core/platform/src/adapters/llm.ts), [runtime forwarding](../../core/runtime/src/__tests__/default-policy-llm.test.ts), [broker forwarding](../../core/resource-broker/src/wrappers/__tests__/queued-llm.test.ts) and [SDK tier binding](../../shared/command-kit/src/helpers/use-llm.test.ts) with independent and legacy adapters. | Exercise actual automatic escalation and delegated model selection with a deterministic provider. Verify the configured live provider and selected model advertise and accept the requested effort. Browser fixtures alone cannot verify provider routing. |
| [S-369](../qa/scenarios/S-369-agent-tool-policy.md) | [Tool policy tests](../../plugins/agents/tests/__tests__/tool-policy.spec.ts) cover mode, hard restrictions and uncertain decisions. The REST pilot exposes access selection and links pending confirmations to Activity for approval. Approval ownership and expiry depend on the running Activity surface. | Verify approval expiry and denial with a running Activity interaction and actual tool settlement. |
| [S-370](../qa/scenarios/S-370-agent-context-accounting.md) | [Context tests](../../plugins/agents/tests/__tests__/context-history.spec.ts), [context browser fixtures](../../e2e/studio/scenarios/default/cases/agent-context.spec.ts) and [run spend fixture](../../e2e/studio/scenarios/default/cases/analytics-run-spend.spec.ts) cover inspection, proposals, branching and category display. Analytics aggregate tests cover run isolation and unknown usage. | Verify automatic compaction at the configured threshold and reconcile main, child, safety and compaction usage against actual provider events. |
| [S-372](../qa/scenarios/S-372-agent-cli-reasoning.md) | [CLI tests](../../plugins/agents/tests/__tests__/cli-reasoning.spec.ts) cover supported, unsupported, invalid and default effort. [Runner integration](../../plugins/agents/tests/__tests__/rest-agent-control.integration.spec.ts) verifies the CLI passes effort to the provider. [OpenAI](../../adapters/openai/src/llm.test.ts), [VibeProxy](../../adapters/vibeproxy/src/llm.test.ts) and [Gateway](../../adapters/kblabs-gateway/src/llm.test.ts) tests cover adapter support and rejection. | Verify with a configured live provider. OpenAI and VibeProxy require explicit support for the configured model. Gateway does not advertise effort support. No provider configuration is changed by the CLI flag. |

The pilot stores and lists chats within the selected project. Project members
with access to the Agents surface may see the same project chats. Drafts are
scoped to the browser session, project and chat. This pilot does not provide
private per-user chat storage or a remote execution host.

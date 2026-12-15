# Agent runtime audit

## Scope

This source review compares the current Agents plugin with the proposed
[S-365](../qa/scenarios/S-365-agent-controls-recovery.md),
[S-366](../qa/scenarios/S-366-agent-delegation-activity.md) and
[S-367](../qa/scenarios/S-367-agent-instructions-workspace.md) cases. These
cases remain planned and optional. No installed journey or runtime tests were
run for this review.

## Evidence and gaps

| Area | Source evidence | Gap to verify |
|---|---|---|
| Corrections | [Correct handler](../../plugins/agents/src/rest/handlers/correct-handler.ts) calls `injectUserContext` on the live runner and returns `applied` based on its presence. The optional target is recorded in analytics. | The response does not prove consumption by the next iteration or targeted child delivery. Verify delivery once and rejected stale requests. |
| Queue | [Run contract](../../plugins/agents/src/contracts/ws-messages.ts) permits a queued status. [Studio page](../../plugins/agents/src/studio/pages/AgentsPage.tsx) reconciles optimistic messages by client ID. | A queued status alone does not establish editable or deletable pending messages. Verify dispatch races at the owner boundary. |
| Stop | [Run manager](../../plugins/agents/src/rest/run-manager.ts) requests a graceful stop on a live runner. Its comment describes the iteration boundary after the current tool call. | Verify actual tool settlement, repeated stop and child cancellation with a controlled tool. |
| Recovery | [Session stream](../../plugins/agents/src/ws/session-stream-handler.ts) sends conversation snapshots. The Studio page reconnects and reconciles sequence gaps. Run manager holds live runners in memory and serializable state in cache for one hour. | Reconnect can recover conversation state. Host restart cannot restore a live runner from cached state alone. Verify interrupted status and prevent automatic replay. |
| Delegation | [Parallel executor](../../plugins/agents/src/core/agents/parallel-executor.ts) has concurrency, queue, depth and timeout settings. Defaults are 5, 20, 3 and 120000 ms respectively. Parent abort propagates to child controllers. | Verify sibling failure isolation, queued cancellation and limit behavior through the actual invocation path. Defaults describe this executor, not every execution mode. |
| Activity | [Publisher](../../plugins/agents/src/activity/agent-activity.ts) creates a root and child records from lifecycle events, updates numeric progress and suppresses publication errors. | Verify event coverage for failure and cancellation, and ensure publication loss leaves execution unchanged. Existing [S-360](../qa/scenarios/S-360-agent-activity.md) covers the baseline. |
| Instructions | [Prompt builder](../../plugins/agents/src/core/prompt/system-prompt-builder.ts) reads the first nonempty AGENT.md, KB_AGENT.md, .agent.md or CLAUDE.md in the working directory and truncates to 4000 characters. | This loader does not list AGENTS.md or traverse nested directories. Verify instruction precedence, scope and skill discovery before claiming support. |
| Workspace and diff | [Filesystem tools](../../plugins/agents/src/tools/tools/filesystem/filesystem.ts) expose targeted replacements and diff statistics. [Run contract](../../plugins/agents/src/contracts/ws-messages.ts) accepts a working directory. | A directory and edit statistics do not establish isolated worktree ownership, remote host execution or a base-aware review diff. Verify these separately. |
| MCP | [MCP tool pack](../../plugins/agents/src/mcp/client/mcp-tool-pack.ts) connects through stdio or SSE and exposes namespaced tools. [MCP server](../../plugins/agents/src/mcp/server/mcp-agent-server.ts) provides an agent-facing server interface. | Verify configured tool availability and failures through the selected project execution path. Client and server are separate boundaries. |

## Confirmed source defects

- [Runner](../../plugins/agents/src/core/core/runner.ts) copies
  `injectedMessages` into the initial message list before entering the loop.
  A correction arriving after that copy is not consumed by that loop.
- The runner's `spawnChildAgent` converts errors to a resolved result with
  `success: false`. [Task middleware](../../plugins/agents/src/core/middleware/builtin/task-middleware.ts)
  marks every resolved result completed, so failed children can appear successful.
- [Agents page](../../plugins/agents/src/studio/pages/AgentsPage.tsx) clears
  `currentRunId` on session change and sets it after a new submit. A page
  reload can restore a conversation without restoring the ID needed to stop it.

## Workspace boundaries

The platform has [worktree](../../adapters/workspace-worktree),
[local filesystem](../../adapters/workspace-localfs) and
[agent workspace](../../adapters/workspace-agent) adapters. The
[in-process backend](../../core/plugin-execution-factory/src/backends/in-process.ts)
attempts materialization when a provider exists and falls back to the original
plugin root on failure. This concerns plugin execution, and does not establish
a user-facing Agents worktree or remote-host contract. Workflow has separate
[worktree lifecycle tests](../../services/workflow/daemon/src/__tests__/worker-lifecycle.e2e.test.ts).
Define ownership and failure behavior before reusing these facilities.

## Verification boundaries

For S-365, start with a Studio journey using a deterministic provider and
controllable tool, then exercise REST and session-stream behavior with
integration tests. Use unit tests for queue ordering and stop boundaries where
those mechanisms exist. Test a host restart separately from a socket reconnect.

For S-366, observe parent and child Activity through the project API and Studio.
Use executor integration tests for rejection, cancellation and sibling
outcomes. Test publication failure without invoking the provider twice.

For S-367, use separate Git checkouts and a worktree with a known base. Observe
instructions, file changes and the resulting diff through the user surface.
Check loader precedence and MCP connection failures at integration boundaries.
Remote execution requires a defined host contract before a passing journey can
be claimed.

Follow case-first ordering for implementation. Keep the existing
[S-360](../qa/scenarios/S-360-agent-activity.md) claims intact and reconcile
overlapping coverage when adding tests. These proposed cases do not change
release scope.

# @kb-labs/agent

> Autonomous AI agents — execute tasks, generate plans, edit files, and debug runs.

![license](https://img.shields.io/badge/license-MIT-green)
![platform](https://img.shields.io/badge/kb--labs-%3E%3D0.1.0-orange)
![tags](https://img.shields.io/badge/tags-agent%20%7C%20autonomous%20%7C%20llm%20%7C%20orchestration-lightgrey)

---

## Overview

Agent System gives you a general-purpose AI agent that can read and write files,
run shell commands, search your codebase, and maintain memory across sessions.
Four modes cover the main use cases: direct execution, plan-first, targeted file
editing, and post-mortem debugging from a trace file.

---

## Features

- Four modes: `execute`, `plan`, `edit`, `debug`
- Plan → approve → execute lifecycle with plan review before any action
- Per-session memory — agent remembers context across tasks in the same session
- File change history with per-change diffs
- Rollback any agent-made changes (by change ID, file, session, or timestamp)
- Trace toolchain — inspect token usage, context windows, tool calls, errors
- Quality reports — KPI aggregation across recent runs
- Real-time event streaming over WebSocket
- Studio UI for visual session management

### Tool discovery

An agent starts with a small set of tools for reading files, searching,
running commands, asking the user and reporting results. Plan mode also
includes plan tools. The agent can call `tool_search` with a name or group,
such as `filesystem` or `memory`. Matching permitted tools become available
on the next model request for that run. Other runs start with their own
tool sets. Existing tool permissions still apply.

Small MCP catalogs remain directly available. Large catalogs use their
server's search and call tools to inspect and invoke allowed operations.
For large catalogs, `tool_search` identifies the server search tool in
`via`. Search that server for the exact name to inspect the input schema.

In Studio, expand an action group to see which MCP server handled each
operation. Expand a search to inspect matches or a call to preview its
result. Open **Technical details** for the exact tool name and output.

If the local gateway port changes and the old connection is refused,
the built-in `kb-labs` project endpoint can use the live local gateway.
This requires a matching project path and no configured credentials.
The saved address and list of allowed tools stay unchanged.
The Studio context inspector separates base and dynamically loaded
definitions and shows MCP definitions separately.

---

## Requirements

**KB Labs platform** `>= 0.1.0`

**Platform services**

| Service | Required | Purpose |
|---------|----------|---------|
| `llm` | Required | Agent reasoning |
| `cache` | Optional | Result caching |
| `analytics` | Optional | KPI tracking |

---

## Installation

```bash
pnpm kb marketplace install @kb-labs/agents
```

---

## Commands

### Running tasks

```bash
kb agent run --task="Create analytics system"          # execute immediately
kb agent run --task="Add auth" --mode=plan             # generate plan first
kb agent run --task="Add auth" --mode=plan --approve   # generate + auto-approve
kb agent run --task="Add auth" --mode=plan --approve --execute  # plan + execute in one step
kb agent run --task="Fix bug" --mode=edit --files src/auth.ts   # edit specific files
kb agent run --task="Why crash?" --mode=debug --trace .kb/traces/trace-123.json
kb agent run --task="Heavy refactor" --timeout=300 --budget=500000
kb agent run --task="..." --session-id=abc --verbose   # resume session
```

### Starting a chat

Choose **Current branch** below the new message box to work in the checkout
or select **Isolated worktree** to keep changes separate. Isolation requires
a Git worktree provider. The chat keeps its workspace when you approve a plan,
queue a message or return later. Start another chat to switch workspaces.

Use **+** for attachments and commands. Switch to planning with `/plan` and
dismiss the Plan chip or use `/execute` to resume execution mode.

### Chat commands and compaction

In Studio, type `/` in the composer to discover commands. Use `/help` for
the full list. In a completed chat, use `/compact preserve file paths` to
propose a summary for review. Applying it changes future context while keeping
the original conversation. Declining leaves context unchanged.

The CLI can list commands and review compaction for an existing session.
Replace `SESSION_ID` and `PROPOSAL_ID` with the session and the proposal ID
returned by the preceding command.

```bash
kb agent slash run --command /help
kb agent slash run --command "/compact preserve file paths" --session-id SESSION_ID
kb agent slash run --command /compact --session-id SESSION_ID --proposal-id PROPOSAL_ID --decision apply
```

Use `--decision decline` to discard a proposal. Compaction requires an idle
session. Studio controls such as `/model` and `/worktree` are available
in Studio.

Project administrators can add aliases to the agents configuration using
`slashCommands`. Each alias names a built-in target and its matching kind.

```json
{
  "slashCommands": [
    { "name": "review-context", "description": "Inspect context", "kind": "client", "target": "context" }
  ]
}
```

### Trace debugging

```bash
kb agent trace stats show     --task-id=task-123            # tokens, cost, timing
kb agent trace list    --task-id=task-123 --type=llm:call
kb agent trace iteration show --task-id=task-123 --iteration=3
kb agent trace context show   --task-id=task-123            # context window + truncations
kb agent trace doctor  --task-id=task-123            # comprehensive diagnostic report
```

### Quality control

```bash
kb agent quality report show                   # last 24h
kb agent quality report show --days=7
kb agent quality report show --session-id=abc
```

### File change history

```bash
kb agent history list                             # all recent changes
kb agent history list --session-id=abc
kb agent history list --file=src/index.ts
kb agent diff     --change-id=change-abc123  # line-by-line diff
kb agent rollback --change-id=change-abc123  # undo one change
kb agent rollback --session-id=abc --dry-run # preview session rollback
kb agent rollback --after="2026-05-01T00:00:00Z"
```

### Tool access

In Studio, open **Tool access** beside the composer. The lightning control
selects the model independently. CLI runs accept `--tool-policy ask`,
`--tool-policy auto` (default), or `--tool-policy full`.

- **Ask** is the Studio default. Reads and session plans proceed. Approve or
  deny other changes and shell commands in the chat or in **Activity** within
  60 seconds. A CLI run shows the pending request and waits for Activity.
- **Auto** applies rules before model scoring. Routine reads and scoped edits
  skip scoring. Shell commands require a bounded low-risk decision or approval.
- **Full access** skips discretionary prompts. Hard restrictions still apply.

To review a pending request, open the Studio notification bell and follow
the request to its chat. You can also open the request in **Activity** and
select **Open agent session**. While the agent waits, review the command
and its working directory above the message field. Choose **Deny** or
**Allow once**. Opening the chat leaves the decision pending.
The request disappears as soon as you choose. If Studio cannot deliver the
decision, it restores the request while it is still valid so you can retry.

To reuse a routine command, check **Remember for this project** before approving.
Or open **Agent settings → Command permissions**, enter `git status --short`
and `.` for the project root, then select **Add permission**. Other chats can
run that exact command in the same directory. Choose **Revoke** to ask again
in Ask mode. Only supported routine commands can be saved. Wildcards,
arbitrary scripts and risky commands cannot be saved.

Project permissions require the document database. For approvals in local
mode, open Studio directly through the local Gateway. In secured mode, sign
in with a browser session that has permission to answer Activity requests.

### During a run

Type a message without attachments to reveal **Correct**. Select it to steer
the current run. To save the message for the next turn, press Enter or open
the menu beside **Correct** and select **Queue message**. Shift+Enter adds a
new line. **Stop** remains available even when the draft is empty.

When a shell command fails, the chat shows the exit code and a diagnostic
from the command when available. Expand the Bash row to inspect its output.

**Full flag reference — `kb agent run`**

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--task` | `string` | — | Task description |
| `--mode` | `execute \| plan \| edit \| debug` | `execute` | Agent mode |
| `--session-id` | `string` | auto | Session ID for continuity |
| `--approve` | `boolean` | `false` | Auto-approve generated plan |
| `--execute` | `boolean` | `false` | Execute plan immediately after approval |
| `--files` | `string[]` | — | Target files (edit mode) |
| `--trace` | `string` | — | Trace file path (debug mode) |
| `--complexity` | `simple \| medium \| complex` | — | Task complexity hint (plan mode) |
| `--timeout` | `number` | — | Abort after N seconds (exit 124) |
| `--budget` | `number` | — | Token budget override |
| `--dry-run` | `boolean` | `false` | Preview without applying (edit mode) |
| `--verbose` | `boolean` | `false` | Verbose output |
| `--debug` | `boolean` | `false` | Emit full prompts/responses as events |
| `--json` | `boolean` | `false` | Structured JSON output |

---

## REST API

Base path: `/v1/plugins/agents`

Requires the `gateway` plugin.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/v1/plugins/agents/run` | Start a new agent run |
| `GET` | `/v1/plugins/agents/runs/:runId/status` | Get run status |
| `POST` | `/v1/plugins/agents/runs/:runId/correct` | Send correction to running agent |
| `POST` | `/v1/plugins/agents/runs/:runId/stop` | Stop a running agent |
| `GET` | `/v1/plugins/agents/sessions` | List sessions |
| `POST` | `/v1/plugins/agents/sessions` | Create a new session |
| `GET` | `/v1/plugins/agents/sessions/:id` | Get session details |
| `GET` | `/v1/plugins/agents/sessions/:id/turns` | Get session turns |
| `GET` | `/v1/plugins/agents/sessions/:id/plan` | Get current plan |
| `POST` | `/v1/plugins/agents/sessions/:id/plan/approve` | Approve plan |
| `POST` | `/v1/plugins/agents/sessions/:id/plan/execute` | Execute approved plan |
| `POST` | `/v1/plugins/agents/sessions/:id/plan/spec` | Generate spec from plan |
| `GET` | `/v1/plugins/agents/sessions/:id/plan/spec` | Get current spec |
| `GET` | `/v1/plugins/agents/sessions/:id/changes` | List file changes |
| `GET` | `/v1/plugins/agents/sessions/:id/changes/:changeId/diff` | File change diff |
| `POST` | `/v1/plugins/agents/sessions/:id/rollback` | Rollback changes |
| `POST` | `/v1/plugins/agents/sessions/:id/approve` | Approve changes |

**WebSocket** — `/v1/ws/plugins/agents/sessions/:id/stream`
Real-time event stream for a session (all runs). Idle timeout: 1 hour.

---

## Studio

Adds an **Agent** page to KB Labs Studio.

| Page | Route | Description |
|------|-------|-------------|
| Agent | `/p/agent` | Session management, run history, live output |

Access via **Studio → Agent** in the sidebar.

---

## Permissions

| Category | Scope | Reason |
|----------|-------|--------|
| Filesystem (rw) | `**/*`, `.agent-memory/**` | File editing + memory storage |
| Environment | `KB_*` | Platform configuration |
| Platform | `llm`, `cache`, `analytics` | Core functionality |
| Quotas | 30 min timeout, 1 GB RAM | Complex multi-step tasks |

---

## Artifacts

| Path | Description |
|------|-------------|
| `.agent-memory/memory.json` | Persistent agent memory (facts, project context) |

---

## Changelog

### 0.1.0

- Initial release: execute, plan, edit, debug modes
- Trace toolchain: stats, filter, iteration, context, diagnose
- File change history with rollback
- Quality reporting

## Context sources

The context inspector estimates input from the latest model request. Expand
Source breakdown to inspect core instructions, project guidance, skills and
runtime context by name. Counts use a character estimate and can differ from
provider billing. Identical handoff and working summaries are included once;
distinct summaries remain available to the agent.

---

## License

MIT

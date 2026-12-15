---
id: S-367
title: Agents — Apply project instructions in the selected workspace
persona: solo-developer
area: agents
priority: P1
status: planned
release: false
modes: [local]
surfaces: [studio, api]
---

## User value

As a developer I can direct an agent to the intended checkout and review the
changes it made under that checkout's instructions.

## Prerequisites

Select Agents and Studio. Prepare two Git checkouts with distinct instructions,
a project skill, and a deterministic provider that edits one tracked file.
Use an explicitly configured MCP test server for the tool availability check.

## Steps

| # | Action | Expected |
|---|---|---|
| S-367.1 | Run a task in the first checkout with root and nested AGENTS.md instructions. | Applicable instructions are loaded for the target path with their origin visible. Instructions from the other checkout do not apply. |
| S-367.2 | Run a task matching the project skill. | The agent can discover and read the selected skill from the checkout. Missing skills are reported without inventing their contents. |
| S-367.3 | Run against an isolated worktree and inspect the resulting diff. | Changes appear in the selected worktree. The diff identifies its base and changed paths; the original checkout remains unchanged. |
| S-367.4 | Select an unavailable remote host or workspace and attempt a run. | The request fails with an actionable reason before local files are modified. |
| S-367.5 | Invoke a configured MCP tool, then repeat with the server unavailable. | The tool result or failure is associated with the run. An unavailable server cannot silently produce a successful result. |
| S-367.6 | Continue a session in its project with a different execution working directory. Then try the same session ID from another project, supplying the original checkout as the working directory. | Session history remains in the current project while execution uses the selected checkout. The other project reports the session missing before starting work, even when the working directory contains that session. |

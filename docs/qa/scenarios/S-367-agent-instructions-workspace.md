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
| S-367.7 | In a new Studio chat choose an isolated worktree and an optional source ref. Send a task that edits a file, queue a follow-up and reload the chat. Continue the work, then create a separate chat. If starting fails, change the workspace and retry. | Only the new composer offers Current branch or Isolated worktree. The queued message and later turns reuse the original worktree and its edits. Each run can show the diff against the original base. The new chat defaults to the current branch. A failed start retains the draft through workspace changes for retry. |
| S-367.8 | Create a plan in an isolated chat, review and execute it, then try switching its checkout or continuing after its worktree is unavailable. | Plan review uses the project session. Execution uses the same isolated checkout. Changing the choice or losing the worktree prevents execution with a clear error. No replacement checkout is created and the project files stay unchanged. |
| S-367.9 | Edit a file with compatible requirements in root and nested AGENTS.md files. Ask for a read-back verification. | The agent applies both sets of requirements, checks the edit against them, and gives nearer instructions precedence only where they conflict. |
| S-367.10 | Request a file under a directory with previously unseen instructions. Inspect the first tool result and retry on the next model turn. | The result explains that the tool is paused for project rules, identifies their path and asks for a retry of the original operation after reviewing the supplied instructions. It does not imply a file permission failure. |
| S-367.11 | Run the CLI from a local installation with a shared document database and two unregistered working directories. Test both a missing project ID and the runtime’s platform scope. Use the same session ID, run ID and managed process ID in both. Resume in each root and through a symlink to the first. Repeat on another node with an explicit project ID. | Each local root keeps its own history, turn numbers and process records. Aliases of the same root share state. Internal storage keys never appear as project IDs in process lists. Unscoped legacy database rows cannot populate a local checkout. A registered project retains cross-node continuity under its tenant and project ID. |
| S-367.12 | Start a Studio chat at project root and inspect a file inside a nested package. In a new turn ask for “more details” without selecting a directory. Compare an explicit subdirectory selection. | The follow-up keeps the session checkout and its project MCP scope. Words in the request, repository names and file history cannot change the execution directory. An explicitly selected, valid directory remains supported. The host tracks one completion per request. |

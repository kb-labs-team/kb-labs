---
id: S-477
title: Agents — Session net diff, preserved history and worktree handoff
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, api]
---

## User value

As a developer I can inspect the true net diff across all turns of a coding session beside the conversation, preserve turn-by-turn change history, and cleanly handle reverted files, conflicts, binary assets and isolated worktrees.

## Prerequisites

- [ ] A registered Git project with `@kb-labs/agents` enabled.
- [ ] A session containing multiple turns that modify several files, including one file edited five times and restored to its original content, one file deleted and recreated, one binary file change, and one external manual edit.

## Steps

| # | Action | Expected |
|---|---|---|
| S-477.1 | Call `GET /v1/plugins/agents/sessions/:id/changes` and `GET /v1/plugins/agents/sessions/:id/net-diff`. Open the `Changes` tab in `Right Inspector`. | `/changes` preserves the existing per-turn history contract unchanged. `/net-diff` compares each file's initial vs. final state: the file edited five times and reverted contributes zero net changes (marked `reverted` only when explicitly filtered). |
| S-477.2 | Inspect the deleted-and-recreated file, binary file, and externally edited file in `Right Inspector` → `Changes`. | Delete+recreate shows a clean net diff against the initial baseline. Binary changes display metadata without garbled text diffs. Externally modified files are flagged as `conflict` so the user cannot silently overwrite manual edits. |
| S-477.3 | Run a multi-turn task in `Isolated worktree` mode, inspect `Changes` (`diffStats`: `+added -removed · files`), and trigger rollback of one file. | `Sessions Hub` row displays accurate `diffStats` matching `/net-diff`. Single-file rollback restores only that file to its baseline without affecting other changed files. `@kb-labs/agents` does not hardcode links to sibling plugins (`ADR-0073`). |
| S-477.4 | Run `kb agent diff --session-id <id> --aggregate --json`, `kb agent diff --session-id <id> --json`, and `kb agent rollback --session-id <id> --file <path>` from the CLI. | `--aggregate` matches `GET /sessions/:id/net-diff` (reverted file excluded from net file count); default `kb agent diff` preserves turn/run inspection; targeted rollback matches Studio behavior and refuses conflicting external edits unless explicitly forced. |
| S-477.5 | Start an `Isolated worktree` chat from default `HEAD`, another from an explicit branch/commit `sourceRef`, and attempt a third with a nonexistent `sourceRef`. | Valid chats materialize isolated worktrees and display an explicit `worktree` badge and branch in both the workspace header and `Sessions Hub`. Invalid `sourceRef` fails with a typed ADR-0049 error and hint while preserving the unsent draft and creating zero orphaned worktree directories. |
| S-477.6 | Inside an `Isolated worktree` session in a project with project-scoped MCP servers configured, inspect available tools and workspace context. | Project-scoped MCP servers from the main checkout are intentionally omitted inside the worktree (`S-374`) with an explicit non-alarming notice in the context chip, while checkout files outside the worktree remain untouched. |
| S-477.7 | In a completed worktree session with net changes, test (a) clean apply (`POST /sessions/:id/worktree/apply`) to the target branch, (b) apply when the target branch has conflicting manual edits on the same lines, and (c) discarding an unwanted worktree (`DELETE /sessions/:id/worktree`). | Clean apply transfers exact net changes onto the target branch and updates worktree status. Conflict fails safely with `409`, lists conflicting file paths, and leaves both target checkout and worktree intact without half-applied files. Discard removes the worktree cleanly while preserving read-only session history and final `net-diff` metadata. |
| S-477.8 | Run `kb agent diff --session-id nonexistent --aggregate --json`, `kb agent rollback --session-id <id> --file <externally-edited> --dry-run --json`, `kb agent rollback --session-id <id> --file <externally-edited> --json` (without `--force`), and then with `--force`. | Nonexistent session exits non-zero with typed `KB_SESSION_NOT_FOUND`. `--dry-run` previews without mutating disk. Conflicting rollback without `--force` refuses with conflict details and non-zero exit. `--force` applies explicitly and logs the override. |

## References

- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-364](./S-364-studio-agent-chats.md), [S-423](./S-423-agent-sessions-managed-processes-and-independent-commit.md)

---
id: S-511
title: Agents — Right Inspector v2 file viewer, multi-runner git diff, and batched inline review
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, api, agent]
---

## Goal

Developers inspecting an agent session in Studio can open referenced workspace files safely in place with syntax highlighting, review real working-tree diffs across all runners (Native, Codex, Claude, AGY), queue batched inline review comments quoting exact code lines, and track context and run tool timelines in a calm two-level resizable inspector.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] An active agent session pointing to a real workspace directory (git repository for `S-511.3`).
- [ ] Lazy `@kb-labs/sdk/studio-code` bundle available in Studio (`S-506`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-511.1 | Request `GET /v1/plugins/agents/sessions/:sessionId/file?path=<relPath>` for a normal text file, a file containing a synthetic `kbl_pat_*` secret, a >500 KB text file, a PNG image, an SVG file, a symlink escaping the workspace, a `..` traversal path, `.env`, `id_rsa`, and `.env.example`. | Normal text returns UTF-8 content with `lineCount` and `mtimeMs`. Synthetic secrets are redacted via `redactSecrets`. Files over 500 KB truncate cleanly with `truncated: true`. Valid PNG/JPEG/GIF/WebP files (verified by extension and magic bytes) return `isImage: true` with a base64 `imageDataUrl`. SVG files NEVER return `imageDataUrl` (returned as plain UTF-8 source text with `isImage: false`). Symlinks (`O_NOFOLLOW` + `fstat`/`realpath` `dev`/`ino` check), secret denylist paths (`.env`, `id_rsa`, etc.), and out-of-workspace escapes fail closed with `403 KB_AUTH_FORBIDDEN`; `..` or invalid paths fail with `400`/`403`; `.env.example` is allowed. |
| S-511.2 | Request `GET /v1/plugins/agents/sessions/:sessionId/files?q=<query>&limit=<n>`. | Returns workspace files respecting `.gitignore`, excluding `.git`, `node_modules`, `.kb`, and secret denylist paths, filtered case-insensitively by `q`, and capped to `limit` (clamped `1..500`) with `total` and `truncated`. |
| S-511.3 | Edit a tracked file (including a synthetic `kbl_pat_*` secret), create an untracked source file, and create an untracked `.env` file in the session's git repo, then request `GET /v1/plugins/agents/sessions/:sessionId/git-diff`. | Runs `git` strictly via `execFile` with `GIT_SAFE_PREFIX`, returning unified diffs for both tracked modifications and untracked new files regardless of which runner made the edits (Native, Codex, Claude, AGY). Secret files such as `.env` are skipped, secrets inside diff hunks are redacted, and total output is capped at 2 MB / 200 files with `truncated: true`. |
| S-511.4 | Click a workspace file link (including `:42`, `:10-25`, or `#L10-L25` ranges) inside a Markdown assistant message or a clickable file reference inside `shell_exec` output. | Opens a closeable `file:<path>` dynamic tab inside `RightInspector` backed by lazy `@kb-labs/sdk/studio-code` `UIFileViewer` (Shiki JS-engine syntax highlighting, Markdown Preview/Source toggle, raster image preview, target line highlight). `.transcriptScroll` uses `overflow-x: hidden` so long outputs never horizontally scroll the chat pane. |
| S-511.5 | Open `RightInspector` on desktop, toggle inspector width (`460 ↔ 860px`), switch between `Session` and `Working tree` in `Changes`, add batched inline review comments on diff lines and send them to the chat composer, use `Commit changes…` and `Copy Markdown`, inspect the `Context` hero KPI, and inspect a run's `RunToolTimeline` in `Runs`. | Inspector shows a 2-level tab bar (44px pinned core tabs `Changes`/`Plan`/`Runs`/`Context` plus a 32px dynamic strip for closeable `file:*`/`surface:*` tabs), updates width via controlled `UIInspectorPanel` props, auto-selects `Working tree` when `net-diff` is empty and `git-diff` has changes, renders diffs with Shiki `UICodeDiffViewer`, quotes exact `lineContent` for each inline review comment inserted into the composer draft, shows context usage KPI + remaining budget + cache hit rate, lists paired tool calls with clickable file links in `Runs`, and refreshes open `file:*` / `git-diff` views when a turn completes or `file:changed` fires. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [S-494](./S-494-agent-session-net-diff.md), [S-506](./S-506-studio-code-and-diff-viewer.md)

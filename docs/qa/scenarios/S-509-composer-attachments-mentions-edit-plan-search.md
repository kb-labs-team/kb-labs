---
id: S-509
title: Composer Attachments, Mentions, Edit & Rerun, Plan Actions, and Chat Search
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## Goal

Developers can attach binary images, PDFs, and text files out-of-band without bloating conversation JSON or breaking session ACLs, reference workspace files/folders/git context via `@`-mentions with secret-denylist protection, edit and rerun any prior user turn cleanly, approve/execute or send revision feedback on plans in one click, and search across full session history with secret-redacted snippets.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] Studio Agent workspace open in local or secured mode.
- [ ] An authenticated operator with `plugin:@kb-labs/agents:run` (and `plugin:@kb-labs/agents:read` for search/downloads).

## Steps

| # | Action | Expected |
|---|---|---|
| S-509.1 | Upload valid PNG, JPEG, WebP, GIF, PDF, and UTF-8 text attachments via `POST /v1/plugins/agents/attachments` (and attempt SVG, `text/html`, XML, spoofed magic bytes, path-traversal filename, empty payload, and `> 5 MB` payload). Bind valid `attachmentIds` in `POST /v1/plugins/agents/run`, fetch via `GET /v1/plugins/agents/attachments/:attachmentId` as owner and as another user in secured mode, then delete the session via `DELETE /v1/plugins/agents/sessions/:sessionId`. | Valid uploads return `200` with `att_<24hex>` ID, verified MIME, `kind`, `sizeBytes`, and `sha256` stored under `.kb/agents/attachments/` (no raw bytes, host filesystem paths, or base64 in `turns.json`/`events.ndjson`/prompts). SVG, HTML, XML, active markup (`<?xml?><svg>`, `<script>`, `<iframe>`), spoofed magic bytes, traversal filenames, empty files, and oversize payloads are rejected (`400`). Non-owner access (including binding to another user's `sessionId`) in secured mode is rejected (`403 KB_AUTH_FORBIDDEN`). Deleting the session removes bound attachment `.bin` and `.meta.json` files from disk. In Studio, paste/drop/picker uploads attach chips and render user-turn previews. |
| S-509.2 | Query `GET /v1/plugins/agents/workspace/mentions?q=<query>` (both without `sessionId` for new chats and with `sessionId` for an existing worktree session) and submit `contextRefs` (`file`, `folder`, `git`) to `POST /v1/plugins/agents/run`. | Mentions return ranked `file`, `folder`, and `git` (`@git:diff`, `@git:branch`) items excluding `.env`, private keys, `.git`, `.ssh`, `.kb/secrets`, and symlinks escaping root (capped at 25 items). Run resolution enforces `openWorkspaceFileSafely`, max 10 refs, 32 KB per-ref / 96 KB total caps, and `redactSecrets()` before appending context to the runner prompt while persisting only structured `contextRefs` metadata on the user turn. Unknown `sessionId` returns `404`. In Studio, typing `@` opens a keyboard-navigable popover and inserts removable chips. |
| S-509.3 | Edit a completed user turn via `POST /v1/plugins/agents/sessions/:sessionId/turns/:turnId/edit-rerun` with an updated prompt (also test while a run is active, on an automation session, and on an assistant/unknown turn). | Turns with `sequence >= target.sequence` are atomically truncated from reconciled FS+DB turns and `events.ndjson` (and `session.task` updated when editing Turn 1), any stale `ContextHistory` summary with `throughSequence >= target.sequence` is cleared, `vendorSessionBinding` is cleared so CLI runners do not reuse stale thread state, existing workspace edits are preserved, and a fresh run starts on the same session holding the reservation atomically. Active runs return `409 KB_ACTIVITY_CONFLICT`, automation sessions and non-owners return `403`, and assistant/missing turns return `400`/`404`. In Studio, inline editing supports `Cmd/Ctrl+Enter` to submit and `Esc` to cancel. |
| S-509.4 | Trigger `POST /v1/plugins/agents/sessions/:sessionId/plan/approve-and-execute` and `POST /v1/plugins/agents/sessions/:sessionId/plan/feedback` (also test stale revision, already-executed plan, and empty feedback). | `approve-and-execute` approves and starts execution atomically under a single `withPlanLock`, returning `{ sessionId, planId, runId, eventsPath, revision, approvedAt }`. `feedback` records `revisionFeedback`, resets plan status to `draft` under `withPlanLock`, starts a `mode: 'plan'` revision run incorporating the feedback, and returns the new post-feedback `revision`. Both roll back `plan.json` atomically if run startup fails. Stale revisions and already-executed plans return `409 KB_ACTIVITY_CONFLICT`, empty feedback returns `400`, and non-owners / automation sessions return `403`. In Studio, inline `PlanApprovalCard` and `PlanReview` offer 1-click approve-and-run and inline feedback submission. |
| S-509.5 | Call `GET /v1/plugins/agents/sessions/search?q=<query>&archived=<bool>&limit=<n>` across multiple sessions containing title matches, task matches, assistant message matches, archived sessions, and secret tokens inside a message. | Matches search `name`, `task`, and persisted user/assistant turn text, rank title > task > message, respect `archived` and caller ownership/permissions in secured mode, return bounded ~140-char snippets with secrets redacted via `redactSecrets()`, and cap `limit` at 50. Empty or oversized queries are rejected (`400`). In Studio, `ChatList` debounces server search and highlights matches using safe React elements (no raw HTML injection). |

## Execution tiers

- `S-509.1`–`S-509.5` backend & security boundaries: real-filesystem / real-git / real-store integration tests under `plugins/agents/src/rest/handlers/*-handler.test.ts`.
- `S-509.1`–`S-509.5` Studio UI & keyboard UX: Vitest component tests under `plugins/agents/src/studio/` and live Playwright verification on an isolated stand.

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [S-364](./S-364-studio-agent-chats.md)
- [S-507](./S-507-agent-right-inspector-file-and-diff-workspace.md)

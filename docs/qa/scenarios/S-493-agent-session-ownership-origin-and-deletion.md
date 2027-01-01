---
id: S-493
title: Agents — Session ownership, server-derived origin and clean deletion
persona: developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, api]
---

## User value

As a developer I can organize and filter agent sessions by where they originated, safely delete my own manual or CLI scratch chats, and trust that automation and workflow audit sessions cannot be accidentally destroyed.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] Sessions created with server-derived origins: `studio`, `cli`, `workflow`, `trigger`, and `subagent`.
- [ ] In `secured` mode, a `developer` user and a `project-admin` user in the same project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-493.1 | Attempt to pass forged `origin: { kind: "workflow" }` or `ownerUserId` in `POST /v1/plugins/agents/run` from Studio and CLI. | Server ignores or rejects client-supplied provenance fields and stamps authoritative `origin` (`studio` or `cli`) and `ownerUserId` from the authenticated principal. Every newly created session conforms to the clean no-legacy schema without `'unknown'` origin states. |
| S-493.2 | Open `/p/agent` and filter the `Sessions Hub` across `All`, `Mine`, `Automations` and `Needs action`. Inspect non-studio rows. | `Automations` shows only `origin.kind` in `workflow | trigger`. `Needs action` shows only `waitingApproval`, `failed` and `interrupted` (excluding passive `running`). Non-studio rows display a compact origin badge without truncating the title. |
| S-493.3 | As a `developer`, open `⋮` → `Delete` on one of your own `studio` sessions, confirm in `UIConfirmModal`, and inspect the session and out-of-checkout access profile store. | The session is deleted via `DELETE /v1/plugins/agents/sessions/:id` (`sessions-delete` Tier-2 capability), its draft and out-of-checkout `accessProfileId` state are cleaned up, and the session disappears from the list and URL. |
| S-493.4 | Attempt to delete an actively running session via Studio and `DELETE /v1/plugins/agents/sessions/:id`. | Both UI and API refuse deletion with `409`, instructing the user to stop the run first while leaving the active run intact. |
| S-493.5 | As a `developer`, try to delete another user's session or a `workflow`/`trigger` session via API and UI. Repeat as `project-admin`. | `developer` receives `403` and sees no destructive delete action on shared automation sessions (`Archive` remains available where permitted). `project-admin` with `plugins:write` can delete project automation sessions after explicit confirmation. |
| S-493.6 | Run `kb agent sessions list --origin=workflow --json`, `kb agent sessions list --origin=cli --json`, and `kb agent sessions delete --session-id <id> --yes --json` for both an owned CLI session and a protected `trigger` session. | CLI filtering matches Studio exactly (while `kb agent history list` remains file-change history). Owned `cli` session deletion succeeds and removes its associated state; attempting to delete a protected `trigger` session as `developer` fails with non-zero exit and `KB_AUTH_FORBIDDEN`. |
| S-493.7 | Rename a session via `⋮` → `Rename` using keyboard: test empty/whitespace submit, `Escape` cancel, and valid `Enter` save (Cyrillic + Latin). Then send a follow-up turn in the renamed session. | Empty/whitespace submit is rejected inline; `Escape` reverts cleanly; valid custom title persists via `/organization` across reloads and is never overwritten by automatic title generation. Auto-generated titles apply only to unnamed sessions. |
| S-493.8 | Type Cyrillic and Latin queries into the `Sessions Hub` search input, test a query matching zero sessions, then clear search via the clear button and `Escape`. | Search filters across pinned and date-grouped sections without losing filter pills (`All`/`Mine`/`Automations`/`Needs action`). Zero matches show a clean empty state with a **Clear search** action (never a blank sidebar). Clearing restores the full grouped list. |
| S-493.9 | While viewing Session X at `/p/agent?session=<X>`, archive Session X, open `Archived chats` and restore it, then open **Delete** and click **Cancel**, and finally confirm deletion in `UIConfirmModal`. | Cancelling `UIConfirmModal` leaves Session X untouched. Archiving or deleting the currently open session cleanly transitions the workspace to the New Chat state and clears `?session=` from the URL without a 404 screen or stale transcript/inspector bleed. Restoring returns it to its date group. |
| S-493.10 | Pin and unpin a session, then open an unread completed session and reload. | Pinned sessions remain in `Pinned` across reloads regardless of date group. Opening an unread session calls `POST /sessions/:id/read`, removes the bold title and `6px` dot immediately, and does not trigger any global `StudioAttention` notification. |

## References

- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-364](./S-364-studio-agent-chats.md), [S-413](./S-413-external-mcp-connect-and-cli-backends.md)

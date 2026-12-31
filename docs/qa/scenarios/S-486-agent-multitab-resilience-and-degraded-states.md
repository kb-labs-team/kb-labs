---
id: S-486
title: Agents — Multi-tab consistency, network resilience and degraded states
persona: developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer keeping multiple Studio tabs open during long coding tasks I can rely on consistent cross-tab state, graceful degradation under transient network/server errors, safe reconnect reconciliation, and zero lost drafts across session expiry or host restarts.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] A deterministic provider supporting controllable pauses, streaming chunks, and pending `ToolApproval` prompts.
- [ ] Two open browser tabs pointing to `/p/agent` in the same project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-486.1 | In Tab 1 rename, pin, archive, and delete a session; then start a live run in Tab 1 while Tab 2 is viewing the same session. | Tab 2 reconciles session list metadata and live streaming output without duplicate turns. When Tab 1 deletes the session Tab 2 is viewing, Tab 2 transitions cleanly to the New Chat state instead of throwing errors or posting to a dead session ID. |
| S-486.2 | While sessions are already loaded, inject transient `500`/`503` responses on `/sessions` polling or `/backends` refresh, then restore `200`. | Already-loaded session list, active transcript, and unsent draft remain visible behind a quiet non-blocking retry banner (never blanks the sidebar to an empty state). Banner clears automatically once responses recover. |
| S-486.3 | Sever the WebSocket mid-turn while the server emits more chunks and a pending `ToolApproval`, inspect the backoff state and manual **Reconnect** action, then restore connectivity. | UI displays a calm reconnecting indicator with exponential backoff and a working manual **Reconnect** button. On reconnect, transcript reconciles with zero duplicated chunks/turns, the pending `AgentGateCard` shows the accurate remaining `expiresAt` countdown, and approving executes once. |
| S-486.4 | Open `Right Inspector` on an active run mid-tool-call, restart the host (`S-365.5`, `S-488.11`), and reconnect. | The interrupted turn is marked `interrupted` (attention semantics, never idle grey), offers `Retry` without silently re-executing side effects, and `Right Inspector` shows the exact persisted disk/`net-diff` state. |
| S-486.5 | In `secured` mode, type a long draft with an attachment chip, expire the auth cookie/session (`401`), attempt to send or refresh, and sign back in. | UI prompts re-authentication cleanly without crashing, preserves the unsent text draft across re-auth (never silently discards user work), and allows sending once re-authenticated. |
| S-486.6 | Rapidly double-click **Send** (or press `Enter` twice) and trigger **Stop** right as the final assistant chunk arrives. | Client and server idempotency prevent duplicate user turns or parallel runs on the same session. A late `Stop` on an already finished run reports the settled outcome cleanly without corrupting final turn status. |

## References

- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-365](./S-365-agent-controls-recovery.md), [S-488](./S-488-agent-platform-outcomes.md)

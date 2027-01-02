---
id: S-510
title: Agent Desk Pin Element, Surface Lifecycle, and Active Chat Status Bar
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## Goal

Users working with mounted Agent Desk and plugin surfaces inside `@kb-labs/agents` can pin a UI element directly into the composer as a structured, sanitized context chip without auto-sending, monitor and recover surface lifecycle states honestly inside inline and inspector slots, and reopen closed surfaces or inspect active workspace/runner context from a calm hairline status bar beneath the composer.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] Studio shell mounted with `StudioSurfaceHostProvider` rendering `UISurfaceSlot`.
- [ ] An active chat session whose tool output includes a validated `kb.studio-surface/1` descriptor.

## Steps

| # | Action | Expected |
|---|---|---|
| S-510.1 | From an inline or inspector-mounted surface, invoke `bridge.pinContext({ id, label, kind: 'element', selector, sourceUrl, excerpt, bounds })` (including duplicate pins, >10 pins, and unsafe `sourceUrl` / secret values), then submit a turn containing the pinned element ref. | Composer adds a removable `@`-style element chip with `monitor` icon and selector/page/bounds tooltip without auto-sending; duplicate pins are deduplicated; pins beyond `10` are rejected with a localized warning; switching sessions or projects clears/isolates pinned refs. On the backend, `resolveContextRefsForRun` accepts `kind: 'element'`, rejects `javascript:` / `data:` / `file:` / malformed `sourceUrl` and empty `value` with `KB_RUNTIME_INPUT_INVALID` (`{ field: 'contextRefs' }`), strips URL credentials/query/fragment, applies `redactSecrets()` before BOTH prompt injection and `turns.json` persistence, wraps the excerpt in untrusted-data framing, and renders the persisted element chip on the user turn. |
| S-510.2 | Emit `onLifecycleChange('reconnecting' \| 'ended' \| 'error' \| 'active')`, `onAttentionChange(...)`, and `requestClose()` from a mounted surface; click **Reload**, click **Open full view** (when `fallback.destination` is safe vs unsafe), close the surface tab, and switch sessions/projects. | Inspector renders a compact 36px surface lifecycle toolbar with honest status badge (`Active` / `Reconnecting…` / `Ended` / `Error`) and attention indicator. **Reload** remounts the `UISurfaceSlot` cleanly with an incremented key nonce. **Open full view** renders ONLY when `isSafeStudioRelativePath(fallback.destination)` returns `true`. `requestClose()` and the **Close** button close the tab and reset attention (`idle`) and lifecycle (`active`). Switching `projectId::sessionId` resets all attention, lifecycle, and reload nonce state. |
| S-510.3 | View an active chat session with at least one session surface (including after closing its inspector tab or collapsing the inspector), then inspect the hairline `ChatStatusBar` below the composer. | `ChatStatusBar` renders workspace branch/worktree (clicking opens Changes), locked runner/model label, live surface launcher pill(s) with honest lifecycle/attention dots (1-click reopen even after closing the tab/inspector), MCP/instructions settings jump, and accessible `role="status"` run/correction feedback. |
| S-510.4 | Open an active chat in Studio across `1440×900`, `1280×800`, `1024×768`, and `390×844` in both Light and Dark themes. | Zero horizontal overflow, readable contrast across the status bar, surface toolbar, and element chips, clean narrow-viewport truncation (hiding non-essential context summary at `<= 640px`), and zero runtime console errors. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-495](./S-495-studio-tool-ui-output-and-surface-slots.md)
- [S-509](./S-509-composer-attachments-mentions-edit-plan-search.md)

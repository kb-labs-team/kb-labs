---
id: S-455
title: Unified Edit, Dry-Run, and Live Run canvas with C1-C4 visual/motion grammar, status adapter, and accessibility
persona: team-member
area: studio
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer iterating on and monitoring workflows, I want one `reactflow` canvas across `Edit`, `Dry-run`, and `Live Run` using KB Labs' calm graphite grammar — preserving viewport and selection across mode switches, clearly distinguishing historical run statuses from modified drafts, differentiating `wait-event` from generic `waiting_child` waits, honoring `prefers-reduced-motion`, and supporting full keyboard-only operation.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Full `Edit | Dry-run | Live Run` on local daemon; dev/test flag may simulate incoming events for `builtin:wait-event`. |
| `secured` | supported | Inline `Approval` resolution enforces `browser-operator` (`403` for `kbl_pat_*` / `kbl_app_*`); Light/Dark and EN/RU parity preserved via CSS tokens only. |

## Prerequisites

- **`local` & `secured`:** Workflow containing `step.if` (including one branch depending on an unavailable output), `builtin:gate`, `builtin:approval` (`showInSummary` artifacts), `builtin:wait-event` (mapped via `waiting_child` + `metadata.waitReason: 'wait-event'`), a child workflow step (`waiting_child` without `wait-event`), and a step emitting structured `outputs`. Standard and `prefers-reduced-motion: reduce` browser contexts available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-455.1 | In **`Edit`** mode, inspect header provenance, dot-grid idle styling, phase/trust frames, and hover-isolation on a middle step node. | Header answers all four provenance questions with max **1** solid inverse primary CTA. Zero edge pulses and zero `BorderBeam` animations run in `Edit`. Cards show `2.5–3px` `nodeAccentBar`, mono kind label, 1-line title, 1-line sublabel. Layers separate cleanly (control flow always visible; data deps on selection; artifacts toggleable; trust frames compact). Hovering a node keeps connected neighbors/edges at `opacity: 1` (`--link`) and dims unrelated nodes to `opacity: 0.25–0.28` within `140ms`. |
| S-455.2 | Switch `UISegmented` to **`Dry-run`** (mid-execution when a run is active) and run a dry-run including a branch depending on an unavailable output; switch back to **`Live Run`** and verify viewport and selection. | **Mode switching preserves viewport pan/zoom and logical step selection.** `Dry-run` produces **zero** real runs, external writes, durable waits, approvals, or admission events. Predicted active path runs a single restrained pulse; skipped steps dim dashed (`opacity: 0.45`) with `skipReason`; mutating steps show `SIMULATED`; branches depending on unavailable output render **`Unknown`** (never a misleading predicted green path). |
| S-455.3 | Switch to **`Live Run`** on an executing workflow passing through `running`, `waiting_approval`, `waiting_child` (`waitReason: 'wait-event'`), and a generic child-workflow `waiting_child`. | Shared status adapter renders **`running` with `--link`** `BorderBeam` (`4s`, fixing legacy `--warning` mismatch), **`waiting_approval` with `--info`** `BorderBeam` (`6s`), and **`waiting_event` with `--warning`** `BorderBeam` (`6s`) — **distinctly differentiated** from generic child-workflow waits. Max 1–2 `BorderBeam` rings run simultaneously; restrained `<animateMotion>` edge pulse runs only on active edges (`--link` forward, `--warning` `restartFrom`). Inline `Approval` shows review artifacts + `Approve` / `Reject`; inline `Wait Event` shows expected event, `correlationKey`, countdown to `timeoutMs`, and `Cancel wait`. |
| S-455.4 | While the workflow is **still running**, edit the definition draft in `Edit` mode, then switch back to inspect the active run. | Historical/running step statuses remain **strictly bound to the original immutable execution revision** with a clear provenance label and **`Compare with run`** affordance — never silently overlaid onto modified draft steps. |
| S-455.5 | Disconnect the SSE/live stream mid-run and reconnect; click a completed step to use **`Copy as chip`**; enable **`prefers-reduced-motion: reduce`**; verify **keyboard-only operation** across the canvas and structured outline. | On disconnect, shows `Reconnecting…` preserving last known statuses; reconnect catches up via `eventSequence` without duplicating pulses or resetting selection. `Copy as chip` copies exact `${{ steps.<id>.outputs.<key> }}`. Under `prefers-reduced-motion: reduce`, **zero** `<animateMotion>` pulses and **zero** `BorderBeam` rotations run — static `1.5px` semantic borders and localized status text remain legible in Light and Dark themes. Full workflow navigation, inspection, and mode switching work via keyboard only (`↑ ↓ ← →`, `Enter`, `Space`, `Esc`, `⌘K`) and the accessible structured outline. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`§4.1–§4.2`, `§4.5–§4.6`), [ADR-0057](../../adr/0057-studio-navigation-panels.md), [ADR-0062](../../adr/0062-studio-and-plugin-internationalization.md)
- [S-438](./S-438-durable-delivery-recovery-dead-letter-and-replay.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)

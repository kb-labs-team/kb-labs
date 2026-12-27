---
id: S-454
title: Three-layer lossless Graph <-> YAML editing, undo/redo, CAS conflicts, and durable staged atomic activation
persona: project-admin
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer using both Studio and VS Code, I want every visual edit to patch only the touched range of my YAML source without losing comments, anchors, multiline blocks, shorthand, or unknown fields — and when saving across YAML, schedules, subscriptions, and `AutomationGrant`, I want a server-owned durable staged protocol so permissions can never widen before the matching workflow revision and subscription activate atomically.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Uses `SourceDocument` CST/AST patches with hash/mtime CAS against `.kb/workflows/*.yaml` and `.kb/crons/*.yml`; staged activation binds local subscription, grant, and revision atomically. |
| `secured` | supported | Enforces `browser-operator` approval for widened `AutomationGrant` (`403` for `kbl_pat_*` / `kbl_app_*`), CAS `expectedRevision` / `expectedHead` (`409` on conflict), and durable recoverable change plans surviving browser close and coordinator restart. |

## Prerequisites

- **`local` & `secured`:** Existing workflow YAML containing `#` comments, YAML anchors/aliases, multiline block scalars (`|` / `>`), `run:` shorthand, workflow-level `outputs` / `target` / `phases`, custom `hooks`, and an unknown future field, plus a linked schedule and event `Subscription`.
- **`secured`:** Fault-injection hooks (test harness) capable of aborting after each save stage, injecting a concurrent `Subscription` revision change, and restarting the coordinator mid-plan.

## Steps

| # | Action | Expected |
|---|---|---|
| S-454.1 | Open the workflow with `Split YAML` visible and perform a **no-op save**; then edit **one scalar** (e.g., a step timeout) and inspect the diff; also verify unsupported YAML constructs (unsafe merge keys/aliases) and cursor synchronization. | No-op save produces a **byte-identical document**. Editing one scalar changes **only that source range** — all `#` comments, anchors, multiline blocks, `run:` shorthand, `outputs`/`target`/`phases`, `hooks`, and unknown fields remain untouched byte-for-byte. Zero `(x, y)` coordinates appear. Unsafe YAML constructs that cannot be preserved cleanly explicitly block visual edits instead of corrupting source. Clicking a node highlights its YAML block and moving the YAML cursor selects the corresponding node. |
| S-454.2 | Make 3 visual edits across canvas, inspector, and `Split YAML`; press `⌘Z` / `Ctrl+Z` twice and `⌘⇧Z` / `Ctrl+Shift+Z` once. | `GraphProjection`, inspector fields, and `SourceDocument` revert and replay in lockstep without orphan selections or cursor corruption. |
| S-454.3 | Introduce invalid YAML syntax (and separately an orphan `${{ steps.missing.outputs.x }}` reference), attempt visual editing, and save as a local draft. | On invalid YAML syntax, the **last valid `GraphProjection` remains visible but is visibly marked stale and read-only** so graph actions cannot destroy the unfinished source edit; error bar links to the exact line. Invalid local drafts persist cleanly (`Draft · N issues`) without trapping the user; browser storage quota exhaustion offers immediate `Download .yaml`. |
| S-454.4 | Modify `.kb/workflows/<id>.yaml` externally (VS Code / `git pull`) while holding unsaved edits, then click **`Save`**. | Optimistic CAS detects the mismatch (`409` / hash drift) and opens conflict resolution with **`Reload`**, **`Overwrite`**, and **`3-way diff`** (`Base | Mine | External`). Zero silent overwrites. |
| S-454.5 | Add `builtin:shell` (or a plugin requiring new capabilities) and update a linked `Schedule` + `Subscription`; click **`Save`** and review **`Unified Save Summary`**. | Modal groups exact changes per entity (`.kb/workflows/<id>.yaml`, `.kb/crons/<id>.yml`, `Subscription`, `Permissions required` delta). When permissions widen, saving requires explicit `browser-operator` confirmation (`403` for `kbl_pat_*` / `kbl_app_*` in `secured` mode). Saving runs the **durable staged protocol**: validate & derive → preflight auth & all revisions → persist recoverable change plan → stage YAML/Git/cron → verify trusted executable revision → **atomically activate subscription + grant + active revision** → reconcile & report. |
| S-454.6 | **Fault injection:** abort after **every stage** of the staged save (including a **concurrent grant/subscription update** returning `409`, **browser closure**, and **coordinator restart** mid-plan). | **Never widens `AutomationGrant` before the subscription CAS update succeeds.** On any partial failure, the previously approved revision/subscription/grant combination continues running (or affected admissions pause). Plan recovery survives browser closure and coordinator restart; **`Retry failed changes`** is idempotent and rechecks auth and revisions; `409` conflict requires explicit reconciliation before retry; CAS rollback never overwrites a subsequent external edit. UI never reports green success while any stage is failed or pending. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`P0.3`, `P0.4`, `§2 #3`), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-437](./S-437-trigger-and-connection-lifecycle-and-yaml-import.md), [S-438](./S-438-durable-delivery-recovery-dead-letter-and-replay.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)

---
id: S-451
title: Multi-trigger entry row (N:1), explicit manual: false contract, DST-safe cron picker, and honest ADR-0069 split storage
persona: project-admin
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a workflow author or project admin, I want to attach multiple invocation sources (`Manual`, `Schedule`, and `Event / Webhook`) in a clean `N:1` row above the graph, explicitly disable manual execution (`on: { manual: false }`) for event- or cron-only automations, preview DST-safe schedule runs, and keep reusable `WorkflowSpec` YAML cleanly decoupled from schedules and subscriptions.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Stores `on: { manual: true | false }` in `.kb/workflows/*.yaml`, schedules in `.kb/crons/*.yml`, and local `Subscription` records; enforces `manual: false` server-side. |
| `secured` | supported | Event `Subscription` mutations require verified `browser-operator` (`403` for `kbl_pat_*` / `kbl_app_*`); cloud schedules persist as Control-Plane schedules; direct manual launch of `manual: false` workflows is rejected server-side (`403`/`400`). |

## Prerequisites

- **`local` & `secured`:** Project with at least one configured `Connection` (GitHub), registered event catalog (GitHub, ArgoCD, Sentry, Ops, Marketplace, Workflow), and an open workflow in Visual Workflow Studio.
- **`secured`:** Workflow configured on a trusted branch (e.g., `master`) and a test PR/untrusted branch for trusted-ref conflict verification.

## Steps

| # | Action | Expected |
|---|---|---|
| S-451.1 | Open a workflow with `on: { manual: true }`, add a **Schedule** trigger via the Human Cron Picker (`Weekdays`, `09:00`, toggle `Local` ↔ `UTC`), then test an explicit **DST spring-forward gap** (non-existent local hour) and **DST fall-back duplicate local time** in an IANA timezone (e.g., `America/New_York`). | Entry row renders `Manual` + `Schedule` converging cleanly into the entry point with storage chip `linked: .kb/crons/<slug>.yml` (or `CP schedule`). Picker shows next 3 scheduled run timestamps (`tabular-nums` in selected timezone + muted UTC counterpart) and editable mono cron badge. Invalid cron clears preview to `—` and blocks enablement. DST gaps and duplicate local times are explicitly annotated with the exact resolved UTC instant (no silent skip or ambiguous double-fire). |
| S-451.2 | Click **`+ Add trigger`** → **Event / Webhook**, search `github.workflow_run` in the grouped catalog autocomplete, bind a project `Connection`, and configure `inputMap` transforming `event.data.repository.full_name` → `inputs.repo`. | Third trigger card attaches with storage chip `subscription: <slug>` (disabled until saved/activated). `inputMap` clearly maps event data into declared `inputs.*`, keeping `trigger.data.*` distinct from `inputs.*` (`S-452`). Unbound or revoked connections show an inline warning with `Rebind connection` without crashing the editor. |
| S-451.3 | Switch to `Split YAML` and inspect `.kb/workflows/<id>.yaml` while `Manual`, `Schedule`, and `Event` cards all appear on the canvas; also verify structural validation against `on: {}`. | `.kb/workflows/<id>.yaml` keeps `WorkflowTriggerSchema.strict()` cleanly with zero injected `schedule:` or `event:` keys. Submitting **`on: {}`** is **rejected** as a schema validation error; existing omitted-`on` defaults continue to work where supported. With `> 5` triggers, the row collapses excess cards into a `+N more` popover (`0px` horizontal page overflow). |
| S-451.4 | Set **`on: { manual: false }`** (webhook/cron-only workflow), save the YAML (without requiring any live Control-Plane subscription lookup), and attempt a **direct manual workflow run** via UI and API. | `WorkflowSpec` YAML validates cleanly as portable Git/Marketplace content with `on: { manual: false }`. UI hides/disables manual run action with explanation; **server-side direct manual execution is rejected** regardless of client bypass. Child-workflow, schedule, and event invocation paths remain independently authorized. |
| S-451.5 | Remove the **last remaining active trigger** (leaving `manual: false` and zero active schedules/subscriptions), and separately import a paused `TriggerTemplate` and test a **trusted-ref conflict** (untrusted PR branch attempting to supply executable workflow definition). | A workflow definition with no invocation source still saves structurally as **inactive** and clearly displays **`No active triggers`** with a next action (`+ Add trigger`). Imported paused triggers remain visibly paused (`Disabled · Bind & Enable`, never auto-running). Trusted-ref conflict rejects loading executable workflow YAML from an untrusted ref (`S-431`, `S-437`), surfacing the active trusted ref (`Source: master @ <sha>`). |
| S-451.6 | Switch canvas mode to **`Dry-run`** and toggle the **`Dry-run trigger`** source selector between `Manual`, `Schedule`, and `Event`. | Selector swaps `trigger.type`, `inputs.*`, and `trigger.data.*` context cleanly, updating `match` and `step.if` evaluation immediately with `0` real runs created. |
| S-451.7 | Click **`+ Add trigger`**, select an installed plugin's domain event, configure filters and `inputMap`, save, reload the page, and open **`Split YAML`**. | Picker options are strictly scoped to the current project. The subscription persists in Control-Plane DB, while workflow YAML stays clean with zero injected subscription, `Connection`, or `AutomationGrant` definitions. |
| S-451.8 | Uninstall the producer plugin while its trigger card is open in the editor; then try **Save**, **Enable**, and **Dry-run**. | The editor preserves existing mappings and clearly shows source unavailability (`Source unavailable`). Unsafe activation is blocked, while manual and other healthy triggers remain unaffected and usable. |

## References

- [ADR-0072](../../adr/0072-visual-workflow-studio.md) (`P0.1`, `§2 #1–#2`), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](../../adr/0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- [S-431](./S-431-async-webhook-ingress-and-ci-recovery.md), [S-437](./S-437-trigger-and-connection-lifecycle-and-yaml-import.md), [S-439](./S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)

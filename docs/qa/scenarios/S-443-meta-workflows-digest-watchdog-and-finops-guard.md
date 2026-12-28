---
id: S-443
title: Meta-workflows for morning digests, silent-failure watchdogs, and FinOps circuit breakers
persona: team-member
area: workflow
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli]
---

## User value

As a developer relying on background automations overnight, I want workflow lifecycle and budget events (`workflow.run.completed`, `workflow.run.failed`, `workflow.approval.requested`, `metering.budget.threshold_reached`) to be ordinary `PlatformEvent`s that my own digest, watchdog, and FinOps guard workflows subscribe to — preventing silent failures, self-loops (`A → A` and `A → B → A`), missed scheduled runs, and repeated budget overrun windows without hardcoded integrations in platform core.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Verifies lifecycle/budget meta-event emission, `A → A` and `A → B → A` loop suppression, FinOps `admission.pause`, and missed-schedule watchdog locally. |
| `secured` | supported | Enforces project scoping, `AutomationGrant` bounds (no full `Subscription` mutation by FinOps automation), and mobile PWA viewing with `0` nodes online. |

## Prerequisites

- **`local` & `secured`:** Registered project with:
  - A Digest/Watchdog workflow subscribed to `workflow.run.completed`, `workflow.run.failed`, and `workflow.approval.requested`.
  - A pair of subscriptions (A and B) forming an indirect `A → B → A` trigger cycle for loop testing.
  - A FinOps guard workflow subscribed to `metering.budget.threshold_reached` (configured threshold: `$1.00` over a `1h` window) with narrowly delegated `admission.pause` permission (NOT full `Subscription` write permission).
  - One enabled scheduled workflow whose expected tick will be simulated as missed via controlled clock.

## Steps

| # | Action | Expected |
|---|---|---|
| S-443.1 | Run workflows that complete, fail, and pause on `builtin:approval` while the Digest/Watchdog subscription is active. | Platform emits standard `workflow.run.completed`, `workflow.run.failed`, and `workflow.approval.requested` events; the Digest/Watchdog workflow receives all three with `showInSummary` artifacts and `metering-journal` cost without hardcoded Slack/Telegram code in core. |
| S-443.2 | Force the Watchdog workflow to fail while subscribed to `workflow.run.failed` (`A → A`), and separately trigger Subscription A emitting an event matched by B which triggers A (`A → B → A`). | Both direct (`subscriptionId`/`causationId`) and indirect (`causationDepth`) loops are suppressed deterministically with explicit suppression reasons recorded in Delivery history. |
| S-443.3 | Record metered spend crossing `$1.00` in the `1h` window using a controlled metering fixture, then send a new matching event to the target subscription; finally resume as `browser-operator` (or local operator). | `metering.budget.threshold_reached` emits **exactly once** per window. The FinOps guard calls `admission.pause` (setting `admissionPausedBy: "finops"` without modifying filters, workflow ref, or grant): subsequent event is suppressed, and operator resume restores normal admission. |
| S-443.4 | Advance a controlled clock past the expected tick + grace window of an enabled scheduled workflow without any run recorded. | Watchdog emits an actionable missed-schedule alert visible in Activity Center. |
| S-443.5 | Open Studio Activity Center on Desktop (`1440×900`) and Mobile PWA (`390×844`) with `0` `kb-node` workers online. | Activity renders overnight outcomes, `showInSummary` evidence links, pending approvals, `Paused by budget guard` badge, and metered cost purely from Control Plane with zero node-offline errors. |
| S-443.6 | Execute an indirect plugin-originated cycle (`A → B → A`) crossing a child workflow, a pause (`builtin:approval` or `builtin:wait-event`), and a workflow daemon restart. | Trusted host-maintained `correlationId` and `causation` lineage survive every boundary and restart; cycle suppression triggers deterministically with explicit suppression reasons recorded. |
| S-443.7 | Open Activity for a `release → deploy → ops incident → rollback` chain as both a full operator and a restricted role. | Authorized entries form one correlated history chain. Restricted roles see zero leaked fields, counts, or rollup totals from unauthorized records. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0056](../../adr/0056-activity-and-interactions.md), [ADR-0064](../../adr/0064-distributed-execution-plane-and-project-nodes.md)
- [S-422](./S-422-mobile-workflow-cron-and-offline-control-plane.md)

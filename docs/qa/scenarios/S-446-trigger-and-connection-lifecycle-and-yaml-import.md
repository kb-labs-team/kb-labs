---
id: S-446
title: Connection and Subscription lifecycle management and operator-confirmed YAML import
persona: project-admin
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli]
---

## User value

As a project administrator managing async automations, I want disabling, deleting, or re-enabling a `Connection` or `Subscription` to behave predictably without unleashing a backlog storm of stale events, and I want `.kb/triggers/*.yaml` imports to require explicit operator confirmation with CAS revision checks so Git changes never silently re-enable paused triggers or widen `AutomationGrant` ceilings.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises pause/resume backlog suppression, delete cleanup, CAS YAML import preview, and non-operator denial with a local operator. |
| `secured` | supported | Enforces verified `browser-operator` authorization for all mutations and `403 KB_AUTH_FORBIDDEN` for `kbl_pat_*`, `kbl_app_*`, and untrusted PR branches. |

## Prerequisites

- **`local`:** Registered project with an enabled `Connection`, `Subscription`, `AutomationGrant`, and sample `.kb/triggers/*.yaml` file on trusted `master`.
- **`secured`:** Same plus verified `browser-operator` session, `kbl_pat_*` developer token, `kbl_app_*` Platform App token, and an untrusted PR branch containing a modified trigger YAML.

## Steps

| # | Action | Expected |
|---|---|---|
| S-446.1 | Pause/disable an enabled `Subscription`, deliver 3 matching events while paused, then re-enable it with the default resume mode, and deliver 1 new matching event. | While paused, the 3 events record as `suppressed` (`reason: "paused"`). Re-enabling does **not** trigger runs for the 3 missed events; only the 1 new event after re-enable admits a run. |
| S-446.2 | Delete a `Connection` or `Subscription` while deliveries exist in `pending`/`retry` and one run is already `admitted`/waiting. | New ingress for the deleted `Connection` immediately fails closed (`401`/`404`). Pending/retry deliveries for the deleted `Subscription` transition to `expired` (`reason: "subscription_deleted"`). The already-`admitted` run settles cleanly without orphan crashes. |
| S-446.3 | Run YAML import preview for `.kb/triggers/*.yaml` from trusted `master` where one subscription is currently paused in DB and another requests wider permissions; attempt applying with a stale CAS revision, then apply with current revision as operator. | Import produces a diff preview and does not silently overwrite DB state. Stale CAS revision fails with `409`. Paused subscriptions stay paused and `AutomationGrant` ceilings do not widen unless explicitly confirmed by the operator. |
| S-446.4 | Attempt `Connection`/`Subscription` mutation or `.kb/triggers/*.yaml` import using `kbl_pat_*`, `kbl_app_*`, or specifying an untrusted PR branch as import source. | All unauthorized or untrusted-branch attempts fail closed with HTTP `403 KB_AUTH_FORBIDDEN` (or `400`/`403` for untrusted source ref) and leave DB state unchanged. |
| S-446.5 | Delete an existing `Connection` (that had rotated secrets and optional bindings), then: (a) recreate a `Connection` with the same `connectionId` in the same tenant with a new secret and without optional fields; (b) attempt to create a duplicate active `Connection` with the same `connectionId`; and (c) delete a `Connection` in tenant A and attempt to create the same `connectionId` in tenant B. | `(a)` succeeds with HTTP `201`, replaces the soft-deleted record cleanly so old `currentSecret`/`previousSecret` and omitted optional fields (`sourceBindings`, `rateLimit`, `idempotencySource`, `replayWindowSec`, `requireBodyHashCheck`, `maxBodyBytes`) do not leak from the deleted record; `(b)` and `(c)` fail closed with HTTP `409 KB_RUNTIME_WORKFLOW_CONFLICT` (never HTTP `500` or raw database constraint errors) and leave existing tenant data untouched. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [S-422](./S-422-mobile-workflow-cron-and-offline-control-plane.md)

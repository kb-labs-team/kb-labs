---
id: S-447
title: Durable Inbox recovery, concurrent dispatch races, dead-lettering, and audited replay
persona: platform-operator
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [api, studio, cli]
---

## User value

As a platform operator relying on durable `202 Accepted` event delivery without Kafka, I want concurrent dispatchers, mid-admission crashes, and lost `IEventBus` wake-up hints to converge cleanly onto a single logical workflow run, with explicit `retry`, `dead_letter`, `expired`, and audited `replay` semantics.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises atomic claim/CAS, crash recovery, sweep fallback, backoff/`dead_letter`/`expired`, and replay locally using controlled clock and fault injection. |
| `secured` | supported | Enforces `browser-operator`-only `replay` with `security_audit_events` entry and `403` for `kbl_pat_*` and viewer roles. |

## Prerequisites

- **`local` & `secured`:** Control-Plane DB Durable Inbox configured with bounded `maxAttempts`, exponential `backoff`, `ttlMs`, `retentionDays`, and periodic sweep interval.
- **`secured`:** Verified `browser-operator` session plus `kbl_pat_*` and read-only viewer tokens.

## Steps

| # | Action | Expected |
|---|---|---|
| S-447.1 | Race two concurrent dispatcher workers on the same `pending` Delivery and inject a crash between `createRun()` and the `Delivery` status update, then run recovery. | Atomic admission claims `(projectId, subscriptionId, idempotencyKey)` once, producing **exactly 1** logical `runId`; recovery converges the Delivery to `admitted` with zero duplicate runs. |
| S-447.2 | Persist a valid `pending` Delivery while dropping the `IEventBus` `'events.ingested'` wake-up hint. | The periodic Control-Plane sweep claims and admits the Delivery within the configured sweep interval with zero lost events. |
| S-447.3 | Under a controlled clock, inject persistent downstream admission failure until `maxAttempts` is reached; separately advance a separate `pending` Delivery past `ttlMs`. | The failing Delivery transitions through `retry` (respecting backoff timestamps) to `dead_letter` with a typed failure code and retention timestamp. The overdue Delivery transitions to `expired`. |
| S-447.4 | Fix the failure cause and trigger `replay` on the `dead_letter` Delivery as `browser-operator` (where a sibling subscription on the same event is already `admitted`); separately attempt `replay` as `kbl_pat_*` and as a viewer. | Operator replay writes an audit event, creates a traceable replay attempt, and admits **only** the target subscription without duplicating the already-`admitted` sibling. Unauthorized replay attempts fail closed with HTTP `403 KB_AUTH_FORBIDDEN`. |
| S-447.5 | Persist an incoming event matching two subscriptions and inject a crash (a) before the first `Delivery` row is written and (b) midway after creating the first subscription's `Delivery` row; then run the Control-Plane sweep. | In both cases, sweep recovery reconciles missing `(eventId, projectId, subscriptionId)` deliveries idempotently so both subscriptions receive **exactly 1** unique Delivery with zero lost or duplicated runs. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0056](../../adr/0056-activity-and-interactions.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)

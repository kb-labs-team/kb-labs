---
id: S-480
title: Platform idle efficiency, telemetry filtering, and supervisor resilience
persona: solo-developer
area: platform
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api, cli]
---

## Goal

A developer or operator running KB Labs locally or in self-hosted mode keeps idle background traffic, durable log volume, and memory/disk churn tightly bounded — while preserving ADR-0036 slow/error escalation, S-479 durable audit guarantees, workflow concurrency, and healthy project runtimes during transient host event-loop stalls.

## Prerequisites

- [ ] A platform instance with `DocumentLogPersistence`, `StateDaemon`, `WorkflowWorker`, `HistoricalMetricsCollector`, and `ProjectRuntimeManager` configured according to the standard adapter slots (`ADR-0034`, `ADR-0036`, `ADR-0039`).
- [ ] Existing `S-280` StateBroker durability and `S-479` unified audit contracts active.

## Steps

| # | Action | Expected |
|---|---|---|
| S-480.1 | Issue routine `probe` (`/health`, `/ready`, `/metrics`, `/stats`) and `polling` (`/state/*`) HTTP requests returning 2xx alongside slow (`>=1000ms`), non-2xx, 5xx, business `debug`, and explicit transactional `append()` audit records | Both `"HTTP request started"` and `"HTTP request completed"` records carry `fields["http.request_kind"]`. Routine `probe`/`polling` `debug`/`trace` records are dropped before buffering in `DocumentLogPersistence` (`policyDroppedRecords` increments, `insertMany` is not called), while remaining available to in-memory metrics/ring buffer. Slow (`>=1000ms`), non-2xx, 5xx, `business` `debug` (when `maxAgeDebug > 0`), and explicit `append(record, { tx })` audit records persist normally. |
| S-480.2 | Start a `WorkflowWorker` with concurrency > 1 against an idle queue, then enqueue a job while idle and enqueue multiple jobs concurrently | Idle queue polling runs from a single shared dispatcher with adaptive exponential backoff (`idlePollMinMs` → `idlePollMaxMs`) rather than `concurrency` independent 1s loops. Enqueuing work (`enqueueJob`/`scheduleRun`/`reschedule`) wakes the dispatcher immediately without waiting for `idlePollMaxMs`, and multiple ready jobs still execute concurrently up to `concurrency`. |
| S-480.3 | Run `HistoricalMetricsCollector.collect()` repeatedly across multiple collection ticks and query `queryHistory` for `1m`, `5m`, `10m`, `30m`, and `1h` ranges (including interval aggregation) plus `queryHeatmap` across two distinct `scopeKey` instances | `metrics:history:*` serves from a single bounded in-memory ring buffer with zero `cache.get`/`cache.set` calls during `collect()`, trims FIFO by `maxPoints`, and isolates distinct `scopeKey` instances. `queryHeatmap` continues to return populated cells with bounded cache writes (at most once per minute when updated). |
| S-480.4 | Probe a running project runtime via `ProjectRuntimeManager` when the Host experiences a probe-window event-loop stall (`observer_stalled`), when the stall exceeds the consecutive grace cap (`maxConsecutiveStalledProbes`), and when a runtime is genuinely unresponsive (`runtime_unresponsive`) | `ProjectRuntimeManager` classifies outcomes as `healthy`, `observer_stalled`, `dependency_degraded`, `runtime_unresponsive`, or `process_exited` using monotonic event-loop delay measured over the probe window. While `observer_stalled` is within `maxConsecutiveStalledProbes`, `healthFailures` does not increment, `observerStallDeferrals` increments, and the runtime is not stopped. Once the grace cap is exceeded, or when `runtime_unresponsive` persists for `healthFailureThreshold`, the runtime is stopped and restarted. |
| S-480.5 | Inspect `StateDaemon` `GET /stats`, `DocumentLogPersistence.policyDroppedRecords`, and `ProjectRuntimeManager.status()` diagnostics | `GET /stats` exposes journal compaction metrics (`compactions`, `lastCompactionDurationMs`, `appendedRecords`, `appendedBytes`, `snapshotRecordCount`, `snapshotBytes`) and bounded `keyPrefixes` counts. `DocumentLogPersistence` exposes `policyDroppedRecords`, and `ProjectRuntimeManager.status()` exposes `observerStallDeferrals`. |

## Related cases

- [S-226](./S-226-project-service-health-errors.md) — Host supervision and restart policy for project runtimes.
- [S-270](./S-270-platform-plugin-workflow-logs.md) — Platform, plugin, and workflow logs.
- [S-280](./S-280-statebroker-durability.md) — StateBroker durability and compaction budgets.
- [S-378](./S-378-studio-observability-console.md) — Studio observability console and historical metrics.
- [S-479](./S-479-unified-actor-logs-and-audit-trail.md) — Unified actor-attributed logs and durable audit trail.

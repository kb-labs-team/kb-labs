---
id: S-476
title: Local worker-pool observability, passive status lookup, and safe lifecycle control
persona: platform-admin
area: plugin-execution
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [api, studio]
---

## Goal

Platform administrators can inspect per-project local worker-pool state, limits, latency, and worker rows in Studio (`Administration → Execution & Nodes`) and over Gateway/REST without accidentally cold-starting idle project runtimes, and can safely warm up a pool or recycle an idle worker with RBAC and runtime-generation safety guarantees.

## Prerequisites

- [ ] A project is registered in the project registry (`projectId`).
- [ ] Optional `worker-pool` execution mode is enabled for the live runtime steps (`S-476.2`–`S-476.4`).
- [ ] In secured mode, callers hold `platform-settings:read` for `GET` and `platform-settings:write` for `POST` mutations, plus access to the target project.

## Steps

| # | Action | Expected |
|---|---|---|
| S-476.1 | Send `GET /api/v1/projects/:projectId/rest/execution/workers` for a registered project whose runtime is not running, and repeat with an unknown `:projectId`. | For the stopped registered project, Gateway returns `200` with `schema: "kb.execution.workers/1"`, `runtimeState: "stopped"` (or the active non-ready state such as `"starting"`/`"failed"`), `runtimeGeneration: null`, `mode: "unavailable"`, `workers: []`, `limits: null`, `stats: null`, and `lastStartFailure: null`, without calling runtime startup (`acquire`). For an unknown `:projectId`, Gateway returns `404` with `KB_PROJECT_UNKNOWN`. |
| S-476.2 | Send `GET /api/v1/projects/:projectId/rest/execution/workers` while the project runtime is `ready` in `worker-pool` mode. | Returns `200` with `schema: "kb.execution.workers/1"`, `runtimeState: "ready"`, a stable non-empty `runtimeGeneration`, `mode: "worker-pool"`, `healthy`, `summary` counts (`total`, `idle`, `busy`, `draining`, `starting`, `stopped`, `queued`, `treeUnverified`), read-only `limits` (`min`, `max`, `maxRequestsPerWorker`, `maxUptimeMsPerWorker`, `maxQueueSize`, `acquireTimeoutMs`, `healthCheckIntervalMs`), `stats`, `lastStartFailure`, and `workers` entries (`id`, `state`, `pid`, `healthy`, `createdAt`, `uptimeMs`, `requestCount`, optional `lastRequestStartedAt`/`currentExecutionId`/`lastHealthCheckAt`/`lastError`). |
| S-476.3 | Send `POST /api/v1/projects/:projectId/rest/execution/workers/warm` with no `runtimeGeneration` on a cold/stopped pool, and again with a mismatched `runtimeGeneration` (both JSON body and optional `x-kb-runtime-generation` header). | With no generation (or matching generation), the execution backend warms up via `start()` and returns `200` with the updated `kb.execution.workers/1` snapshot. With a mismatched `runtimeGeneration`, returns `409` (`WORKER_STATE_CONFLICT`) without mutating or starting the pool (Gateway rejects a stale `x-kb-runtime-generation` header passively when the runtime is not `ready`). |
| S-476.4 | Send `POST /api/v1/projects/:projectId/rest/execution/workers/:workerId/recycle` for an `idle` worker, a `busy` (or `draining`) worker, a missing `workerId`, a mismatched `runtimeGeneration`, and a stopped runtime. | An `idle` worker atomically transitions to `draining` (immediately unavailable to concurrent `execute()` calls), schedules replacement, and returns `200` with `{ workerId, state: "draining", runtimeGeneration }`. A `busy` or `draining` worker returns `409` (`WORKER_STATE_CONFLICT`) without terminating the worker. A missing `workerId` returns `404` (`KB_RUNTIME_RESOURCE_NOT_FOUND`). A mismatched `runtimeGeneration` returns `409` (`WORKER_STATE_CONFLICT`). A stopped runtime returns `409` (`WORKER_STATE_CONFLICT`) passively without cold-starting. |
| S-476.5 | Call `GET .../execution/workers`, `POST .../execution/workers/warm`, and `POST .../execution/workers/:workerId/recycle` without authentication, with only `platform-settings:read`, or without project access in secured mode. | Unauthenticated callers receive `401` (`KB_AUTH_REQUIRED`). Callers lacking `platform-settings:read` on `GET`, lacking `platform-settings:write` on `POST`, or lacking access to `:projectId` receive `403` (`KB_AUTH_FORBIDDEN`) in both Gateway and REST API without starting the runtime. |
| S-476.6 | Open Studio `Administration → Execution & Nodes` (`/admin/platform/nodes`). | Displays three tabs: `Local Workers`, `Remote Nodes`, and `Routing & Policy` (synced via `?tab=workers|nodes|policy`, preserving `?nodeId=...&panel=logs` deep-links to `Remote Nodes`). `Local Workers` shows project selector, metric strip, read-only limits with a link to `/admin/platform/configuration` (no editable `min`/`max` sizing inputs), `Warm up` and `Refresh` actions, and the worker table with `Recycle` disabled on non-idle workers and clean `409` conflict handling with automatic reload. Recycling an idle worker shows honest transitional status (`draining`/`starting` are never mislabeled `Degraded`), polls silently until the replacement worker reaches `idle`, and highlights the newly spawned replacement. |

## Pass criteria

- Zero unintended cold starts on passive `GET`, passive `recycle`, or stale-generation `warm`.
- `beginRecycle()` atomically reserves an `idle` worker as `draining` before scheduling shutdown so concurrent requests cannot claim it.
- Stale UI actions targeting a prior runtime generation deterministically fail with `409`.
- RBAC enforces `platform-settings:read`/`write` plus project scope on all three endpoints.
- Studio exposes no editable `min`/`max` sizing knobs in `Local Workers` and preserves existing `Remote Nodes` and `Routing & Policy` workflows.

## Dependencies

- [S-242](S-242-plugin-execution-worker-recovery.md) defines worker crash, timeout, and startup recovery behavior.
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md) governs case-first TDD.

---
id: S-461
title: Plugin domain event contracts, trusted publication, and project-scoped event catalog
persona: plugin-developer
area: plugins
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio]
---

## User value

As a plugin author or project administrator, I want plugins to declare versioned, schema-backed domain events via `ManifestV3.exports.events` and publish them through `ctx.api.events.publish()` over trusted host IPC so that every cataloged event is attributable to its real producer, validated before persistence, idempotent across retries, immediately revocable without restarting workers, and isolated from legacy best-effort `emit()` calls.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises real sealed plugin installation, child-process IPC publication, schema validation, deduplication, live revocation, and legacy plugin coexistence locally against SQLite WAL. |
| `secured` | supported | Adds `browser-operator` enforcement, `403 KB_AUTH_FORBIDDEN` for unauthorized producers, viewers, `kbl_pat_*`, and `kbl_app_*` callers, and strict server-side provenance assignment (`source: "plugin:<id>"`, `tenantId`, `projectId`). |

## Prerequisites

- **`local` & `secured`:** Workspace running on a real file-backed SQLite WAL database (not `:memory:`) with the host IPC bridge, Durable `EventInboxStore`, and a real installed consumer workflow subscribed to the producer's event type.
- **Fixture artifacts:** Build and install real sealed plugin artifacts executed in isolated child processes: `event-producer` (declaring two valid versioned `exports.events` entries), `event-producer-invalid` variants (duplicate type, invalid JSON Schema, reserved namespace, ownership conflict, invalid `sample`), and `event-legacy` (valid `ManifestV3` without `exports.events`).
- **`secured`:** Verified `browser-operator` session plus negative-actor credentials (viewer, `kbl_pat_*`, `kbl_app_*`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-461.1 | Install the sealed `event-producer` plugin declaring two valid `exports.events` entries (versioned JSON Schema, `titleKey`/`descriptionKey`, sanitized `sample`, and optional `sampleVariants`). Query the project event catalog via CLI, API, and Studio, then restart the host/gateway and query again. | Both events appear **exactly once** with the exact server-derived `producerIdentity`, `version`, schema `fingerprint`, and sanitized `sample` (zero secrets or raw PII). Results persist identically after restart. |
| S-461.2 | Attempt to install/activate `event-producer-invalid` variants containing: (a) duplicate event types, (b) invalid schema, (c) a reserved namespace (`marketplace.*`, `workflow.*`, `metering.*`, `system.*`, `sys.*`, `internal.*`), (d) an ownership conflict with another installed plugin, and (e) a malformed `sample`. | Each invalid installation or activation fails closed with typed diagnostics identifying the violation. Zero partial rows enter the event catalog, and the previously active valid version remains available and unchanged. |
| S-461.3 | Invoke the real installed `event-producer` inside its child process to call `ctx.api.events.publish()` with a valid payload. Wait for the subscribed consumer workflow to execute and produce its independently observable effect. | **1** durable event persists in `EventInboxStore`, **1** `Delivery` is created, **1** workflow run executes, and **1** observable consumer effect commits — all linked by the same `eventId`. |
| S-461.4 | Attempt to publish via `ctx.api.events.publish()`: (a) an undeclared event type, (b) another plugin's declared event type, (c) a platform reserved namespace type, and (d) a declared event type when the plugin lacks the active `events.publish` permission. | Every attempt fails closed with `KB_AUTH_FORBIDDEN`. **0** events, **0** `Delivery` rows, and **0** workflow runs are created. |
| S-461.5 | Publish payloads that are: (a) schema-invalid, (b) missing required fields, (c) wrong nested field types, (d) exceeding the maximum payload size limit, and (e) containing non-serializable values (plus a synthetic secret marker). Then send one valid payload. | Each bad call fails with a typed validation or size error. Nothing is persisted, raw secret markers do **not** appear in logs or diagnostics, and the subsequent valid publication succeeds normally. |
| S-461.6 | Supply spoofed `source`, `tenantId`, `projectId`, `actor`, `executionId`, `timestamp`, `causationDepth`, and `parentEventId` fields inside the plugin payload and call inputs. | Authority/provenance fields are rejected or ignored per contract. The persisted event stores provenance derived exclusively from the host's trusted execution context (`source: "plugin:<id>"`, verified `tenantId`/`projectId`, host timestamp, and trusted `EventLineage`). |
| S-461.7 | Publish the same logical operation (`requestKey`) concurrently from two real worker processes, repeat it once more after a restart, then reuse the same `requestKey` with a different payload. Finally publish with a fresh `requestKey`. | Concurrent and post-restart retries converge onto **exactly 1** logical event and **1** workflow run. Reusing the key with a conflicting payload returns a typed conflict error without overwriting the original event. The fresh key creates a new event normally. |
| S-461.8 | Keep the producer worker process alive, disable or revoke its `events.publish` permission, and call `ctx.api.events.publish()` again over the **same open IPC session**. Simultaneously publish from a second still-authorized producer. | The revoked producer's next call fails closed immediately **without restarting the worker**. The authorized producer continues publishing and delivering normally. |
| S-461.9 | Install `event-legacy` (a `ManifestV3` plugin without `exports.events`) alongside `event-producer`. Execute its normal commands (including legacy best-effort `emit()` if used) and attempt a durable `ctx.api.events.publish()` call from it. | Legacy commands and best-effort `emit()` continue working as before, zero phantom entries appear in the durable event catalog, and the undeclared durable `publish()` call fails closed. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-446](./S-446-trigger-and-connection-lifecycle-and-yaml-import.md), [S-447](./S-447-durable-delivery-recovery-dead-letter-and-replay.md), [S-464](./S-464-plugin-event-isolation-schema-evolution-and-source-lifecycle.md)

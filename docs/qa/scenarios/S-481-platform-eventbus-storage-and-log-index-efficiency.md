---
id: S-481
title: Platform EventBus coalescing, workflow artifact storage, and log index hygiene
persona: solo-developer
area: platform
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api, cli]
---

## Goal

A developer or operator running KB Labs keeps idle EventBus traffic, StateDaemon journal size, and SQLite log index write amplification tightly bounded — without altering `IEventBus`, `ICache`, `IStorage`, or `IDocumentDatabase` adapter boundaries (`ADR-0034`, `ADR-0036`, `ADR-0039`, `S-280`, `S-479`).

## Prerequisites

- [ ] A platform instance configured with `CacheEventBusAdapter`, `WorkflowEngine`, `DocumentLogPersistence`, `PlatformAuditStore`, and `SecurityAuditStore` using standard adapter slots.
- [ ] Existing `S-280` StateBroker durability, `S-479` unified audit, and `S-480` Wave 1 idle-efficiency contracts active.

## Steps

| # | Action | Expected |
|---|---|---|
| S-481.1 | Register multiple subscribers on the same topic in `CacheEventBusAdapter`, leave the topic idle across multiple poll ticks, publish an event with a slow handler on one subscriber, and publish more than `maxEventsPerTopic` events with zero subscribers (including same-millisecond events at the cap boundary) | A single per-topic coordinator issues one `zrangebyscore` per poll cycle across all subscribers on that topic, applies adaptive idle backoff (`pollIntervalMs` → `maxIdlePollIntervalMs`, independent from outage backoff), wakes immediately on in-process `publish()` without awaiting handlers inside `publish()`, isolates slow/failing subscribers from fast subscribers, and trims topic cardinality to `<= maxEventsPerTopic` (plus 24h TTL) without deleting newer same-millisecond boundary events. Idle/normal traffic continues obeying `S-280.14` `cleanupIntervalMs`; burst cardinality trimming bypasses interval deferral strictly when `retainedCountEstimate > maxEventsPerTopic && consecutiveErrors === 0`. Cardinality estimates are tracked per `(ICache, topicKey)` in-process (bounded LRU map) without extra cache reads on `publish()`, while separate processes converge on the next publish or subscriber poll after `cleanupIntervalMs`. |
| S-481.2 | Create, read, replay, and delete workflow snapshots and dead-letter a failed job in `WorkflowEngine` (including legacy `ICache` fallback, corrupted/expired storage payloads, and expiry sweep) | `RunSnapshotStorage` and `deadLetterJob` write exclusively to `IStorage` under `workflowProjectStoragePrefix(projectId)` (`snapshots/<runId>.json`, `dlq/<identityHash>.json`) with 7-day `expiresAt` envelopes and zero `ICache` writes. `getSnapshot` reads `IStorage` first and falls back to legacy `ICache` only on genuine absence (never on corruption, expiry, or storage error). `deleteSnapshot` deletes both copies. Startup/periodic sweeps remove expired files with per-path FIFO serialization. `S-027.4` terminal-first ordering and ancillary diagnostics (`cache.dead-letter.set`) remain intact. |
| S-481.3 | Initialize `logs` via `DocumentLogPersistence`, `PlatformAuditStore`, and `SecurityAuditStore` on a database containing the legacy 42-index `doc_logs` schema plus an unrelated custom user index, and test `EnsureCollectionOpts.obsoleteIndexes` on SQLite, MongoDB, and InMemory | All three `logs` owners declare the centralized 26-index `LOG_COLLECTION_INDEXES` and 16-index `LOG_COLLECTION_OBSOLETE_INDEXES` from `@kb-labs/core-platform`, and `LOG_CONTEXT_FIELDS` has no duplicates. `ensureCollection` remains additive by default, rejects overlap or `unique`/`sparse`/`ttl` entries in `obsoleteIndexes`, verifies exact index identity before dropping (`sqlite_master` in SQLite, `listIndexes()` in MongoDB, metadata in InMemory), drops only the 16 redundant ordinary indexes, and leaves unique, sparse, TTL, and unrelated custom indexes intact. |
| S-481.4 | Query `DocumentLogPersistence` with wildcard `event: "rbac.*"` alongside exact and unrelated events, and call `PlatformAuditStore.record()` with custom `LogRetentionPolicy` rules | `buildFilter()` matches `rbac.*` via prefix filter without adding a contradictory `$eq: "rbac.*"` clause (`S-479.7`), returning matching events cleanly. `PlatformAuditStore.record()` computes `expiresAt` using the shared `resolveLogRetention` / `computeLogExpiresAt` helper instead of hardcoding 90 days. |

## Related cases

- [S-027](./S-027-workflow-run-and-failures.md) — Terminal-first workflow failure ordering and ancillary diagnostics.
- [S-270](./S-270-platform-plugin-workflow-logs.md) — Platform, plugin, and workflow logs.
- [S-280](./S-280-statebroker-durability.md) — StateBroker durability and EventBus cleanup throttling.
- [S-378](./S-378-studio-observability-console.md) — Studio observability console and historical metrics.
- [S-479](./S-479-unified-actor-logs-and-audit-trail.md) — Unified actor-attributed logs and durable audit trail.
- [S-480](./S-480-platform-idle-efficiency-and-supervisor-resilience.md) — Wave 1 idle efficiency and supervisor resilience.

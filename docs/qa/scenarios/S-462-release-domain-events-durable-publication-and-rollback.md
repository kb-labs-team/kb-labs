---
id: S-462
title: Release domain events, durable producer obligations, crash recovery, and verified rollback
persona: platform-release-engineer
area: release
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio, agent]
doc_targets: [use/release-automation, plugins/release/README.md]
---

## User value

As a platform release engineer promoting or rolling back real packages with `@kb-labs/release`, I want every committed release mutation to leave a recoverable domain-event obligation (surviving `SIGKILL`, lost wake-up hints, and HTTP drops), every failed or unverified operation to emit zero false success events, and every rollback claim to be verified against the actual registry pointers so downstream deploy and rollback workflows never act on phantom state.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises real `@kb-labs/release` operations against a disposable Verdaccio registry behind a fault-injecting loopback proxy, SQLite WAL crash harness (`SIGKILL`), and independent registry pointer read-back. |
| `secured` | supported | Enforces authenticated CLI/REST/MCP provenance, `browser-operator` authorization for Studio release mutations, and fail-closed rejection for unauthorized actors (`403 KB_AUTH_FORBIDDEN`). |

## Prerequisites

- **`local` & `secured`:** Real `@kb-labs/release` plugin running with a recoverable operation journal, Durable `EventInboxStore` on file-backed SQLite WAL, a subscribed deploy workflow and rollback workflow, and an independent effect ledger.
- **Registry stand:** Disposable Verdaccio instance behind a loopback fault proxy capable of pre-mutation failures, post-commit TCP disconnects, partial multi-pointer failures, and false `200 OK` responses without actual pointer mutation.
- **Separation check:** Activity feed sink wired independently from the durable domain-event publication path so each can be faulted without disabling the other.

## Steps

| # | Action | Expected |
|---|---|---|
| S-462.1 | Promote a real candidate package through `@kb-labs/release`. Independently read back the target pointer (dist-tag/version and immutable integrity) directly from the registry. | The registry pointer matches the approved version and integrity. **Exactly 1** `release.promoted` event enters `EventInboxStore`, triggers the deploy workflow, and produces **1** committed deploy effect. |
| S-462.2 | Attempt promotes that fail due to: (a) stale revision (CAS conflict), (b) validation error, (c) missing approval, and (d) registry failure before mutation. | Registry pointer state remains unchanged. **0** `release.promoted` events, **0** workflow runs, and **0** deploy effects are produced. |
| S-462.3 | Execute the same logical release operation across CLI, REST/Studio, and MCP entry points (using distinct `operationId`s per operation, then replaying one existing `operationId`). | All entry points produce the same `release.promoted` contract and trusted provenance (`source: "plugin:<release-id>"`). Replaying an already-committed `operationId` does **not** emit a duplicate event. |
| S-462.4 | Inject `SIGKILL` into the producer process: (a) before committing the operation intent, (b) after committing intent but before mutating the registry, and (c) after the confirmed registry mutation but before calling `publish()`. Restart after each crash. | Case (a) produces **0** events. Case (b) reconciles the unconfirmed intent against the actual registry before deciding. Case (c) recovers the durable obligation and converges onto **exactly 1** `release.promoted` event and **1** deploy effect. |
| S-462.5 | Inject `SIGKILL` into the publication worker after the Inbox commit succeeds but before the producer journal obligation is acknowledged. Restart **two** competing recovery workers concurrently. | Convergence produces **1** logical event, **1** `Delivery` per matching subscription, **1** deploy run, and marks the producer journal obligation closed. |
| S-462.6 | Inject `SIGKILL` into the gateway after persisting the event in SQLite WAL but before publishing the `IEventBus` wake-up hint. Restart on the same SQLite database without manual intervention. | The periodic sweep discovers and dispatches the event within the configured sweep interval with zero lost events and zero duplicates. |
| S-462.7 | Perform a confirmed rollback with a real working `pointerRestorer`. Independently read back every affected registry pointer directly from Verdaccio (not from the rollback receipt). | Every affected pointer equals its previous green version and immutable older artifacts remain readable. **Exactly 1** `release.rolled_back` event triggers and completes the rollback workflow. |
| S-462.8 | Repeat rollback under each failure condition: (a) missing `pointerRestorer`, (b) restorer returns `restored: false`, (c) restorer throws, (d) partial multi-pointer restore, (e) empty pointer list, and (f) false `200 OK` ACK where the registry pointer did not actually change. | **0** `release.rolled_back` events and **0** rollback workflow runs occur in every case. Receipt and Studio UI honestly report an unconfirmed or partial rollback with per-pointer actual status (never trusting a synthetic `restored: true` flag). |
| S-462.9 | Drop the HTTP TCP connection to the registry **after** the pointer changes upstream but before the client receives the response. Restart the producer and run reconciliation. | Independent read-back determines the real outcome: confirmed mutation emits **exactly 1** event; still-ambiguous state stays `pending`/`failed` without emitting a false success event. |
| S-462.10 | Fault the Activity sink while durable event publication stays healthy; then invert the fault (fail durable publication while Activity stays healthy) and later restore publication. | Activity failure does **not** break event delivery or automation. Activity success does **not** clear or mask a failed publication obligation; once publication recovers, **exactly 1** domain event is delivered. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0056](../../adr/0056-activity-and-interactions.md), [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [S-408](./S-408-release-universal-config-marketplace-and-activity.md), [S-447](./S-447-durable-delivery-recovery-dead-letter-and-replay.md), [S-463](./S-463-plugin-event-workflow-fanout-concurrency-and-authority.md)

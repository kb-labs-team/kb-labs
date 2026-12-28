---
id: S-464
title: Plugin event project/tenant isolation, schema evolution gates, and producer lifecycle recovery
persona: project-admin
area: plugins
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio]
---

## User value

As a project administrator operating multiple projects and tenants with evolving plugins, I want event catalogs, deduplication, matching, waits, and history to be strictly isolated, breaking schema upgrades to pause only affected subscriptions under an explicit Schema Diff Gate, and plugin uninstall/disable flows to warn about dependent triggers, stop zombie retries, and present actionable `Source unavailable` recovery on both desktop and mobile viewports.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises multi-project isolation, compatible and breaking upgrades, CAS-guarded Schema Diff Gate review, uninstall pre-flight and `source_unavailable` expiration, reinstall hygiene, and queued old-schema handling. |
| `secured` | supported | Enforces multi-tenant isolation with zero existence leakage, `browser-operator`-only Schema Diff Gate confirmation (`403` for viewer, `kbl_pat_*`, `kbl_app_*`), and mobile `390×844` project attribution on review cards. |

## Prerequisites

- **`local` & `secured`:** Two projects (`Project A`, `Project B`) with identical subscription configs, `event-producer` (`v1`), `event-producer-compatible` (adds optional field), `event-producer-breaking` (removes required field, changes field type, narrows enum, or removes an event type), and `event-peer` (installed only in `Project B`).
- **`secured`:** Two separate tenants with colliding plugin IDs, event types, subscription IDs, operation keys, and correlation keys; verified `browser-operator`, viewer, `kbl_pat_*`, and `kbl_app_*` credentials.

## Steps

| # | Action | Expected |
|---|---|---|
| S-464.1 | Configure identical subscriptions in `Project A` and `Project B`. Publish from `Project A`, then publish in `Project B` using the **exact same `operationKey`**. | `Project A` admits **1** run and `Project B` receives **0** `Delivery` rows. `Project B`'s independent publication succeeds with its own run (no cross-project deduplication collision). |
| S-464.2 | Repeat the scenario across two distinct tenants sharing identical plugin IDs, event types, subscription IDs, operation keys, and correlation keys. Attempt cross-tenant reads/actions against history, `Replay`, and active waits. | Each tenant sees only its own data. Cross-tenant access fails closed with zero leakage of payloads, counts, or record existence. |
| S-464.3 | Install `event-peer` only in `Project B`. Open the event catalog, trigger autocomplete, schema preview, and workflow editor in `Project A`, then switch `A ↔ B` without full page reload. | `Project A` never surfaces `event-peer`, its schemas, examples, or cached entries. Switching back to `Project B` immediately restores `Project B`'s catalog. |
| S-464.4 | Upgrade `event-producer` to `event-producer-compatible` (adding a backward-compatible optional field). Publish both the legacy and new payload shapes. | Compatible subscriptions keep running without interruption, the schema `fingerprint` updates, no permissions widen, and zero unnecessary replays occur. |
| S-464.5 | Upgrade `event-producer` to `event-producer-breaking` (removing a required field, incompatibly changing a type, narrowing an enum, or removing a subscribed event type). | Only affected subscriptions pause automatically inside the **Schema Diff Gate**. Unaffected subscriptions continue running. Existing mappings are preserved without silent corruption. |
| S-464.6 | Open the **Schema Diff Gate** review drawer on Desktop (`1440×900`) and Mobile (`390×844`): review the diff (single-column inset list with `1px` dividers and visible **project name badge** on `390px`), update the mapping, attempt confirmation with a stale CAS revision (`409`), attempt confirmation as viewer/`kbl_pat_*`/`kbl_app_*` (`403`), then confirm as `browser-operator` with the current revision. | The drawer clearly identifies the project and records actor, old/new schema `fingerprint`, and revision. Stale confirmation returns `409`; unauthorized actors return `403`. Only explicitly confirmed subscriptions resume. |
| S-464.7 | Open the uninstall/disable dialog for `event-producer` while one consumer workflow is running and one `Delivery` sits in `retry`; inspect the pre-flight warning, proceed with uninstall, and restart Gateway and workflow services. | Pre-flight dialog calls `GET .../dependent-triggers` and lists active dependent triggers before confirmation. After uninstall and restart, the already-running consumer completes cleanly, the `retry` delivery transitions terminally to `expired` (`reason: "source_unavailable"`, zero zombie retry loops), history stays readable, and Studio displays an actionable **`Source unavailable`** card (`Reinstall` / `Delete trigger`) instead of HTTP `500`. |
| S-464.8 | Reinstall the producer: first with a compatible contract, then with a changed `producerIdentity` or incompatible schema. | Old grants and paused subscriptions are **never** silently resurrected. Restoration requires explicit operator action, and prior delivery/run history remains immutable. |
| S-464.9 | Leave queued events captured under the old schema inside `EventInboxStore` during a breaking upgrade, then run admission or `Replay` after the new schema activates. | Queued events retain their original `version` and `fingerprint`. Compatibility is checked explicitly before execution; incompatible legacy events are **not** silently run through the updated mapping. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-446](./S-446-trigger-and-connection-lifecycle-and-yaml-import.md), [S-448](./S-448-studio-async-ux-trigger-proposals-and-marketplace-templates.md), [S-461](./S-461-plugin-event-contracts-trusted-publication-and-catalog.md)

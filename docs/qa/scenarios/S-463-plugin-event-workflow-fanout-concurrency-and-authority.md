---
id: S-463
title: Plugin event workflow fan-out, cross-process concurrency, post-pause authority, and loop suppression
persona: platform-operator
area: workflow
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio]
---

## User value

As a platform operator running multi-workflow automations driven by plugin domain events, I want each subscription to receive an isolated `Delivery` with targeted replay, cross-process concurrency controls to enforce single active execution across restarts, `AutomationGrant` authority to be rechecked after every pause, cross-plugin `builtin:wait-event` compositions to resolve atomically, and trusted `EventLineage` to stop direct and indirect loops unconditionally.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises multi-subscription fan-out, isolated admission failures, 20-event concurrency bursts, post-pause revocation, cross-plugin waits, alternative races, and loop suppression on SQLite WAL with real workers. |
| `secured` | supported | Enforces `browser-operator`-only `Replay` (`403 KB_AUTH_FORBIDDEN` for viewer, `kbl_pat_*`, `kbl_app_*`), live `AutomationGrant` revocation checks, and fail-closed post-pause resumption. |

## Prerequisites

- **`local` & `secured`:** Real `@kb-labs/release` and `@kb-labs/ops` plugins installed, Workflow daemon/workers running on file-backed SQLite WAL, an independent loopback effect ledger tracking both attempted requests and committed effects, and subscriptions for `deploy-prod` and `notify`.
- **`secured`:** Verified `browser-operator` session plus viewer, `kbl_pat_*`, and `kbl_app_*` negative-actor tokens.

## Steps

| # | Action | Expected |
|---|---|---|
| S-463.1 | Subscribe both `deploy-prod` and `notify` workflows to `release.promoted`. Perform one real promote. | **1** durable `release.promoted` event creates **2** independent `Delivery` rows, **2** distinct workflow runs, **1** committed deploy effect, and **1** committed notification effect. |
| S-463.2 | Break **admission** specifically for `notify` (driving it through retries to `dead_letter`) while `deploy-prod` stays healthy. Repeat the scenario with `notify`'s `AutomationGrant` revoked. | `deploy-prod` still admits and executes **exactly 1** time. `notify` transitions honestly to terminal `dead_letter` (or `rejected` when grant-revoked) with **0** unauthorized effects. |
| S-463.3 | Fix `notify`'s admission failure and trigger **`Replay`** solely on `notify`'s `Delivery` in Studio. Separately attempt `Replay` as an unauthorized actor and race two concurrent operator replay requests. | Operator replay creates **1** audited replay attempt and delivers **1** recovered notification; `deploy-prod` is **not** duplicated. Concurrent replay converges onto a single attempt. Unauthorized `Replay` fails closed with HTTP `403 KB_AUTH_FORBIDDEN`. |
| S-463.4 | Publish **20 distinct events** (20 unique `requestKey`s) matching the same `concurrencyGroupTemplate` while the first run is active, with `concurrencyPolicy: "skip"` and cooldown disabled. | **Exactly 1** run is admitted, **19** deliveries record as `suppressed`, all 20 events are accounted for, and peak concurrent protected execution equals **1**. |
| S-463.5 | Keep the first run active and publish 19 additional distinct events under `concurrencyPolicy: "cancel-in-progress"` with cooldown disabled. | Stale in-flight runs are cancelled/fenced before executing protected effects. The latest current event finishes cleanly, peak concurrent protected execution equals **1**, and zero stale deploys commit. |
| S-463.6 | Send 20 distinct events with `cooldownMs` enabled across two distinct `concurrencyGroupTemplate` values, including a restart mid-window and an event right on the window expiry boundary. | Exactly **1** run admits per group per window; suppressed deliveries record the explicit cooldown reason; independent groups do not block one another; boundary events are neither lost nor duplicated. |
| S-463.7 | Pause a workflow run at `builtin:approval`, revoke its `AutomationGrant`, and then click **Approve**. Repeat in a separate run where the target plugin is disabled before Approve. | Resumption fails closed with `KB_AUTH_FORBIDDEN`. **0** protected effects execute after revocation or plugin disablement. Approving never recreates or widens the revoked grant. |
| S-463.8 | Pause a workflow run at `builtin:wait-event`, revoke the grant (or disable the target plugin), restart the workflow daemon, and publish a matching event. | Exiting the wait does **not** bypass live authority revalidation: resumption fails closed with `KB_AUTH_FORBIDDEN`, producing **0** protected effects and no child-workflow bypass. |
| S-463.9 | Have `release.promoted` trigger `deploy-prod`, which pauses on `builtin:wait-event` for `ops.check.passed`. Restart the daemon, emit non-matching events (wrong revision, wrong project, wrong producer, wrong `correlationKey`), then emit the real matching event from `@kb-labs/ops`. | Non-matching events leave the wait suspended. The real matching `@kb-labs/ops` event resumes the wait **exactly once** and completes the deploy. |
| S-463.10 | In the same flow, support waiting on either `ops.check.passed` OR `ops.incident.opened`. Emit `ops.incident.opened` to route to rollback; separately race `ops.incident.opened`, `ops.check.passed`, and `timeoutMs` simultaneously. | An incident routes the flow **exactly once** to the rollback branch. In every race, **exactly 1** outcome wins atomically — mutually exclusive deploy and rollback branches never both execute. |
| S-463.11 | Trigger a direct cycle (`A → A`) and an indirect cross-plugin cycle (`release → ops → release`) through real plugin steps, while attempting to reset `causationDepth` or `parentEventId` inside the plugin payload. | Trusted host-maintained `EventLineage` survives every boundary and cannot be spoofed from payload data. Both cycles are suppressed deterministically with explicit reasons and zero unbounded growth in runs, journals, or retries. |

## References

- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-443](./S-443-meta-workflows-digest-watchdog-and-finops-guard.md), [S-447](./S-447-durable-delivery-recovery-dead-letter-and-replay.md), [S-462](./S-462-release-domain-events-durable-publication-and-rollback.md)

---
id: S-487
title: SaaS Pay-As-You-Go wallet tranches, commit-visible metering outbox, and distributed kb-node billing
persona: platform-operator
area: platform
priority: P1
status: planned
release: false
scope: post-r1
modes: [secured]
surfaces: [api, cli, studio]
---

## Goal

Future SaaS Pay-As-You-Go billing and post-Release-1 distributed `kb-node` execution plug cleanly into the platform via `IQuotaEntitlementProvider` (plan entitlements strictly separated from authoritative prepaid `WalletAuthority` holds/tranches) and transactional `quota_metering_outbox` projections into `ExecutionMeteringJournal` (`execution_metering_events` with `kb-node` lease completion sharing ONE DB transaction, single-writer `ingestSeq` commit-visibility ordering, and `bigint` `correlation-rollup.ts`), reconciling settled `quota_usage_receipts` to the exact `1 nano_usd`, `1 token`, `1 byte`, and `1 millisecond`.

## Prerequisites

- [ ] Secured platform with persistent `IDocumentDatabase`, `quota_metering_outbox`, `ExecutionMeteringJournal` (migrated across `metering-journal.ts:336` signed decimal-string quantities, `metering-journal.ts:453` canonical integer `node_active_ms`/`byte_ms`, `metering-journal.ts:535-541` `bigint` `totals` aggregation, and `correlation-rollup.ts:178-186,476-500` checked `bigint` accumulation), and test `IQuotaEntitlementProvider` + `WalletAuthority` implementing `Free` and `PAYG` plans.
- [ ] Mixed workloads spanning `llm`, `embeddings`, `vectorStore`, `storage`, and post-Release-1 `kb-node` pull-lease compute (`ADR-0064`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-487.1 | Run mixed workloads across `llm`, `embeddings`, `vectorStore`, `storage`, and `kb-node` compute leases (including retries, signed negative corrections, mid-stream aborts, and crash injection between lease completion and outbox projection); compare `ExecutionMeteringJournal` (`totals`) and `correlation-rollup.ts` totals against `quota_usage_receipts` | **`kb-node` lease completion and `quota_metering_outbox` insert execute in ONE DB transaction** (`0` lost economic events across crashes). Canonical integer **`node_active_ms` / `byte_ms`** are preserved before display conversion to seconds (`metering-journal.ts:453`). `ExecutionMeteringJournal` (`:336` signed quantities, `:535-541` `bigint` `totals`) and `correlation-rollup.ts` (`:178-186,476-500` `bigint` math) match to the exact **`1 nano_usd`**, **`1 token`**, **`1 byte`**, and **`1 millisecond`** (`sum` for flow, `max` for HWM, `byte_ms` integral for sleeping storage). |
| S-487.2 | Replay an identical metering outbox projection with the same `(tenantId, projectId, idempotencyKey)`; then replay the same `idempotencyKey` with an altered `quantity` or `kind` | Identical replay writes zero duplicate rows. Conflicting payload rejects with `METERING_IDEMPOTENCY_CONFLICT` without mutating the original event. |
| S-487.3 | Bind `IQuotaEntitlementProvider` returning `plan: "free"` with hard tenant caps; exhaust the cap and attempt to raise it as tenant `Owner` | Exhausted calls return `429 KB_QUOTA_EXCEEDED` including `entitlementPlan: "free"` upgrade metadata. Tenant `Owner` cannot edit the external entitlement above the plan ceiling (`403 KB_AUTH_FORBIDDEN`). |
| S-487.4 | Bind `plan: "payg"` with `WalletAuthority` prepaid balance `$10.00`; fire two concurrent `$8.00` requests across two execution processes, deplete balance to `0`, then push an idempotent `topUpTxId` update (and replay it twice) | Authoritative wallet hold/tranche admits **at most 1** `$8.00` request (never `$16.00` overdraft). Balance exhaustion stops new billable calls immediately. Top-up unblocks within **`<= 1 s`** without host restart; replaying `topUpTxId` credits **exactly once**. |
| S-487.5 | On `PAYG` with ample prepaid balance, configure a Workspace `Owner` self-imposed `Customer Monthly Spend Cap = $100/mo` (`thresholdsPct: [50, 80, 100]`) and consume to `$100` | Alerts fire once at `50%`, `80%`, and `100%`; execution stops at `$100` until the Workspace `Owner` raises or removes their self-cap. |
| S-487.6 | Beneath the `PAYG` entitlement and `$100` Customer Monthly Spend Cap, configure `Project`, `PlatformApp` (`kbl_app_*`), and `User`/`AutomationGrant` ceilings via `/admin/platform/quotas` and `/projects/:projectId/access?tab=quotas` | Effective allowance evaluates cleanly as `min(Actor, Project, CustomerSpendCap, PaygWallet/Entitlement)` using the exact same engine, API, and Studio UI as self-hosted deployments. |
| S-487.7 | Simulate an external entitlement-sync outage while an existing `dispatched` call finishes and after `entitlementValidUntilMs` expires | Already-`dispatched` liabilities remain **settleable** during outage. New billable mutations stay permitted strictly while `now < entitlementValidUntilMs`, then fail closed (`503` / `429`) rather than granting unbounded unbilled cloud spend. |
| S-487.8 | Spawn concurrent writers producing out-of-order `occurredAtMs` events, equal-timestamp events, and signed negative correction adjustments while an external Billing Engine continuously polls `execution_metering_events` | Serialized single-writer outbox projector assigns contiguous **`ingestSeq ASC` strictly in commit-visibility order** (never exposing `ingestSeq = 102` before `101` commits). Cursor polling yields every committed event and signed adjustment **exactly once** with zero skipped, duplicated, or re-ordered rows. |
| S-487.9 | Execute a distributed `kb-node` pull-lease workflow task invoking adapter operations fenced by `(leaseId, epoch)` (including a stale-epoch retry from a disconnected node) | Control-Plane derives `BillingContext` strictly from the authoritative lease record (never trusting node-supplied tenant/project labels); stale-epoch calls are rejected with zero double-charge, and active compute/storage usage projects into `ExecutionMeteringJournal`. |

## Related cases

- [S-483](./S-483-financial-ledger-precision-and-llm-embeddings-accounting.md) — Exact `bigint` `femto_usd` ledger, 3-commit dispatch fence, and 7-state machine.
- [S-484](./S-484-hierarchical-shared-pools-delegated-rbac-and-attribution.md) — Internal hierarchy, RBAC, and `kbl_app_*` enforcement.
- [S-420](./S-420-execution-plane-workspace-contract-and-containment.md) — `kb-node` workspace contract and containment (`ADR-0064`).
- [S-421](./S-421-project-assigned-nodes-and-admin-onboarding.md) — `kb-node` pull-lease execution foundation (`ADR-0064 §7`).

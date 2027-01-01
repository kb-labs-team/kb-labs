# Hierarchical Adapter Quotas, Authoritative `femto_usd` Ledger, UX & Verification Plan (Rev 10)

- **Date:** 2027-01-01 (Rev 10 — adds SDK `isQuotaExceededError`/`useQuotas()`, IPC `NotifierProxy`/`QuotasHostProxy`, and `@kb-labs/agents` quota hooks/checkpoint resume/storage-full settlement)
- **Architecture:** [ADR-0076](../adr/0076-hierarchical-adapter-quotas-budgets-and-metering.md), [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0062](../adr/0062-studio-and-plugin-internationalization.md), [ADR-0063](../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../adr/0064-distributed-execution-plane-and-project-nodes.md), [ADR-0066](../adr/0066-staged-adapter-config-and-async-host-restart.md)
- **Baseline:** `origin/master` @ `54b3d2a2c`
- **Product Cases (`74` atomic steps: `65` Release-1 `P0` + `9` `post-r1` `P1`):** [S-499](../qa/scenarios/S-499-local-zero-friction-and-personal-guardrails.md) (`9`), [S-500](../qa/scenarios/S-500-financial-ledger-precision-and-llm-embeddings-accounting.md) (`15`), [S-501](../qa/scenarios/S-501-hierarchical-shared-pools-delegated-rbac-and-attribution.md) (`14`), [S-502](../qa/scenarios/S-502-full-adapter-package-capacity-and-operational-quotas.md) (`12`), [S-503](../qa/scenarios/S-503-alerts-hysteresis-and-studio-cli-ux.md) (`15`), [S-504](../qa/scenarios/S-504-saas-payg-metering-journal-and-entitlement-seam.md) (`9`).

---

## 1. Canonical Resource & Metric Catalog (Unambiguous Class A–E Mapping)

Wire/DB scope name is **`tenant`** (`'local'` in local mode); Studio UI label is **`Organization`**. Canonical composite key: `inst:<installationId>|ten:<tenantId>|prj:<projectId>|kind:<scopeType>|id:<scopeId>`.

**Metric Classes:**
- **Class A (Durable Flow, `IDocumentDatabase`):** `hour` (`YYYY-MM-DDTHH`), `day` (`YYYY-MM-DD`), `calendar_month` (`YYYY-MM`) UTC.
- **Class B (Durable Gauge, `IDocumentDatabase`):** `gauge` (live capacity state, pre-commit enforced where supported).
- **Class C (Burst Rate, `IKVStore`, `0` DB rows/call):** `minute` (`YYYY-MM-DDTHH:mm` UTC).
- **Class D (Stateless Per-Call Sanity Bound):** `per_call`.
- **Class E (Per-Execution Handle Limit):** `per_execution:<executionId>`.

| Surface | Canonical Metric ID | Class | Accepted Window (UTC) | Allowed Scopes | Default (`secured` L1 / L2) | Cleanup / Exemption |
| --- | --- | --- | --- | --- | --- | --- |
| `llm` + `embeddings` | `ai.cost_nano_usd` | A | `day \| calendar_month` | `installation`, `tenant`, `project`, `actor` (`user`, `automation`, `app`) | L1: `Unlimited` (accounted). **All `hard` (`local` opt-in, `secured`, `SaaS`) unpriced default: `'deny'`** (self-hosted opt-in `'configured_max_rate'`) | — |
| `llm` | `llm.tokens` | A | `hour \| day \| calendar_month` | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `llm` | `llm.rpm` | C | `minute` (`YYYY-MM-DDTHH:mm`) | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `llm` | `llm.max_tokens_per_request` | D | `per_call` | per-call | L2: `65_536` | — |
| `embeddings` | `embeddings.tokens` | A | `hour \| day \| calendar_month` | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `embeddings` | `embeddings.rpm` | C | `minute` (`YYYY-MM-DDTHH:mm`) | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `embeddings` | `embeddings.max_batch_items` | D | `per_call` | per-call | L2: `2_048` | — |
| `vectorStore` | `vectorStore.stored_vectors` | B | `gauge` | `installation`, `tenant`, `project` (never per-user) | L1: `Unlimited` | `delete`, `search`, `query`, `get`, `count` never blocked |
| `vectorStore` | `vectorStore.write_ops` | A | `day \| calendar_month` | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | Exact `+items.length` (counts re-upserts) |
| `vectorStore` | `vectorStore.write_ops_per_min` | C | `minute` (`YYYY-MM-DDTHH:mm`) | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | Exact `+items.length` |
| `vectorStore` | `vectorStore.max_upsert_batch` | D | `per_call` | per-call | L2: `1_000` | — |
| `storage` | `storage.stored_bytes` | B | `gauge` | `installation`, `tenant`, `project` (never per-user) | L1: `Unlimited` | `delete`, `read*`, `list*`, `stat`, `exists`, shrink overwrites |
| `storage` | `storage.write_bytes` | A | `day \| calendar_month` | `installation`, `tenant`, `project`, `actor` | L1: `Unlimited` | Shrinking overwrite (`newSize < prevSize`) **exempt from blocking** (still recorded); failed `writeIfNotExists` = `0` |
| `storage` | `storage.max_object_bytes` | D | `per_call` | per-call | L2: `64 MiB` (matches S3 buffer) | Always enforced even on shrink overwrites |
| `runtime.fs` | `fs.run_write_bytes` | E | `per_execution:<executionId>` | execution | L1: `Unlimited` (local) | Security `checkDeniedPatterns` runs first |
| `runtime.fs` | `fs.max_single_write_bytes` | D | `per_call` | per-call | L2: `50 MiB` container/remote | `workspace.disk_bytes` is `post-r1` (`S-504.9`) |
| `documentDatabase` | `documentDatabase.stored_bytes` | B | `gauge` | `tenant`, `project` | L1: `Unlimited` (`hard` SQLite pre-commit only; MongoDB has `transaction()` at `mongodb/src/index.ts:876-886` but lacks byte-delta hooks → `monitored_reconciled`) | Exempts `sys__*`, `logs`, `quota_*`, `execution_metering_events` |
| `documentDatabase` | `documentDatabase.write_ops` | A | `day \| calendar_month` | `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `documentDatabase` | `documentDatabase.write_ops_per_min` | C | `minute` (`YYYY-MM-DDTHH:mm`) | `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `documentDatabase` | `documentDatabase.max_doc_bytes` | D | `per_call` | per-call | L2: `2 MiB` | — |
| `kvStore` | `kvStore.stored_bytes` | B | `gauge` | `tenant`, `project` | L1: `Unlimited` (`hard` requires **co-located same SQLite file/handle** per `shared-handle.ts:4-18`; distinct files / `:memory:` = `monitored_reconciled`) | Exempts `auth:*`, `sys:*` |
| `kvStore` | `kvStore.write_ops` | A | `day \| calendar_month` | `tenant`, `project`, `actor` | L1: `Unlimited` | Failed `cas`/`setIfNotExists` counts `+1` op |
| `kvStore` | `kvStore.write_ops_per_min` | C | `minute` (`YYYY-MM-DDTHH:mm`) | `tenant`, `project`, `actor` | L1: `Unlimited` | — |
| `kvStore` | `kvStore.max_value_bytes` | D | `per_call` | per-call | L2: `512 KiB` | — |
| `notifier` *(IPC `NotifierProxy` when permitted)* | `notifier.deliveries` | A | `hour \| day` | `tenant`, `project` | L1: `Unlimited` | Trusted `fundingClass: "platform_system"` alerts bypass |
| `eventBus` | `eventBus.publishes_per_min` | C | `minute` (`YYYY-MM-DDTHH:mm`) | `tenant`, `project` | L1: `Unlimited` | `fundingClass: "platform_system"` exempt |
| `eventBus` | `eventBus.max_payload_bytes` | D | `per_call` | per-call | L2: `256 KiB` | — |
| `cache` | `cache.max_value_bytes` | D | `per_call` | per-call | L2: `1 MiB` | `get`, `delete`, `clear`, `state:*` reads never blocked |

### Complete Per-Method Flow & Gauge Delta Matrix (All 10 Surfaces)

| Surface | Methods Admitted & Settled | Flow Delta | Gauge Delta | Unblocked / Special Backend Requirement |
| --- | --- | --- | --- | --- |
| `llm` | `complete`, `chatWithTools` (`onTextDelta`/`streamToolText`), `stream` (`include_usage` + `LLMProxy` `ipc.llm.usage`), Gateway SSE | Disjoint token counts + `ai.cost_nano_usd` | — | `ImmutableLLMExecutionBinding` preserves `PIIRedactionLLM`, defaults, broker (`maxRetries: 0` in OpenAI SDK!), analytics; `tx1` → permit wait → `tx_dispatch` before SSE `200` |
| `embeddings` | `embed`, `embedWithUsage`, `embedBatch`, `embedBatchWithUsage` | Token count + `ai.cost_nano_usd` per `512`-chunk | — | OpenAI SDK `maxRetries: 0`; `${operationId}:chunk:${i}` IDs; ambiguous `500` on chunk `4` holds `pending_reconciliation` |
| `vectorStore` | `upsert(items)` | **`+items.length`** on both `write_ops` and `write_ops_per_min` (incl. re-upserts) | `+(newUniqueIds)` only on `stored_vectors` (`0` for existing IDs) | Metadata-only `countExistingIds` + `countByNamespacePrefix` deduplicated project `reconcile` under fenced lock |
| `storage` | `write`, `writeIfNotExists`, `writeStream`, `copy`, `move` | `+newSize` physical `write_bytes` (failed `writeIfNotExists` = **`0`**; self-copy = **`0`**; shrink overwrite exempt from blocking) | `newSize - prevSize` (failed `writeIfNotExists` = **`0`**; `src===dst` = **`0`**); fallback `move` requires `>= srcSize` headroom + `quota_storage_intents` (**unversioned OR literal `"null"` `srcVersionId`: fail closed into `superseded_manual_review`**; **immutable non-`"null"` `srcVersionId`: `DeleteObject(VersionId)` + `HEAD` + fenced CAS `phase = 'dst_committed_deleting_src'`** reconciling `liveSize - intent.srcSize` on `200`, `-intent.srcSize` only on `404`; direct governed `delete`/sweep marks `superseded_by_governed_mutation`; scope `reconcile` marks `superseded_by_governed_mutation` **only on `404`**, keeps `dst_committed_deleting_src` if original `v1` is still live, else `superseded_manual_review`) | Canonical lexicographic `(src, dst)` lease rows (`quota_storage_locks`); `adapters/s3/src/index.ts:262-267`; `s3.go:465-466,551-561`; `QuotaByteCountingTransform` (`S-344`); `WorkflowEngine.sweepExpiredArtifacts(nowMs)` credit (`engine.ts:218-235`); `max_object_bytes` `64 MiB` default |
| `runtime.fs` | `writeFile`, `writeFile(..., { append: true })`, `copy`, `move` (exact `fs-shim.ts` names) | `+writtenBytes` on `fs.run_write_bytes` | — | `checkDeniedPatterns` runs first; `QuotaExecutionHandle` bound after `BillingContext` |
| `documentDatabase` | `insertOne`, `insertMany`, `updateOne`, `updateMany`, `updateById`, `bulkWrite`, `transaction(tx)` | `+1` op (`write_ops` / `write_ops_per_min`) | Exact post-image `netByteDelta` | **Pre-commit SQLite `BEGIN IMMEDIATE` check** rolls back over-cap writes; **document TTL sweeper (`document-database.ts:1055-1065`)** decrements `stored_bytes` |
| `kvStore` | `set`, `setMany`, `setIfNotExists`, `cas`, `incr`, `expire`, `persist` | `+1` attempted op (`write_ops` / `write_ops_per_min`), incl. failed `cas`/`setIfNotExists` | `newBytes - oldBytes` (`0` on failed `cas`/`setIfNotExists`); overwriting unswept expired row subtracts `expiredOldBytes` + adds `newBytes` | **Co-located same SQLite file/handle** (`shared-handle.ts:4-18`) + **KV TTL sweeper (`kv-store.ts:469-482`)** |
| `notifier` | `notify` (governed `NotifierProxy` over IPC when permitted) | `+1` logical submission | — | Per-channel `alertDeliveryId` ack (at-least-once external delivery); retries never double-charge logical submission |
| `eventBus` | `publish` | `+1` on `eventBus.publishes_per_min` | — | Canonical JSON UTF-8 byte length `<= 256 KiB`; `0` DB rows on burst `429` |
| `cache` | `set`, `setIfNotExists`, `replaceIfEquals`, `zadd` | — | — | `<= 1 MiB` sanity check only; `get`/`delete`/`clear`/`zrangebyscore`/`zrem` unblocked |

---

## 2. RBAC Action, Scope & Human Assurance Matrix

New tenant permissions in [core/contracts/src/permissions.ts](../../core/contracts/src/permissions.ts): `PERMISSIONS.QUOTAS_READ` (`quotas:read`) and `PERMISSIONS.QUOTAS_WRITE` (`quotas:write`), migrated transactionally onto existing built-in `org-admin` and `project-admin` roles. **`installation`-scoped authority is NOT placed in tenant `PERMISSIONS`** (since `ORG_ADMIN_DEFAULT_PERMISSIONS` expands `Object.values(PERMISSIONS)` at `roles-store.ts:39-41` and tenant `system:owner` holds wildcard `*`): it uses an **independent `requireInstallationOperator(principal)` PDP guard** evaluated **before** tenant wildcard matching.

| Action | Installation Operator (`requireInstallationOperator`) | Tenant `system:owner` | `org-admin` | `project-admin` (own project only) | `developer` / `viewer` / `org-member` / `guest` | `kbl_pat_*` / `kbl_app_*` / `kbl_host_*` / `automation` | Min Assurance |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Read/write/reset/boost/reconcile/preset/undo `installation` ceiling (`prj:_all`) | Yes | `403` on multi-tenant host | `403` on multi-tenant host | `403` | `403` | `403` | `browser-operator` or interactive `cli-session` |
| Read/write/reset/boost/reconcile/preset/undo `tenant` pool & defaults (`prj:_org`) | Yes | Yes | Yes | `403` | `403` | `403` | `browser-operator` or interactive `cli-session` |
| Read/write/boost/reset/reconcile `project` ceiling (`prj:<id>`) | Yes | Yes | Yes | Read own only (`403` write/boost/reset) | `403` | `403` | `browser-operator` or interactive `cli-session` |
| Read/write/reset `user`, `automation`, `app` sub-limits (`prj:<id>`) | Yes | Yes | Yes | Yes (isolated to `prj:<id>`) | `403` | `403` | `browser-operator` or interactive `cli-session` |
| Create `PlatformApp` with inline cap (`POST /auth/apps`) | Yes | Yes | `platform-settings:write` + `quotas:write` | `403` | `403` | `403` | `browser-operator` + CSRF |
| Request temporary boost (`ADR-0056` `Activity`) | Yes | Yes | Yes | Yes (own project ceiling) | Yes (own/project) | `403` | `browser-operator` or interactive `cli-session` |
| Approve / decline boost request (`409` on stale) | Yes | Yes | Yes (project/tenant) | Yes (own-project sub-limits only; `403` own ceiling/cross-project) | `403` | `403` | `browser-operator` or interactive `cli-session` |
| Storage Cleanup Drawer breakdown (`GET`) | Yes | Yes | Yes | Yes | Effective PDP (`policy-pdp.ts:704-729`): **`projects:read` or `quotas:read`** on `:projectId` (allows `developer`, built-in `viewer`, and `org-member` inheriting default access on org-visible projects; `403` when lacking both, e.g. `guest`, excluded `org-member`, cross-project) | `403` | `browser-operator` or interactive `cli-session` |
| Storage Cleanup prefix delete (`DELETE`) | Yes | With `projects:write` | With `projects:write` | With `projects:write` (`quotas:write` alone = `403`!) | Effective PDP (`policy-pdp.ts:704-729`): **`projects:write`** on `:projectId` (allows `developer` & `org-member` inheriting default `developer` on org-visible projects; `403` for `viewer`, `guest`, excluded `org-member` on private/explicit projects, cross-project, custom `quotas:write`-only) | `403` | `browser-operator` + CSRF |
| Read own usage + qualitative `parentHealth` | Yes | Yes | Yes | Yes | Yes (`GET /api/v1/account/quotas`) | `kbl_app_*`: `GET /platform/v1/quotas/self` | Self-auth |
| Edit external SaaS plan entitlement | External Billing only | `403` | `403` | `403` | `403` | `403` | Billing service |

---

## 3. Architecture Flow, Unified Dispatch Fence & API Surface

```mermaid
flowchart TD
  subgraph Entry["Entry Planes (Single Outermost settlementOwner)"]
    P["Plugins / Workflow / MCP / CLI / /api/v1/logs/summarize / incident-analyzer"]
    ASK["REST POST /api/v1/plugins/:pluginId/ask (caller-funded, 429 pass-through)"]
    INT["REST /api/v1/internal/adapter-call (authoritative executionRequestId lookup; fail-closed 403)"]
    G1["Gateway POST /api/v1/llm/chat/completions (human user, kbl_app_*; PAT remains 403)"]
    G2["Gateway POST /platform/v1/:adapter/:method (kbl_app_*, user)"]
    G3["Gateway GET /platform/v1/quotas/self (kbl_app_*)"]
  end

  subgraph Core["Trusted Control Boundary (3 short <1ms DB commits, 0 locks across queue or I/O)"]
    BC["BillingContext (separate from ExecutionScope)"]
    RB_RES["LLMRouter Resolve -> ImmutableLLMExecutionBinding (preserves PII/defaults/analytics)"]
    TX1["tx1 (<1ms): Exact femto_usd admission incl. carry + activeAttemptEpoch:0 (warn non-blocking)"]
    BRK["ResourceBroker Permit Wait (queued-llm.ts:115, resource-broker.ts:488)"]
    TX_D["tx_dispatch (<1ms, inside permit): Active credential fence + CAS reserved -> dispatched (activeAttemptEpoch++)"]
    READ_SELF["Read-Only Self Projection (quota_balances + redacted parentHealth, 0 reservations)"]
    KV["IKVStore (Class-C per-minute burst limiters only)"]
    IO["Raw Provider (OpenAI SDK maxRetries: 0) / Storage / Pre-Commit SQLite"]
    TX2["tx2 (<1ms): CAS (ownerEpoch, activeAttemptEpoch) + quota_usage_receipts (90d) + gen-fenced threshold + outboxes"]
  end

  subgraph Async["Async Projections & Alerts"]
    OUT_A["quota_alert_outbox (per-channel alertDeliveryId ack) -> Audit + Activity + INotifier + Studio"]
    OUT_M["quota_metering_outbox (Wave 6+, disabled in R1) -> ExecutionMeteringJournal (ingestSeq)"]
  end

  P --> BC
  ASK --> BC
  INT --> BC
  G1 --> BC
  G2 --> BC
  G3 --> READ_SELF
  BC --> KV
  BC --> RB_RES --> TX1
  TX1 -- "Denied (hard / unpriced)" --> ERR["429 KB_QUOTA_EXCEEDED / KB_QUOTA_UNPRICED_MODEL (0 DB rows)"]
  TX1 -- "Admitted (heldFemto >= worst-case)" --> BRK --> TX_D
  TX_D -- "Revoked / Expired / Lost CAS" --> REL["401/403 (release permit, reserved -> released, 0 upstream calls)"]
  TX_D -- "Dispatched" --> IO --> TX2
  TX2 --> OUT_A
  TX2 --> OUT_M
```

### API Surface

- **Installation (`requireInstallationOperator`):** `GET|POST|PUT|DELETE /api/v1/admin/quotas` (`scopeType: 'installation'`), `POST /api/v1/admin/quotas/:policyId/reset-window`, `POST /api/v1/admin/quotas/:policyId/boost`, `POST /api/v1/admin/quotas/reconcile`.
- **Tenant Admin (`quotas:read` / `quotas:write`):** `GET|POST /api/v1/admin/quotas`, `PUT|DELETE /api/v1/admin/quotas/:policyId`, `POST /api/v1/admin/quotas/:policyId/reset-window`, `POST /api/v1/admin/quotas/:policyId/boost`, `POST /api/v1/admin/quotas/presets/:presetId/preview`, `POST /api/v1/admin/quotas/presets/:presetId`, `POST /api/v1/admin/quotas/undo` (creates new monotonic `policyRevision + 1`), `POST /api/v1/admin/quotas/reconcile`, and **existing `POST /auth/apps`** (`platform-settings:write` + `quotas:write` when optional `initialQuotas` supplied, executed atomically in one `IDocumentDatabase.transaction(tx)`).
- **Project (`project-admin` scoped):** `GET|POST /api/v1/projects/:projectId/quotas`, `PUT|DELETE /api/v1/projects/:projectId/quotas/:policyId`, `POST /api/v1/projects/:projectId/quotas/:policyId/reset-window`, `POST /api/v1/projects/:projectId/quotas/reconcile`, `POST /api/v1/projects/:projectId/quotas/boost-requests`, `POST /api/v1/projects/:projectId/quotas/boost-requests/:requestId/{approve,decline}`, `GET /api/v1/projects/:projectId/quotas/storage-breakdown`, `DELETE /api/v1/projects/:projectId/quotas/storage-prefixes` (requires `projects:write` independently of `quotas:write`).
- **Self (`account:read` / `kbl_app_*`):** `GET /api/v1/account/quotas?projectId=...`, `GET /platform/v1/quotas/self` (`GET` only for `kbl_app_*`), `POST /api/v1/llm/chat/completions` (`POST` only for human user sessions and authorized `kbl_app_*`; **`kbl_pat_*` remains `403 KB_AUTH_FORBIDDEN`** per `llm/routes.ts:82-91`).

---

## 4. Studio UX (*Hub & Contextual Spokes*) & Concrete Presets

### Concrete Preset Values (Editable, Previewed via Diff Modal, Monotonic `policyRevision + 1` Undo)

| Metric | `Monitor only` (`warn`) | `Balanced Team` (`hard` + `warn`) | `Strict Sandbox` (`hard`) |
| --- | --- | --- | --- |
| `ai.cost_nano_usd` (Tenant / Month) | `$500` (`warn`, `[50,80,100]`) | `$250` (`hard`, `[80,100]`) | `$50` (`hard`, `[50,80,100]`) |
| `ai.cost_nano_usd` (`project_default` / Month) | `$100` (`warn`) | `$60` (`hard`) | `$15` (`hard`) |
| `ai.cost_nano_usd` (`user_default` / Day) | `$25` (`warn`) | `$15` (`hard`) | `$5` (`hard`) |
| `vectorStore.stored_vectors` (`project_default`) | `500k` (`warn`) | `250k` (`hard`) | `50k` (`hard`) |
| `storage.stored_bytes` (`project_default`) | `20 GiB` (`warn`) | `10 GiB` (`hard`) | `2 GiB` (`hard`) |

### Hub & Spokes Surfaces

- **Hub:** `/admin/platform/quotas` (4-tier hierarchy, `Settled · Reserved · Available` bars, honest historical backtest with observation dates & `%` priced coverage, human dual units, Effective Bottleneck Explain, Preset Diff Preview + monotonic Undo, 6 UI states, Desktop/Tablet/Mobile `390px`, live EN/RU).
- **Spokes:** `/projects/:projectId/access?tab=quotas`, **`Administration -> Platform apps` (`/admin/platform/apps`, `secured`-only per `S-414.4`, calling existing `POST /auth/apps` with atomic optional `initialQuotas`)**, `Adapters` drawer quota deep-link, `People` override/`Exhausted` badges, `Account` self-view, Agent Chat composer pill (`>=80%`) + `100%` recovery card (**numeric `Settled · Reserved · Available` shown strictly for the caller's own scoped limits; ancestor company/project bottlenecks render redacted qualitative `parentHealth` + UTC `resetsAt` + `Request temporary boost`**; `Manage files / Free space` shows delete actions only with `projects:write`).

---

## 5. Executable `74`-Step Verification Matrix (`kb-journey audit` & Single-Mode `shards.yaml` Compliant)

Operational wiring requirements matching the actual Go/TS Journey harness (`tools/kb-journey`, where `main.go:1411-1416,1857-1865` selects **one managed mode per spec** and sets `opts.InstallRoot = specManaged.PlatformRoot`):
1. **Go suites** (`*_suite.go`, no `_test.go` suffix) use **literal `suite.Step` / `suite.Flow` calls with `[]string{"S-###.n"}`** (`audit.go:27,701-710`) and register in **`builtinSuites`** in **`tools/kb-journey/cmd/kb-journey/main.go`** (`L542`, returned map at `L625-L637`), feeding live-gate `list-suites` discovery.
2. **Separate single-mode Studio Playwright specs** (matching `admin-and-settings-local.journey.yaml` vs `admin-and-settings-secured.journey.yaml`), each putting `@S-503.n` directly on its `test(...)` declaration line and audited with **`--studio-e2e-dir ../../e2e/studio`**:
   - **`secured`:** `tools/kb-journey/suites/auth/quotas-hub-and-spokes-secured.journey.yaml` (`auth-secured` shard, `auth.mode: secured`, `playwright.mode: secured`) → `e2e/studio/scenarios/default/cases/quotas-hub-and-spokes-secured.spec.ts` (`S-503.3`–`S-503.9`, `S-503.12`, `S-503.14` = `9` steps).
   - **`local`:** `tools/kb-journey/suites/studio/quotas-local-guardrails-ui.journey.yaml` (`studio-live` shard, `auth.mode: local`, `playwright.mode: local`) → `e2e/studio/scenarios/default/cases/quotas-local-guardrails-ui.spec.ts` (`S-503.13` = `1` step).
3. **Single-mode CLI parity:** `local` CLI human/`--json` parity runs inside `local-personal-guardrails.journey.yaml` (`platform` shard, `mode: local`); `secured` interactive CLI + `kbl_pat_*` `403` (`S-503.10`) runs inside `secured-quotas-cli-and-storage.journey.yaml` (`auth-secured` shard, `mode: secured`).

| Suite / File | Discovery & Execution Wiring | Primary Claimed Steps | Count |
| --- | --- | --- | ---: |
| `tools/kb-journey/suites/quotas/local-personal-guardrails.journey.yaml` | `platform` shard (single-mode `local` YAML) | `S-499.2`, `S-499.7`, `S-499.9` | 3 |
| `tools/kb-journey/suites/quotas/secured-quotas-cli-and-storage.journey.yaml` | `auth-secured` shard (single-mode `secured` YAML) | `S-501.11`, `S-502.3`, `S-502.9`, `S-503.10` | 4 |
| `tools/kb-journey/suites/quotas/financial_and_fault_suite.go` | Registered in `builtinSuites` (`cmd/kb-journey/main.go:542,625-637`) | `S-499.1`, `S-499.3`, `S-499.4`, `S-499.5`, `S-499.6`, `S-499.8`, `S-500.1`–`S-500.15` | 21 |
| `tools/kb-journey/suites/quotas/secured_hierarchy_and_surfaces_suite.go` | Registered in `builtinSuites` (`cmd/kb-journey/main.go:542,625-637`) | `S-501.1`–`S-501.10`, `S-501.12`, `S-501.13`, `S-501.14`, `S-502.1`, `S-502.2`, `S-502.4`, `S-502.5`, `S-502.6`, `S-502.7`, `S-502.8`, `S-502.10`, `S-502.11`, `S-502.12`, `S-503.1`, `S-503.2`, `S-503.11`, `S-503.15` | 27 |
| `e2e/studio/scenarios/default/cases/quotas-hub-and-spokes-secured.spec.ts` *(via `tools/kb-journey/suites/auth/quotas-hub-and-spokes-secured.journey.yaml`)* | `auth-secured` shard (`mode: secured`) + `--studio-e2e-dir ../../e2e/studio` | `S-503.3`–`S-503.9`, `S-503.12`, `S-503.14` | 9 |
| `e2e/studio/scenarios/default/cases/quotas-local-guardrails-ui.spec.ts` *(via `tools/kb-journey/suites/studio/quotas-local-guardrails-ui.journey.yaml`)* | `studio-live` shard (`mode: local`) + `--studio-e2e-dir ../../e2e/studio` | `S-503.13` | 1 |
| **Release-1 Total (`release: true`)** | **100% single-mode discoverable & executable** | **`S-499.1`–`S-503.15`** | **65** |
| `tools/kb-journey/suites/quotas/saas_payg_suite.go` *(+ `e2e/quotas/saas-metering-and-distributed.spec.ts`)* | `post-r1` (`release: false`) | `S-504.1`–`S-504.9` | 9 |
| **Grand Total** | **Zero duplicates, zero omissions** | **`S-499.1`–`S-504.9`** | **74** |

Supplementary fast feedback (non-primary `// case: S-###.n`):
- `core/platform/src/quotas/__tests__/financial-conservation.property.test.ts` (`100k` randomized ops asserting exact `femto_usd` admission incl. `fractionalCarryFemto`, `heldFemto >= 0`, `bigint` `> 2^53`, Euclidean signed carry, debt-first `overageFemto` reversal, `90d` receipt CAS, `resetGeneration` threshold isolation).
- `core/plugin-runtime/src/platform/__tests__/quota-governance-all-adapters.test.ts` (all 10 surfaces, co-located SQLite pre-commit rollback, doc & KV TTL sweepers, `PIIRedactionLLM` preservation, `ctx.invoke`, `check-adapter-billing-context.mjs`).

---

## 6. Phased Implementation Sequence

| Wave | Scope | Exit Gate |
| --- | --- | --- |
| **Wave 0** | ADR-0076 Rev 10, Plan Rev 10, `S-499`–`S-504` (`74` steps), Round-9 reviewer `APPROVE` + SDK/Agents Rev 10 addendum | Zero P0/P1 findings, valid checks |
| **Wave 0.5** | `tools/kb-testservices/services/llm` upgrade (SSE `include_usage`, disjoint usage, chunk barriers, partial 512-item zero-liability & ambiguous `500`, ambiguous post-write drop, lossless counters) **+ `tools/kb-testservices/services/s3/s3.go:465-466,551-561` upgrade (per-bucket `enabled`/`suspended`/`disabled` versioning with immutable `x-amz-version-id` vs literal `"null"`, version-pinned `DELETE ?versionId=...`, `If-Match` `412`, plus deterministic same-content unversioned/suspended replacement and versioned `v2` replacement injection)** | Testservice unit tests green |
| **Wave 1** | 3-commit (`tx1` → broker permit wait → `tx_dispatch` → `tx2`) `IDocumentDatabase` ledger, exact `femto_usd` admission incl. carry, `<= 9`-digit per-1M rate validation, debt-first `90d` receipt correction CAS, generation-keyed `quota_threshold_states`, `KB_QUOTA_EXCEEDED`/`KB_QUOTA_UNPRICED_MODEL` | Property conservation (`0` drift) + Go crash/race suite green |
| **Wave 2** | `ImmutableLLMExecutionBinding` preserving `PIIRedactionLLM`/defaults/broker (`maxRetries: 0` on OpenAI SDKs)/analytics, `BillingContext`, `/api/v1/plugins/:pluginId/ask` + authoritative `executionRequestId` lookup on `/api/v1/internal/adapter-call`, widened `check-adapter-billing-context.mjs`, `kbl_app_*` method-exact routes + `POST /auth/apps` atomic cap + preserved `PAT` `403` | Single-charge parity across all Release-1 planes |
| **Wave 3** | Co-located SQLite pre-commit `BEGIN IMMEDIATE` capacity hook + doc (`document-database.ts:1055-1065`) & KV (`kv-store.ts:469-482`) TTL sweepers, `countByNamespacePrefix` reconcile, dual-locked S3 fallback `move` with `quota_storage_intents`, `runtime.fs`, `cache.replaceIfEquals`, `notifier`/`eventBus` guards | `S-502` concurrency, rollback, partial-move & TTL sweep tests green |
| **Wave 4** | `QUOTAS_READ`/`QUOTAS_WRITE` + independent `requireInstallationOperator` guard (outside tenant `PERMISSIONS`), role migration, transactional `{ tx }` audit, per-channel `quota_alert_outbox` ack, Admin/Project/Self APIs, CLI `kb quotas` | `S-501` RBAC/privacy + alert outbox crash tests green |
| **Wave 5** | Studio `/admin/platform/quotas` (monotonic Undo), `Project Access -> Quotas`, `Platform apps` (`secured`-only per `S-414.4` using `POST /auth/apps`), `Adapters`/`People`/`Account`/redacted `Chat` recovery & `Activity` boost requests, `projects:write`-gated Storage Cleanup Drawer, EN/RU | Live unmocked Playwright via **`quotas-hub-and-spokes-secured.journey.yaml`** (`auth-secured`) and **`quotas-local-guardrails-ui.journey.yaml`** (`studio-live`) across Desktop/Tablet/Mobile, Light/Dark, EN/RU |
| **Wave 6 (`post-r1`)** | `WalletAuthority` tranches, `IQuotaEntitlementProvider` fail-closed caching, single-tx `kb-node` lease + `quota_metering_outbox`, single-projector `ingestSeq`, `metering-journal.ts:336,453,535-541` (`node_active_ms`, `byte_ms`) & `correlation-rollup.ts:178-186,476-500` `bigint` migration | `S-504.1`–`S-504.9` green |

# ADR-0071: Asynchronous Event Triggers, Platform App Ingestion, Studio UX, and Durable Workflow Delivery

- **Status:** Proposed
- **Date:** 2026-12-26
- **Owners:** Platform Architecture, Security & Studio UX
- **Related:** [ADR-0050](0050-product-cases-are-the-specification.md), [ADR-0056](0056-activity-and-interactions.md), [ADR-0057](0057-studio-navigation-panels.md), [ADR-0058](0058-agent-execution-policy.md), [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](0064-distributed-execution-plane-and-project-nodes.md), [ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md)
- **Cases:** [S-440](../qa/scenarios/S-440-async-webhook-ingress-and-ci-recovery.md), [S-441](../qa/scenarios/S-441-marketplace-auto-review-and-ecosystem-fanout.md), [S-442](../qa/scenarios/S-442-platform-app-events-and-gitops-incident-remediation.md), [S-443](../qa/scenarios/S-443-meta-workflows-digest-watchdog-and-finops-guard.md), [S-444](../qa/scenarios/S-444-research-case-reachability-cve-and-fleet-migration.md), [S-445](../qa/scenarios/S-445-research-case-evidence-verification-and-repro-preview.md), [S-446](../qa/scenarios/S-446-trigger-and-connection-lifecycle-and-yaml-import.md), [S-447](../qa/scenarios/S-447-durable-delivery-recovery-dead-letter-and-replay.md), [S-448](../qa/scenarios/S-448-studio-async-ux-trigger-proposals-and-marketplace-templates.md), [S-461](../qa/scenarios/S-461-plugin-event-contracts-trusted-publication-and-catalog.md), [S-462](../qa/scenarios/S-462-release-domain-events-durable-publication-and-rollback.md), [S-463](../qa/scenarios/S-463-plugin-event-workflow-fanout-concurrency-and-authority.md), [S-464](../qa/scenarios/S-464-plugin-event-isolation-schema-evolution-and-source-lifecycle.md) (all `status: planned`, `release: false` — post-Release-1 cloud/async scope; Release 1 `local` mode remains untouched)

## Context

KB Labs is moving toward cloud deployments where workflows run asynchronously without continuous human supervision (nightly GitHub CI recovery, Marketplace plugin review and promotion, ArgoCD/Ops incident remediation, CVE reachability patching, fleet migrations, and repro-first bug triage).

Two product principles bound this architecture:

1. **One execution engine (`services/workflow`).** We do not introduce a second automation engine, an external message broker (Kafka / JetStream / Redis Streams), a separate campaign engine, or a custom Turing-complete rule DSL. Workflows already provide DAGs, retries, `builtin:gate`, `builtin:approval`, nested workflows, `StepArtifact` (`showInSummary`), `AutomationGrant`, and distributed `kb-node` execution ([ADR-0064](0064-distributed-execution-plane-and-project-nodes.md)).
2. **User-owned autonomy policy.** The platform does not invent "safety" or "autonomy" tiers on the user's behalf. Users declare desired approvals (`builtin:approval`), permissions (`AutomationGrant`), and limits (`Subscription`) explicitly. The platform enforces authentication, authorization boundaries, durability, and explicit user-configured limits.

Following the scheduling decision in [`docs/product/decisions.md`](../product/decisions.md) (where `.kb/crons/*.yml` is a separate entity referencing a workflow), triggers and subscriptions remain separate from `WorkflowSpec` so a single workflow can be reused across repositories, connections, and projects — and packaged as a shareable Marketplace workflow with a portable `TriggerTemplate`.

### Verified gaps in `1abe12dbb0`

Inspection of `master` (`1abe12dbb0`) surfaced concrete bugs and missing contracts:

- **Webhook loss and routing gaps ([`services/gateway/app/src/webhook/router.ts`](../../services/gateway/app/src/webhook/router.ts)):**
  - `idempotencyStore.checkAndMark(...)` runs *before* checking whether an execution host is online; a `503` response burns the delivery key, causing retries to return `200 duplicate` and drop the event permanently (GitHub does not auto-redeliver failed webhooks).
  - `async: true` replies `202 Accepted` before work is persisted, so a Gateway restart loses the dispatch.
  - Deduplication keys omit `instanceId` and only inspect `request.body`, not HTTP headers (such as `X-GitHub-Delivery`).
  - The router requires a custom `x-kb-namespace` header that external providers do not send, and routes only to plugin manifest handlers (`/webhooks/:pluginId/:event`) rather than workflows.
  - `WebhookSecretStore` stores secrets in volatile `ICache` rather than durable Control-Plane storage/vault.
- **Missing cloud ingress route ([`infra/nginx/cloud-gateway-studio.conf.tmpl`](../../infra/nginx/cloud-gateway-studio.conf.tmpl)):** proxies `/api/`, `/hosts/`, `/auth/`, and `/plugins/`, but omits `/webhooks/`.
- **Authority continuity and `builtin:shell` gaps:**
  - In [`services/workflow/daemon/src/worker.ts`](../../services/workflow/daemon/src/worker.ts) (`evaluateRunStepAuthority` / `invokeChildWorkflow`), child workflows change `trigger.type` to `'workflow'`. Cron children happen to survive via copied `cronId`, while webhook-originated children lose `isAutomationTrigger` and fail plugin steps with `KB_AUTH_FORBIDDEN`.
  - Automation permission checks in `worker.ts` currently inspect only `stepTarget.kind === 'plugin'`; `builtin:shell` lacks an equivalent deny-by-default grant contract even though a trusted step (such as `pnpm test`) executes scripts inside an untrusted PR checkout.
  - Long-running approvals in [`services/workflow/daemon/src/api/approvals-api.ts`](../../services/workflow/daemon/src/api/approvals-api.ts) expect an interactive `initiatingPrincipal`, which grant-driven automation runs may not have.
  - `AutomationTriggerKind` in [`services/workflow/daemon/src/api/automations-api.ts`](../../services/workflow/daemon/src/api/automations-api.ts) accepts only `'cron' | 'webhook'` and lacks `'event'`.
- **Non-atomic admission and rigid concurrency ([`services/workflow/engine/src/run-coordinator.ts`](../../services/workflow/engine/src/run-coordinator.ts)):**
  - `saveRun()` executes before cache-based idempotency registration; crashes or races can create duplicate runs.
  - `concurrencyGroup` rejects locked groups with an error rather than honoring `skip | queue | cancel-in-progress`.
- **Parallel cloud workspace hazards:**
  - [`.kb/workflows/scripts/commit-push.mjs`](../../.kb/workflows/scripts/commit-push.mjs) uses `git push --force`; parallel runs can overwrite concurrent commits.
  - Untrusted PR branches must supply only the checked-out target code (`sourceRef`), never the workflow definition executed under production `AutomationGrant` permissions.
- **Volatile internal event bus and source-of-truth mismatch:**
  - `IEventBus` ([`core/platform/src/adapters/event-bus.ts`](../../core/platform/src/adapters/event-bus.ts), [`adapters/eventbus-cache`](../../adapters/eventbus-cache/src/index.ts)) is fire-and-forget pub/sub (`lastTimestamp: Date.now()` and `seenIds` live in process memory) with no ack, retry, replay, or consumer cursor — matching [ADR-0056](0056-activity-and-interactions.md).
  - Existing `PermissionSpec` ([`core/plugin-contracts/src/permissions.ts`](../../core/plugin-contracts/src/permissions.ts)) already models `events.publish` / `events.subscribe`, which Platform Apps must reuse rather than introducing a divergent `events.emit` key.
  - In Marketplace, the authoritative write occurs inside [`services/marketplace-registry/core/src/registry-service.ts`](../../services/marketplace-registry/core/src/registry-service.ts), not the CLI plugin, and currently advances the `stable` channel pointer immediately during publish without CAS revision checks.
- **Private-network MCP reachability ([ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md)):**
  - `PlatformMcpClient` runs in the Control Plane and blocks private/loopback targets in `secured` mode, so it cannot reach private ArgoCD or Kubernetes MCP servers reachable only from project-assigned `kb-node` workers inside a customer network.

## Decision

### 1. Four-Layer Zero-Trust Pipeline

External webhooks, programmatic Platform App emissions, and internal platform/plugin events converge on one durable, zero-trust delivery pipeline feeding the existing Workflow Engine:

```mermaid
flowchart TD
    WH["External Webhooks (GitHub, ArgoCD, Sentry, Slack)"] --> L1["Layer 1: Ingress Auth (Connection / kbl_app_* / Plugin Scope)"]
    PA["Platform App (kbl_app_*) -> POST /api/v1/events/emit"] --> L1
    INT["Internal Sources (Registry Outbox, Ops, Workflow, Metering)"] --> L1

    L1 --> L2["Layer 2: Durable Event Inbox (Control-Plane DB)"]
    L2 -. "wake-up hint" .-> BUS["IEventBus (zero-polling hint)"]
    BUS -.-> DISP["Subscription Dispatcher (+ periodic sweep)"]
    L2 --> DISP

    DISP --> L3["Layer 3: Subscription Match & Multi-Project Fan-out"]
    L3 --> L4["Layer 4: Atomic submitAutomation() under ExecutionAuthority"]
    L4 --> WF["Workflow Engine (single execution owner)"]

    WF --> CPW["Control-Plane Worker (workspace: none)"]
    WF --> LQ["lease-queue (ADR-0064) -> kb-node"]
    LQ --> VAULT["Control-Plane Vault (expected-head push / PR)"]
    WF --> WAIT["builtin:wait-event / builtin:approval"]
    WAIT -. "resumed from inbox" .-> L2
    WF --> ACT["Activity Center & Metering Journal"]
```

**Core invariant:** `lease-queue` remains strictly responsible for node execution leases (epoch fencing, affinity, drain). Raw incoming events never enter `lease-queue` directly because an event may match zero subscriptions, fan out across multiple projects, finish in `builtin:gate`, or sleep in `builtin:approval` for days.

### 2. Principals, `AppID`, and Token Boundaries

Ingress authentication proves **only event provenance**. It never selects an arbitrary workflow or confers project execution permissions.

| Principal / Credential | Existing Store / Spec | Responsibility in Async Pipeline | Explicit Restrictions |
| --- | --- | --- | --- |
| **Human `browser-operator`** (`HttpOnly; Secure; SameSite=Strict` + CSRF in `secured`; local loopback operator in `local`) | [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md) | Only principal permitted to create, edit, import, delete, or replay `Connection`, `Subscription`, `AutomationGrant`, and `Platform App`, and answer `builtin:approval` (`operatorOnly`). | Local mode has no verified human browser session (`ADR-0063`); `secured` mode requires verified `browser-operator`. |
| **Webhook `Connection`** (`conn_<id>` + durable dual-secret store/vault) | Extension of [`webhook/auth.ts`](../../services/gateway/app/src/webhook/auth.ts) | Receives signed push webhooks at `POST /webhooks/v1/{connectionId}` (HMAC-SHA256 / static secret / custom validator, `current`/`previous` grace rotation, provider timestamp/body-hash replay protection). | Bound to `tenantId` and provider source bindings (e.g., GitHub `installation.id` and `repository.id`); rejects spoofed delivery headers when replay window or body-hash binding is configured; cannot select workflows or grant permissions. |
| **Platform App** (`app_<id>` / `kbl_app_*`) | [`platform-apps-store.ts`](../../services/gateway/auth/src/platform-apps-store.ts) | Programmatic event ingestion from owned CI scripts, ArgoCD Notifications, and internal services via `POST /api/v1/events/emit`, authorized by existing `PermissionSpec` **`events.publish`** topic allowlist. | Server assigns `source: app:<appId>`, `tenantId`, and project scope. **Hard block on authoritative system namespaces** (`marketplace.*`, `workflow.*`, `metering.*`, `system.*`) regardless of allowlist. Cannot mutate IAM/connections/subscriptions or trigger workflows directly. |
| **Internal Service / Plugin** (`ExecutionScope`) | [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md) | Authoritative services (`marketplace-registry`, `ops`, `workflow`, `metering`) emit typed events declared in `permissions.platform.events.publish` via transactional outbox or recoverable journal. | Publisher permissions never propagate to subscribing projects. |
| **Personal Access Token** (`kbl_pat_*`) | [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md) / [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md) | Developer CLI/MCP automation under the owning user's RBAC. | Must not be used as a shared webhook secret and cannot mutate `Connection`, `Subscription`, `AutomationGrant`, or trigger `replay`. |
| **`AutomationGrant`** (`AutomationPrincipal`) | [`automation-grants-store.ts`](../../services/gateway/auth/src/automation-grants-store.ts) | Defines the execution ceiling (allowed plugins, explicit `shell` grant, MCP tools, Vault actions, optional narrowly delegatable `admission.pause`) for a specific `subscriptionId` inside a project. | No wildcard `*`; bounded by creator's Privilege Ceiling; survives creator turnover per `ADR-0063`; instant revocation via `policyRevision` across steps, child workflows, and post-pause resumption. |

Additional fail-closed defenses:

- No client-supplied `x-kb-namespace` header is trusted on `POST /webhooks/v1/{connectionId}` or `POST /api/v1/events/emit`; `tenantId` and allowed sources derive server-side from `connectionId` or hashed `kbl_app_*` lookup.
- Signature/token validation, body-size limits (`maxBodyBytes`), and rate limits run *before* writing to the Durable Inbox or deduplication table (`401`/`403`/`413`/`429`).
- A valid signed event triggers zero work unless an enabled `Subscription` matches its `source`, `event`, and `match` filters.
- Workflow definitions load exclusively from a configured trusted ref (e.g., `master`); untrusted PR branches or event payloads supply only `inputs` and checked-out `sourceRef`.

### 3. Core Contracts

#### 3.1 `Connection` & `PlatformEvent`

- **`Connection` (Control-Plane DB / Vault):** owns `connectionId`, `tenantId`, `provider`, durable secret material (`current`, `previous`, `previousExpiresAt`), verification mode (`hmac`, `secret`, `custom`), `idempotencySource` (header or body path), `replayWindowSec`, `requireBodyHashCheck` (detects signed payload replay with a forged delivery header where supported), `sourceBindings` (e.g., GitHub `installationId`, `repositoryIds`), `maxBodyBytes`, and `rateLimit`. Cloud edge nginx routes `/webhooks/` directly to `kb-gateway`.
- **`Connection`-level rejections** (`401`/`403`/`413`/`429`) are recorded in the Connection's own rejection history — separate from `Subscription`-level `Delivery` rows — so operators can see why an incoming ping or webhook was dropped before entering the Inbox.
- **`PlatformEvent` (Normalized CloudEvents-aligned envelope):**
  ```ts
  export interface PlatformEvent {
    id: string;
    type: string;
    source: string; // server-assigned: 'conn:<id>' | 'app:<id>' | 'service:<name>' | 'plugin:<id>'
    subject?: string;
    occurredAt: string;
    tenantId: string;
    projectId?: string;
    correlationId?: string;
    causationId?: string;
    causationDepth?: number;
    data: Record<string, unknown>;
  }
  ```
  Standard families: `github.*`, `argocd.*`, `marketplace.package.published`, `ops.incident.*`, `workflow.run.*`, `workflow.approval.requested`, and `metering.budget.threshold_reached`.

#### 3.2 `Delivery` Formal State Machine (Durable Inbox + `IEventBus` Hint)

Stored in the existing Control-Plane document database (no Kafka). Event ingestion uniqueness — `(connectionId, deliveryId)` for webhooks or `(source, eventId)` for internal/Platform App events — commits atomically **before** Gateway returns `202 Accepted`. Per-subscription fan-out creates `Delivery` rows keyed uniquely by `(eventId, projectId, subscriptionId)`.

```text
pending ──(claimed via atomic CAS)──► admitted   (linked to single runId; Workflow Engine owns run lifecycle)
   │                               ├── suppressed (unmatched, paused, cooldown, anti-loop, concurrency: skip, stale)
   │                               ├── retry      (transient failure; nextAttemptAt with exp backoff, attempts < maxAttempts)
   │                               ├── dead_letter (terminal failure after maxAttempts or non-retryable admission error)
   │                               ├── rejected   (policy/auth failure, e.g. revoked grant)
   │                               └── expired    (exceeded ttlMs before admission, or reason: subscription_deleted)
dead_letter / expired / rejected ──(operator-only audited replay)──► pending (new attempt record; never duplicates admitted siblings)
```

- **Parameters:** `maxAttempts`, exponential `backoff`, `ttlMs`, and `retentionDays` are configurable at tenant/subscription scope with bounded platform defaults.
- **Crash-recoverable fan-out & dispatcher recovery:** after committing the event record (marked `fanout_pending`), the producer publishes `eventBus.publish('events.ingested', { eventId })` as a sub-second wake-up hint. If the process crashes before creating the first `Delivery` row or midway between two matching subscriptions, the periodic Control-Plane sweep reconciles missing `(eventId, projectId, subscriptionId)` rows idempotently (then marks fan-out complete) and claims overdue `pending` / `retry` rows via atomic lease/CAS so dropped hints, mid-fan-out crashes, or concurrent dispatchers never lose or duplicate deliveries.
- **Crash between `createRun()` and `Delivery` update:** `submitAutomation()` claims `(projectId, subscriptionId, admissionIdempotencyKey)` atomically with run creation; recovery queries the existing `runId` and converges `Delivery` to `admitted`.
- **Replay audit:** manual replay requires `browser-operator` (in `secured`), writes a `security_audit_events` record, creates a traceable replay attempt, and targets strictly the chosen subscription delivery without affecting already-admitted sibling subscriptions.

#### 3.3 `Subscription` Lifecycle, Loop Guards & Operator-Confirmed YAML Import

- **Runtime source of truth:** indexed Control-Plane DB collection (supports scale-to-zero lazy project wake-up and mobile Studio PWA management with `0` nodes online per [S-422](../qa/scenarios/S-422-mobile-workflow-cron-and-offline-control-plane.md)).
- **No silent Git-to-DB overwrite:** `.kb/triggers/*.yaml` files on a trusted branch import via **operator-confirmed preview with CAS revision check**. Importing YAML never silently re-enables a paused subscription, resolves a Studio↔Git conflict without confirmation, or widens an `AutomationGrant`.
- **Disable / Pause / Resume / Delete semantics:**
  - While paused/disabled, matching events record as `suppressed (paused)`. Re-enabling defaults to **skip missed events** (never flood-replays a paused backlog).
  - Deleting a `Connection` immediately fails new ingress (`401`/`404`). Deleting a `Subscription` transitions its `pending`/`retry` deliveries to `expired` (`reason: "subscription_deleted"`); already-`admitted` runs settle cleanly without orphan errors.
- **FinOps `admission.pause` delegation:** a FinOps guard workflow cannot mutate `Subscription` config, filters, workflow refs, or grants. Instead, an operator may delegate a narrowly scoped **`admission.pause`** action on the `AutomationGrant` that sets `admissionPausedBy: 'finops'` (suppressing new admissions until `browser-operator` resumes). Because `metering.budget.threshold_reached` fires *after* spend crosses the threshold, FinOps guard workflows act as next-window circuit breakers and alerts — not synchronous pre-spend blockers.
- **Anti-loop protection (both `A → A` and `A → B → A`):**
  - Default exclusion of events whose `causationId` / originating metadata references the same `subscriptionId` (`A → A`).
  - Bounded `causationDepth` / ancestry chain check (`A → B → A`) rejecting cycles above configured depth.
  - Per-subscription `cooldownMs`, `maxRunsPerWindow`, `windowMs`, and business incident key deduplication (covering external providers that drop `causationId`).
- **Four separate idempotency scopes:**
  1. **Event ingestion (delivery ingress):** `(connectionId, deliveryId)` (+ optional timestamp/body-hash replay protection) or `(source, eventId)`.
  2. **Per-subscription delivery:** `(eventId, projectId, subscriptionId)` for crash-recoverable fan-out.
  3. **Admission:** `(projectId, subscriptionId, idempotencyKey)` committed atomically with `runId`.
  4. **Business & external effect:** e.g. `(repoId, sha, checkId)` / `(appId, targetRevision)` and `(repoId, branch, expectedHead)` via Control-Plane Vault (no `--force`).
- **`concurrency.policy`:** explicitly supports `'skip'`, `'queue'`, and `'cancel-in-progress'`.

#### 3.4 `ExecutionAuthority`, `builtin:shell` Containment & `submitAutomation()`

```ts
export type ExecutionAuthority =
  | { kind: 'interactive'; principal: InitiatingPrincipalRef }
  | {
      kind: 'automation';
      grantId: string;
      automationId: string;
      trigger: 'cron' | 'webhook' | 'event';
    };
```

- Persisted on every run and inherited by nested child workflows regardless of `trigger.type === 'workflow'`.
- Post-pause resumptions (`builtin:approval`, `builtin:wait-event`) and external side effects (push, merge, promote) revalidate the live `AutomationGrant`, current `policyRevision`, and enabled plugins — failing closed with `KB_AUTH_FORBIDDEN` if revoked.
- Extends `AutomationTriggerKind` to `'cron' | 'webhook' | 'event'`.
- **`builtin:shell` in autonomous runs is denied by default** unless explicitly granted in `AutomationGrant` (`shell: { allow: string[]; runtime: 'sandbox' }`) with bounded fs/env/network/secret scopes. Even for a trusted workflow step (e.g., `pnpm test`), the untrusted PR checkout runs inside an isolated `kb-sandbox-runner` / `kb-node` cell that cannot reach the Control Plane DB, Vault push credentials, or host/plugin binaries ([ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0064](0064-distributed-execution-plane-and-project-nodes.md)).
- **Push recovery semantics:** remote pushes via Control-Plane Vault verify `expectedHead` (never `--force`). On retry after node disconnect: if remote HEAD already equals the produced commit SHA, treat as succeeded without pushing again; if remote HEAD advanced to a different commit, fail with a conflict error without overwriting.

#### 3.5 `builtin:wait-event` Contract

- Suspends a workflow run until a matching correlated `PlatformEvent` arrives or `timeoutMs` expires, releasing workers and `kb-node`s while waiting.
- **Correlation key is strictly project-scoped:** `(tenantId, projectId, eventType, correlationKey)` so identical IDs in different projects never cross-match.
- **Pre-arrival race:** on entering `builtin:wait-event`, the engine atomically registers the wait cursor and scans the Durable Inbox for matching events arriving since the wait's `since` cursor (e.g., the preceding step's completion timestamp).
- **Duplicate & stale events:** matches only the first valid event for the target correlation/revision; ignores stale revisions and duplicates.
- **Timeout vs event race:** atomic state transition guarantees exactly one outcome (`resumed` or `timed_out`, never both).
- **Cancellation & restart:** cancelling a run cleans up its wait registration; workflow daemon restarts preserve active waits and deadlines; retention preserves active waits until settled.

#### 3.6 Marketplace `candidate → stable` CAS Promotion & RBAC Rollups

- `services/marketplace-registry` writes new plugin versions to `candidate` via transactional outbox/recoverable journal emitting `marketplace.package.published` with immutable `integrity`.
- Promotion `candidate → stable` requires an **atomic CAS check** on `expectedChannelRevision`, exact `integrity`, and live `AutomationGrant` authority. If `v2` is already published and promoted to `stable` while `v1`'s review is still running, `v1`'s late completion MUST fail CAS and NEVER downgrade `stable` from `v2` to `v1`.
- Cross-project `correlationId` rollups (for ecosystem compatibility checks and fleet migrations) filter visible projects, counts, and aggregated `metering-journal` cost sums strictly by the caller's read permissions — revealing zero hidden project names, statuses, or cost amounts.

#### 3.7 `node-routed` Private MCP Contract ([ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md))

- Explicitly admin-configured route bound to `(projectId, serverId, assignedNodeId)`.
- Every call enforces the full `ADR-0068` intersection: `plugin manifest grant ∩ AutomationGrant ∩ server tool allowlist ∩ live revocation`, plus `kb-node` lease-epoch fencing.
- Blocks arbitrary URLs, cloud metadata endpoints (`169.254.169.254`), and unapproved loopback targets.
- Credentials stay in Control-Plane Vault or node-bound encrypted secret references (never in prompts, logs, or `/workspace`).
- Background automations never inherit personal `user`-scoped MCP connections.

### 4. Studio Information Architecture, Product UX & Marketplace `TriggerTemplate`

Internal concepts (`Delivery Inbox`, `ExecutionAuthority`, `AutomationGrant`, `CAS`, `policyRevision`) stay hidden behind **3 user-facing concepts** following [ADR-0057](0057-studio-navigation-panels.md) and Studio's quiet graphite craft (Linear/Vercel aesthetic, Desktop + Mobile PWA `390×844` with `0` nodes online, EN/RU parity):

| Internal Contract | User-Facing Name (EN / RU) | Studio Location |
| --- | --- | --- |
| `Connection` + `Platform App` (`events.publish`) | **Connections** / **Подключения** (+ `Events` section inside existing **Platform apps**) | `Administration → Connections` (`/admin/platform/connections`) and `/admin/platform/apps` |
| `Subscription` + `.kb/crons/*.yml` | **Triggers** / **Триггеры** (unifies `Events` + `Schedules`, keeping 4 items in `Workflows`: `Runs · Triggers · Definitions · Jobs`) | `Workflows → Triggers` (`/p/workflows/triggers`) |
| `AutomationGrant` | **Permissions required** (auto-derived from workflow steps; never manually clicked in basic flow) | Inline inside Trigger setup / Proposal card (`Advanced` drawer for granular edits) |
| `Delivery` | **Deliveries** tab (plain-language status/reason + 1-click `Replay`) | Inside `Trigger Detail` and `Connection Detail` |
| `WorkflowRun` + `showInSummary` + `metering` + `correlationId` | **Activity** (Async Command Center) | Existing `/activity` |

Key UX workflows:

1. **`Administration → Connections`:** preset onboarding (GitHub, ArgoCD, Sentry, Custom webhook) with 1-click copy URL/secret, live `Waiting for ping… → Connected`, automatic GitHub `repository.id` binding, and a `Deliveries` tab showing pre-inbox rejections (`401`/`403`/`413`/`429`).
2. **`Workflows → Triggers`:** Starter Recipes empty state (`Recover failing CI`, `Review Marketplace plugins`, `Diagnose ArgoCD incidents`, `Morning digest`), auto-mapped provider inputs, `Send test event` dry-run preview (evaluates `match` + `inputs` with zero run creation), auto-derived `Permissions required` summary with 1-click **`Enable trigger`** (atomically creating `Subscription` + `AutomationGrant`), and honest `Pause / Resume` (*"Ignore events missed while paused"* + FinOps badge `Paused by budget guard`).
3. **Zero-form agent setup (`kb_trigger_propose`):** mirrors `kb_mcp_propose_server` ([ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md)) — agents propose a trigger + derived permissions as an `operatorOnly` Proposal Card inline in chat and in Activity Center; `browser-operator` clicks **`Approve & Enable`**. Delegated `kbl_pat_*` or agent self-approval fails closed (`403`).
4. **Activity Async Command Center:** 3-second scan header (`2 need decision · 5 resolved overnight · $1.84`), **`Needs decision`** Evidence Cards (built from `showInSummary` `StepArtifact`s + `@kb-labs/preview` before/after links + `metering-journal` cost, max 1 solid inverse primary CTA), quiet **`Resolved overnight`** + RBAC-filtered **`Campaign`** rollups (`correlationId`), and **`Attention`** strip (paused/exhausted triggers).
5. **Marketplace 1-click sharing (`triggerTemplates?: TriggerTemplate[]`):**
   - Portable declarative metadata shipped inside Marketplace workflow packages (event family, default `match`, input bindings, default `cooldown`/`maxRunsPerWindow`). Contains **zero** `connectionId`, secrets, or active grants.
   - Installing a package **never** auto-enables a trigger; Studio opens the `Bind connection & Enable` card (`Enable` or `Later`).
   - Upgrading an installed workflow package that adds new permissions triggers the **Permission Diff Gate** ([ADR-0064](0064-distributed-execution-plane-and-project-nodes.md)), pausing the trigger (`Permissions updated`) until `browser-operator` clicks `Re-authorize`.

### 5. Explicit Non-Goals

- No second automation engine or separate campaign engine.
- No Kafka or external message broker requirement for baseline cloud deployments.
- No platform-invented "autonomy tiers" overriding user configuration.
- No silent Git-to-DB overwrite of subscriptions or grants.
- No custom Turing-complete rule/expression language beyond declarative `match`, template interpolation, and `builtin:gate`.
- No implicit inheritance of personal `user`-scoped MCP servers or `kbl_pat_*` credentials inside background automations.
- No global exactly-once claim across third-party external APIs (target guarantee is durable at-least-once delivery + single logical run per subscription admission key + idempotent external effects).

### 6. Rollout Plan

| Phase | Scope | Verifying Case Steps |
| --- | --- | --- |
| **Phase 0** | Durable Inbox (event uniqueness + `(eventId, projectId, subscriptionId)` fan-out recovery + `pending → admitted/retry/dead_letter/suppressed/rejected/expired`), atomic webhook acceptance before `202`, minimal `Connection`/`Subscription` runtime, header/`instanceId`/body-hash dedup, durable secret store, `/webhooks/` nginx route, `ExecutionAuthority` + `builtin:shell` deny-by-default containment, `AutomationTriggerKind: 'event'`, atomic `submitAutomation()`, `concurrency.policy`, expected-head Vault push recovery. | `S-440.1–.5`, `S-447.1–.5` |
| **Phase 1** | Full `Connection` management (`/webhooks/v1/{connectionId}`), `Platform App` `events.publish` (`POST /api/v1/events/emit`, reserved-namespace guard), `Subscription` lifecycle (`disable/pause/resume/delete`), operator-confirmed `.kb/triggers/*.yaml` import, loop caps (`cooldownMs`, `maxRunsPerWindow`), storm collapsing (verified with `ops` fixture; real `@kb-labs/ops` emitter lands in Phase 2). | `S-440.7`, `S-442.1–.2`, `S-446.1–.4` |
| **Phase 2** | Internal platform events (`registry-service` outbox + `candidate → stable` CAS promotion, `plugins/ops` incident emitter, meta-events `workflow.run.*` / `workflow.approval.requested` / `metering.budget.threshold_reached`), `A → A` & `A → B → A` loop guards, FinOps `admission.pause`, multi-project `correlationId` fan-out with RBAC-filtered rollups. | `S-441.1–.6`, `S-443.1–.4`, `S-444.1–.5` |
| **Phase 3** | `builtin:wait-event` (pre-arrival, project-scoped correlation, timeout race, restart recovery) and `node-routed` private MCP. | `S-440.6`, `S-442.3–.6` |
| **Phase 4** | Studio Async UX (`Administration → Connections`, `Workflows → Triggers`, `Deliveries`/Replay, `Dry-run`, `kb_trigger_propose`, `Activity` Evidence Cards + Mobile PWA), Marketplace `TriggerTemplate` 1-click install + Permission Diff Gate, Evidence-First Verification & Repro-First Preview packages. | `S-443.5`, `S-445.1–.5`, `S-448.1–.5` |

## Plugin Domain Event Exports and Durable Producer Contracts

First-party and third-party plugins declare cataloged domain events via `ManifestV3.exports.events` and emit them durably through `ctx.api.events.publish()` over trusted host IPC. Legacy best-effort `emit()` remains unchanged for backward compatibility with existing `ManifestV3` plugins that do not declare `exports.events`.

### 1. Declaration and Publication Surface

Each entry in `ManifestV3.exports.events` carries versioned schema metadata, UI presentation metadata, correlation and idempotency field pointers, and sanitized dry-run fixtures:

```ts
// Inside a plugin manifest (ManifestV3)
exports: {
  events: [
    {
      type: 'release.promoted',
      version: '1.0.0',
      schema: {
        type: 'object',
        required: ['packageName', 'version', 'channel', 'integrity'],
        properties: {
          packageName: { type: 'string' },
          version: { type: 'string' },
          channel: { type: 'string', enum: ['stable', 'canary'] },
          integrity: { type: 'string' },
        },
        additionalProperties: false,
      },
      sample: {
        packageName: '@kb-labs/studio',
        version: '1.4.0',
        channel: 'stable',
        integrity: 'sha512-example',
      },
      sampleVariants: {
        stable: { packageName: '@kb-labs/studio', version: '1.4.0', channel: 'stable', integrity: 'sha512-stable' },
        canary: { packageName: '@kb-labs/studio', version: '1.5.0-canary.1', channel: 'canary', integrity: 'sha512-canary' },
      },
      titleKey: 'events.releasePromoted.title',
      descriptionKey: 'events.releasePromoted.description',
      granularity: 'primary', // 'primary' | 'detail'
      correlationKey: 'packageName',
      idempotencyFields: ['packageName', 'version', 'channel'],
      deprecated: false,
    },
  ],
}
```

Plugins publish declared events using the durable SDK call (host computes provenance and validates schema/permissions before returning acceptance):

```ts
await ctx.api.events.publish({
  type: 'release.promoted',
  requestKey: `promote:${operationId}`,
  data: { packageName, version, channel, integrity },
});
```

### 2. Five Non-Negotiable Invariants

1. **Declaration ≠ permission:** declaring an event in `exports.events` only registers its contract in the catalog; publishing still requires an active `events.publish` permission checked live on every IPC call (without restarting workers).
2. **Publication ≠ execution authority:** publishing a domain event proves provenance only; it never selects a workflow directly or grants `AutomationGrant` permissions to subscribers.
3. **Accepted = durable:** `ctx.api.events.publish()` returns accepted only after the normalized event commits to durable storage (`EventInboxStore` on SQLite WAL / Control-Plane DB).
4. **Committed operation keeps a recoverable obligation:** every committed producer mutation retains a durable publication obligation until Inbox persistence is acknowledged, surviving `SIGKILL`, HTTP disconnects, and dropped `IEventBus` wake-up hints.
5. **Causation survives every boundary:** trusted `EventLineage` (`correlationId`, `causationId`, `causationDepth`, ancestor chain) is propagated and enforced by the host across plugins, child workflows, pauses, and restarts — never trusted from plugin payloads.

### 3. Producer Consistency Patterns

- **DB transactional outbox (`@kb-labs/ops`):** when the mutation lives in the same Control-Plane database, write the domain record and outbox obligation in a single database transaction; background relay drains into `EventInboxStore` idempotently.
- **Recoverable operation journal (`@kb-labs/release`):** when the authoritative mutation occurs in an external system (e.g., Verdaccio dist-tags/pointers), record an intent in a durable journal before mutating, verify external state independently via read-back (never trusting a synthetic receipt such as `restored: true`), and emit `release.promoted` / `release.rolled_back` only after confirming the real pointer state. Partial or unconfirmed rollbacks emit **0** `release.rolled_back` events.
- **Independent from Activity:** best-effort Activity feeds (`ADR-0056`) never substitute for durable domain-event delivery; faulting one path must not break or mask obligations in the other.

### 4. Namespace Policy, Provenance, Gates, and Lifecycle

- **Unified reserved namespace policy:** plugins and Platform Apps cannot declare or publish into `marketplace.`, `workflow.`, `metering.`, `system.`, `sys.`, or `internal.`.
- **Exact source binding:** host IPC stamps `source: "plugin:<id>"` (distinct from `source: "app:<id>"` and `source: "conn:<id>"`), `tenantId`, `projectId`, timestamp, and `EventLineage`. Spoofed authority fields in plugin payloads are rejected or ignored.
- **Independent evolution gates:** breaking schema upgrades (`removed required field`, `incompatible type change`, `narrowed enum`, `deleted event`) pause only affected subscriptions inside the **Schema Diff Gate**. When a workflow package upgrade also expands capabilities, the **Permission Diff Gate** surfaces as a separate confirmation inside the same review drawer — confirming one never silently confirms the other. Both require current CAS revision and `browser-operator` authorization in `secured` mode.
- **Producer uninstall/disable lifecycle:** uninstall and disable dialogs call `GET .../dependent-triggers` as a pre-flight warning. After uninstall, active runs finish cleanly, `retry` deliveries transition terminally to `expired` (`reason: "source_unavailable"`), historical records remain immutable and readable, and reinstalls never silently resurrect old grants or paused subscriptions.

### 5. Seven Product UX Design Corrections

1. **Automations block on `PluginSettingsPage`:** plugins declaring `exports.events` render a compact hairline block listing connected triggers and a single `+ Connect workflow` action pointing to `/p/workflows/triggers?source=plugin:<id>&create=1`.
2. **`granularity: 'primary' | 'detail'` grouping:** event pickers display high-level `primary` events first and lower-level `detail` events (e.g., per-package publish) beneath a `Detail events` divider.
3. **Plain language EN/RU on Tier 1–3 screens:** status and suppression reasons read naturally in EN/RU without raw infra jargon; error codes, JSON, and digests live inside expandable `Details` (Tier 4).
4. **Smart Auto-Map pills:** matching event fields and workflow inputs bind automatically into a collapsed summary row with visual tokens, auto-expanding only when a required input remains unmapped.
5. **Dry-run trust cue and `sampleVariants`:** `Send test event` supports named `sampleVariants` (e.g., `stable` / `canary`) and states explicitly *"Preview only — workflow will not run"*; `Replay` confirmation states explicitly that only the selected trigger re-runs (sibling subscriptions never duplicate).
6. **Uninstall pre-flight and honest partial rollback:** dependent triggers are listed before disabling/uninstalling a producer; `Source unavailable` cards offer actionable `Reinstall` / `Delete trigger` paths; unconfirmed or partial rollbacks show per-pointer actual state and emit zero `release.rolled_back` events.
7. **Mobile `390×844` project attribution and accent discipline:** every decision card (`Approval`, `Proposal`, `Needs review`) displays the **project name badge** on `390×844`, `Schema Diff` renders as a single-column inset list with `1px` dividers, and each decision region keeps at most one solid inverse primary CTA.

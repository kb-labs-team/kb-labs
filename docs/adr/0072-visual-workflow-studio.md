# ADR-0072: Visual Workflow Studio — Lossless Authoring, Multi-Job DAGs, Governed Execution, and Packaging

> **Number Reservation Notice:** This ADR reserves **`ADR-0072`** and product cases **`S-450`..`S-459`**. Async Automation reserves **`ADR-0071`** and **`S-440`..`S-448`** post-rebase alongside PRs **`#1103`** and **`#1106`** (on the `async-automation` branch, the Async Automation ADR currently sits at [`0069-asynchronous-event-triggers-and-durable-workflow-delivery.md`](0069-asynchronous-event-triggers-and-durable-workflow-delivery.md) and its studio case at [`S-439`](../qa/scenarios/S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)). All relative links below reference the current filenames in this tree and should be updated during rebase.

- **Status:** Proposed
- **Date:** 2026-12-26
- **Owners:** Platform Architecture, Security, `services/workflow` & Studio UX
- **Related:** [ADR-0050](0050-product-cases-are-the-specification.md), [ADR-0056](0056-activity-and-interactions.md), [ADR-0057](0057-studio-navigation-panels.md), [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0062](0062-studio-and-plugin-internationalization.md), [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](0064-distributed-execution-plane-and-project-nodes.md), [ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md), Async Automation ADR (`ADR-0071` post-rebase; currently [ADR-0069](0069-asynchronous-event-triggers-and-durable-workflow-delivery.md))
- **Cases:** [S-450](../qa/scenarios/S-450-visual-workflow-entry-and-recovery.md), [S-451](../qa/scenarios/S-451-visual-workflow-triggers-and-manual-contract.md), [S-452](../qa/scenarios/S-452-visual-workflow-dataflow-and-pin-data.md), [S-453](../qa/scenarios/S-453-visual-workflow-step-authoring-and-containment.md), [S-454](../qa/scenarios/S-454-visual-workflow-lossless-yaml-and-atomic-save.md), [S-455](../qa/scenarios/S-455-visual-workflow-unified-canvas-and-live-graph.md), [S-456](../qa/scenarios/S-456-visual-workflow-responsive-i18n-and-offline.md), [S-457](../qa/scenarios/S-457-visual-workflow-multijob-dag-and-outputs.md), [S-458](../qa/scenarios/S-458-visual-workflow-ai-coauthoring-and-execution-analysis.md), [S-459](../qa/scenarios/S-459-visual-workflow-marketplace-publish-and-upgrade.md) (all `status: planned`, `release: false`)
- **Preserves Contracts:** [S-422](../qa/scenarios/S-422-mobile-workflow-cron-and-offline-control-plane.md), [S-431](../qa/scenarios/S-431-async-webhook-ingress-and-ci-recovery.md), [S-433](../qa/scenarios/S-433-platform-app-events-and-gitops-incident-remediation.md), [S-437](../qa/scenarios/S-437-trigger-and-connection-lifecycle-and-yaml-import.md), [S-438](../qa/scenarios/S-438-durable-delivery-recovery-dead-letter-and-replay.md), [S-439](../qa/scenarios/S-439-studio-async-ux-trigger-proposals-and-marketplace-templates.md)

## Context

KB Labs is introducing **Visual Workflow Studio** — one unified `reactflow`-based engineering studio for authoring, simulating, observing, debugging, AI-reviewing, and packaging `WorkflowSpec` automations. Git-native YAML remains the single source of truth with zero persisted `(x, y)` coordinates, and `services/workflow` remains the single execution engine.

Architecture review of the flagship blueprint identified **five P0 gaps** where proposed UI interactions assumed contracts that either do not exist yet or behave differently in the current checkout:

1. **Trigger payload semantics mismatch (`dispatcher.ts`, `automations-api.ts`, `expressions.ts`, `worker.ts`):** `Subscription.inputMap` transforms `event.data` into workflow `inputs`, automation admission copies mapped inputs into both `inputs` and `trigger.payload`, and `builtin:gate` restart merges extra context into `trigger.payload`. A blind `trigger.payload` → `trigger.data` alias would silently expose mapped inputs instead of original event data and break existing expressions. (Note: `RunTriggerSchema` in the `async-automation` worktree already includes `'event'`.)
2. **Cross-job step output collisions (`worker.ts`, `schemas.ts`):** the worker aggregates completed step outputs across all jobs into one map keyed by step ID. Two parallel jobs with a step named `build` overwrite each other. Neither `JobSpecSchema` nor `JobRunSchema` declares explicit job outputs.
3. **Non-atomic grant widening during multi-entity save (`gateway/app/src/triggers/routes.ts`):** creating/updating an `AutomationGrant` before the final `Subscription` CAS update allows a concurrent `409` to leave widened permissions active without the matching revision, violating ADR-0069 §4 and `S-439.2`.
4. **Lossy YAML round-trip (`schemas.ts`, `workflow-repository.ts`):** `StepSpecSchema` normalizes `run:` into `uses: builtin:shell`, and `workflow-repository.ts` serializes via `stringifyYaml` while its loader omits fields including workflow-level `outputs`, `target`, and `phases`.
5. **Replay vs edited rerun confusion (`engine.ts`):** current replay restores `snapshot.run` and re-executes the original stored jobs and steps; it cannot run an edited workflow definition with reused checkpoints without a separate contract.

### Quality Bar (Five-Question Invariant)

Every surface — YAML, visual graph, simulation, execution, AI review, and Marketplace packaging — must keep five answers consistent:

1. What definition am I editing?
2. What data will this step receive?
3. What will actually execute?
4. Which permissions will it exercise?
5. What exactly will change when I approve?

## Decision

Execution and automation ownership stay in their existing domains (`services/workflow`, `services/gateway`, `services/marketplace-registry`). This ADR ratifies the **12 architectural pillars** governing Visual Workflow Studio across backend contracts, security boundaries, and Studio UI.

### Ratified Architectural Pillars (1–12)

1. **Three-layer authoring model (`SourceDocument`, `SemanticModel`, `GraphProjection`)** — strict separation between raw bytes, validated semantics, and transient UI projection.
2. **Stable definition identity versus run identity** — logical IDs anchored to workflow/job/step keys, independent of run IDs, array indexes, and job count.
3. **Deterministic two-level DAG layout without persisted geometry** — macro `job:<id>` layered `TB` DAG + micro `step:<jobId>:<stepId>` spine and right-side arc gutter; zero `(x, y)` coordinates in YAML/Git.
4. **Expression namespaces, type resolution, and dependency visibility** — strict separation of `trigger.data.*`, `inputs.*`, `context.*`, job-scoped `steps.<id>.outputs.*`, and explicit `jobs.<id>.outputs.*`.
5. **Manual invocation and external trigger ownership** — `.strict()` schema retained with explicit `manual: false`; external triggers stay in `.kb/crons/*.yml` or Control-Plane `Subscription` / `TriggerTemplate`.
6. **Durable staged persistence and atomic runtime activation** — recoverable staged apply across Git/FS/DB with atomic Control-Plane binding of trusted revision, subscription, and grant.
7. **Pin Data classification, authorization, and retention** — dedicated sanitized sample contract, private by default, encrypted at rest, TTL-enforced, excluded from Git/Marketplace/AI/telemetry.
8. **Side-effect containment and execution capability enforcement** — external writes always `SIMULATED` in `Test this step`; real shell/workspace mutations require verified disposable isolation and explicit authorization.
9. **Immutable run provenance and checkpoint compatibility** — three distinct commands (`Replay original`, `Run again`, `Rerun from here`) with strict DAG-reachability invalidation and provenance headers.
10. **AI proposal integrity and operator approval** — structured semantic patches bound to base document hash and exact final digest, per-node acceptance with dependency validation, live permission recalculation, `403`/`409` fail-closed guards.
11. **Portable package construction and permission-diff enforcement** — reuse and extend `TriggerTemplate` and `TriggerTemplatePermissionDiff`; allow-listed package assembly, full artifact scan, immutable candidate + CAS promotion, disabled install, reauthorization on expansion.
12. **Shared Studio presentation, accessibility, and offline boundaries** — single canvas across `Edit | Dry-run | Live Run`, shared status adapter, authoritative builtin schema catalog, EN/RU parity ([ADR-0062](0062-studio-and-plugin-internationalization.md)), keyboard outline, touch-safe targets, and honest `0`-nodes-online vs offline boundaries ([S-422](../qa/scenarios/S-422-mobile-workflow-cron-and-offline-control-plane.md)).

---

## 1. P0 Contract Rulings

### P0.1. Canonical Expression Namespaces (No Blind Alias)

**Ruling:** Reject the two-minor-cycle `trigger.payload.*` → `trigger.data.*` runtime alias. It is semantically unsafe and conflicts with clean-break guidance.

| Namespace | Exact Semantics |
|---|---|
| `trigger.data.*` | Immutable, policy-approved original event data (`event.data` for event triggers). |
| `inputs.*` | Declared, mapped workflow inputs (from `Subscription.inputMap` or `manual` launch form). |
| `context.*` | Explicit runtime and `builtin:gate` restart context (never merged into `trigger.data` or `trigger.payload`). |
| `steps.<id>.outputs.*` | Outputs of strictly earlier steps in the **same job** only. |
| `jobs.<id>.outputs.*` | Explicitly exported outputs of direct `needs` dependencies only. |
| `env.*` / `secrets.*` | Environment variables and secret presence markers (secret values are never exposed in UI). |

- The public expression contract, runtime (`services/workflow/daemon`), static validator, `Dry-run`, AI generator, and autocomplete must share these exact semantics.
- Migrate existing `trigger.payload.*` consumers deliberately (including `.kb/workflows/task-to-pr.yaml`).
- `RunTriggerSchema` already includes `'event'`; Studio's data-client trigger union (`studio/data-client/src/contracts/workflows.ts`) must be updated to include `'event'` and `'workflow'`.

### P0.2. Job-Scoped Step Outputs and Explicit `jobs.<id>.outputs`

**Ruling:** Fix the worker's global step-output map collision and extend `JobSpecSchema` and `JobRunSchema` with explicit job outputs following the existing workflow-output object convention.

```yaml
jobs:
  build:
    runsOn: sandbox
    steps:
      - id: compile
        name: Compile
        uses: plugin:compiler
    outputs:
      version:
        source: ${{ steps.compile.outputs.version }}

  deploy:
    needs: [build]
    runsOn: sandbox
    steps:
      - id: publish
        name: Publish
        uses: plugin:publisher
        with:
          version: ${{ jobs.build.outputs.version }}
```

Invariants:
- Parallel jobs may reuse step IDs (e.g., `build` or `compile`) without overwriting each other's expression context.
- Reject dependency cycles, missing `needs` targets, duplicate step IDs within a job, undeclared cross-job references, and unresolved required outputs.
- Define skipped, failed, and unavailable output semantics explicitly; never silently coerce unavailable data into an empty string.
- Distinguish artifact handoff edges (`artifacts.produce` → `consume` / `merge`) from control-flow `needs`; flag unmatched `consume` declarations as orphan artifact errors.

### P0.3. Durable Staged Persistence and Atomic Control-Plane Activation

**Ruling:** Replace grant-before-CAS-subscription ordering with a durable staged coordinator and atomic Control-Plane runtime activation.

```text
Validate draft + derive effective permissions
                  ↓
Preflight authorization and all revisions (CAS + RBAC)
                  ↓
Persist recoverable change plan (survives browser close & coordinator restart)
                  ↓
Stage YAML / Git / cron changes
                  ↓
Verify trusted executable revision
                  ↓
Atomically activate subscription + grant + active revision (Control-Plane transaction)
                  ↓
Reconcile and report final per-entity status
```

Invariants:
- An automation executes **only** a consistent combination of trusted workflow revision, trigger configuration, and approved `AutomationGrant`.
- On partial failure, the previously approved combination continues running or affected admissions remain paused. New permissions never become independently effective.
- Retry is idempotent and rechecks authorization and revisions. Any concurrent conflict (`409`) requires explicit reconciliation (`Reload`, `Overwrite`, or `3-way diff`) before retry.
- Rollback uses CAS and never overwrites a subsequent external edit.
- `Unified Save Summary` is strictly the UI view of this server-owned protocol.

### P0.4. Three-Layer Lossless Authoring Model

**Ruling:** Never persist workflows via `stringifyYaml(normalizedObject)` or an incomplete subset loader.

| Layer | Responsibility |
|---|---|
| **`SourceDocument`** | Original bytes, comments (`#`), formatting, quotes, `run:` shorthand, anchors, multiline blocks, and unknown/future fields. |
| **`SemanticModel`** | Validated workflow specification, trigger contract, expression AST, derived permissions, and schema types. |
| **`GraphProjection`** | Deterministic layout geometry, selection, collapse state, overlays, diagnostics, and diff/metric decorations. |

Invariants:
- Only targeted **`SourceDocument`** CST/AST patches persist authoring changes.
- A no-op save produces a **byte-identical** document; editing one scalar leaves unrelated source ranges untouched.
- Unsupported YAML constructs (e.g., complex merge keys or unsafe aliases) are explicitly surfaced and block unsafe visual edits rather than corrupting source.
- On invalid YAML syntax, the last valid graph remains visible, clearly marked **stale and read-only**, so graph actions can never destroy an unfinished text edit.

### P0.5. Immutable Provenance and Three Distinct Execution Commands

**Ruling:** Existing `engine.ts` replay restores `snapshot.run` and cannot silently execute edited definitions. Expose three separate commands:

| Command | Definition Executed | Checkpoint Behavior |
|---|---|---|
| **`Replay original`** | Original immutable execution definition stored on the run | Replays original run provenance |
| **`Run again`** | Current approved definition from the beginning | Fresh run, zero reused checkpoints |
| **`Rerun from here`** | New approved definition starting at a target step/job | Reuses checkpoints **only** when explicitly validated |

Checkpoint reuse requires matching: upstream dependencies, relevant inputs, implementation/plugin versions, artifact integrity hashes, execution scope, and current authorization. Affected descendants are invalidated via DAG reachability; independent completed branches remain reusable only when their checkpoints stay valid. Expired approvals, stale secrets, and previously granted authority are **never** reused implicitly.

---

## 2. Binding Decisions on Open Questions

| # | Question | Binding Decision |
|---|---|---|
| **1** | Canonical payload path | **`trigger.data.*`** for immutable event data; `inputs.*` for mapped workflow inputs; `context.*` for explicit runtime/restart context. Deliberate migration; no blind alias. |
| **2** | `WorkflowTriggerSchema` strictness | **Keep `.strict()` and allow explicit `manual: false`.** Reject `on: {}`. Preserve existing omitted-`on` default where supported. Enforce manual-run eligibility server-side. Structural YAML validity must never depend on live subscription lookups. A definition with no active invocation source saves as inactive and displays **`No active triggers`**. |
| **3** | Multi-entity save atomicity | **Durable staged apply across stores, atomic runtime activation inside the Control Plane**, binding active workflow revision, subscription, and grant together. |
| **4** | `Pin Data` storage & redaction | **Encrypted, private-by-default ephemeral samples.** Default TTL is **session**, with explicit `24h` or `7d` persistence options and separately authorized project sharing. Mandatory server-side sanitization before browser delivery. |
| **5** | `Test this step` side effects | **External writes are always `SIMULATED` in both `local` and `secured` modes.** Real `builtin:shell` and workspace mutations are permitted only in verified disposable isolation with explicit authorization. |
| **6** | Multi-job DAG & AI priority | **Design both in Wave 0.** Move functional multi-job editing into **Waves 0–1** before calling the editor flagship-ready. Ship a proposal-only AI experience early (once source patching works), with full governed visual diff after patch and permission contracts stabilize. |

---

## 3. Security & Governance Contracts

### 3.1. `Pin Data` Sanitized Sample Contract

A simple regex deny-list is defense-in-depth, not a guarantee. Replace assumed `connections:read` access with a dedicated **sanitized sample contract**:

| Area | Mandatory Guardrail |
|---|---|
| **Collection** | Explicit source authorization for both delivery samples and step-output samples. |
| **Redaction** | Server-side schema allow-list, mandatory PII policy, secret pattern detection, and recursive nested-value / array / free-text handling. |
| **Representation** | Redacted sentinels (`[REDACTED · secret]`, `[REDACTED · pii]`) carrying original type metadata, excluded from executable runtime values. |
| **Storage** | Tenant-, project-, owner-, and source-scoped; encrypted at rest (including local persistence). |
| **Sharing** | Private by default; project sharing requires a separate permission and explicit user action. |
| **Expiry** | TTL enforced on every read (session default; explicit `24h` / `7d`), physical cleanup, and immediate deletion (`Unpin`). |
| **Revocation** | Recheck access immediately after role, membership, or connection changes. |
| **Exposure** | Excluded from Git YAML, Marketplace packages, `TriggerTemplate` exports, logs, telemetry, browser persistence, and AI context by default. |
| **Limits** | Bounded payload bytes (`≤ 256 KB`), nesting depth (`≤ 12`), field count, and parsing cost; truncation explicitly flagged. |
| **Drift** | Fingerprint source contract, plugin version, and relevant config; surface `Pin stale` with exact delta. |

When safe extraction is impossible, fall back to synthetic provider fixtures (`Fixture sample`). A sample supplies **observed structure** only — it never promotes an undeclared plugin output into a guaranteed schema.

### 3.2. `Test this step` Containment Boundary

Preserve existing autonomous shell checks in `services/workflow/daemon/src/worker.ts` and enforce containment at the execution boundary:

| Step Category | `Test this step` Behavior |
|---|---|
| Pure transformations | Execute with bounded CPU/memory/time resources. |
| Read-only integrations | Explicitly authorized, constrained reads only. |
| External mutations | **`SIMULATED` in both `local` and `secured` modes** — zero real dispatch. |
| `builtin:shell` / `workspace-patch` | `SIMULATED` by default; real execution requires **verified disposable sandbox** + explicit authorization. |
| Unknown capability | Block execution or simulate. |
| Agent / nested workflow | Recursively enforce the exact same restrictions. |
| `approval` / `wait-event` | Synthetic decision or synthetic event — no real approval record or durable wait registration. |

Verified disposable isolation excludes host mounts, inherited secrets, unrestricted network access, Control-Plane credentials, container sockets, and persistent workspace changes, with enforced resource limits and cleanup. **`runsOn: sandbox` as a YAML label alone is insufficient** — if the runner cannot attest containment, the action is disabled.

`Dry-run` produces zero real runs, external writes, durable waits, approvals, or admission events. When a branch depends on unavailable output, render **`Unknown`** rather than a misleading predicted path.

### 3.3. AI Co-Authoring Proposal Lifecycle

Extend the existing `trigger-propose.ts` / `proposals.ts` lifecycle to workflow patches. Visual Graph Diff (`added` / `modified` / `removed` nodes and field-level `Before / After`) is governed by eight invariants:

1. Proposal bound to project, source revision, and base `SourceDocument` hash.
2. Structured semantic patches applied through the same three-layer authoring model as manual edits.
3. Per-node acceptance (`Accept`, `Tweak`, `Reject`) with live dependency validation (accepting a node while rejecting a required dependency blocks apply).
4. Effective permission delta (`AutomationGrant` Permission Diff) recalculated after every `Accept`, `Reject`, or `Tweak`.
5. Human approval bound to the **exact final proposal digest**.
6. Any material modification (`Tweak` after permission review) invalidates prior approval and requires fresh approval.
7. `403` for delegated (`kbl_pat_*`, `kbl_app_*`) or agent self-approval; `409` for stale proposals or double-approval conflicts.
8. Idempotent application and durable audit history.

**Accepting an AI change modifies the draft only.** Saving the definition, approving permissions, and enabling automation remain separate explicit effects. Webhook bodies, logs, Marketplace descriptions, and pinned outputs are treated strictly as **untrusted data** whenever passed to an agent.

### 3.4. Marketplace `TriggerTemplate` Packaging & `PermissionDiff`

Reuse and extend existing `TriggerTemplate` and `TriggerTemplatePermissionDiff` contracts in `services/marketplace-registry/contracts/src/types.ts`:

- Derive **effective capabilities** (not only declared `requiredPermissions`) from workflow steps, nested workflow calls, job hooks, shell allow-lists, MCP tool bindings, and secret requirements. Flag declared-vs-derived mismatches.
- Assemble a **fresh, allow-listed distributable package** separate from the editable source document (stripping secrets, `connectionId`, `grantId`, webhook URLs, `Pin Data`, local absolute paths, and forcing `enabled: false`).
- Scan the **entire** assembled package (YAML, scripts, comments, README, metadata, embedded files). Fail closed if sanitization cannot guarantee portability.
- Publish an **immutable candidate**; `stable` channel promotion preserves ADR-0069 integrity and channel-revision CAS checks (stale promotions rejected).
- Installations start **disabled**. Upgrades that expand effective capabilities pause existing triggers with `Permissions updated` until `browser-operator` re-authorizes.
- One click opens the publication review; the explicit final action publishes exactly the reviewed artifact digest.

---

## 4. Studio UX, Visual Grammar, and Authoring Refinements

### 4.1. Four-Question Canvas Header & Provenance

```text
Project / Workflows / pr-review.yaml        Draft · 3 changes

[ Edit | Dry-run | Live Run ]    Source: master @ a81c92e    [Save]
```

Answers immediately: (1) which file/project, (2) draft state vs saved revision, (3) current mode, (4) exact source revision (`Source: master @ <sha>`). When inspecting a historical run, display its immutable execution revision; when the draft diverges, offer **`Compare with run`** and never overlay historical success states onto modified steps without explicit historical labeling.

### 4.2. Separated Graph Layers

| Layer | Default Behavior |
|---|---|
| Control flow (`needs`, `steps[]`, `Gate` arcs) | Always visible |
| Data dependencies (`${{ ... }}`) | Highlighted on selected node & inspector focus |
| Artifacts (`produce` → `consume` / `merge`) | Explicit toggle overlay |
| Trust boundaries (`local`, `sandbox`, `kb-node`) | Persistent compact indicators |
| Performance and cost | Optional `Live Run` overlay |
| AI changes | Dedicated review mode |

Selecting a field in the inspector traces its producer, intermediate mapping, and consumers.

### 4.3. Stable Logical Identities & Deterministic Layout

- Logical node IDs derive from workflow, job, and step keys — independent of run IDs, step indexes, and job count (introducing a second job preserves existing step identities).
- Anonymous legacy steps receive editor-local identity until referenced by an expression, which requires assigning an explicit semantic ID.
- Pin the layout algorithm version, node dimensions, spacing, and tie-breaking rules (source declaration order, deterministic secondary tie-breaker). Translated labels and live metrics never shift geometry.
- **Zero `(x, y)` coordinates in YAML/Git.** Pan, zoom, collapse, and selection belong strictly to per-user UI preferences.
- Distinguish jobs **eligible to run concurrently** from jobs **actually running concurrently** (respecting scheduler limits, concurrency groups, and worker availability).

### 4.4. Honest Parallel DAG Heatmap

In `Live Run` metrics mode, avoid misleading naive percentages on parallel DAGs. Separate:
- Wall-clock execution time vs aggregate compute time.
- Queue/dependency waiting vs human approval/event waiting.
- Critical-path contribution.
- Attributable cost vs unavailable cost — render unmeasured steps as **`N/A`** (unavailable), **never `$0.00`**.
- Require comparable historical samples and a minimum sample count before flagging percentile anomalies.
- Keep the heatmap strictly monochrome (`p0–p90`); reserve semantic warning/error tints strictly for `> p90` outliers and anomalies.

### 4.5. Domain-Owned Federated Studio Plugin (`services/workflow/studio`), Status Adapter & Builtin Catalog

- **Domain ownership (clean break — no workflow logic inside `studio/app`):** `services/workflow` owns ALL workflow domain contracts, status presentation metadata, builtin step schemas (`@kb-labs/workflow-constants` + `@kb-labs/workflow-contracts`), authoring engine (`@kb-labs/workflow-engine`), and Studio UI pages/panels inside a dedicated federated remote package **`services/workflow/studio`** (`workflowPlugin`, built via `createStudioRemoteConfig` from `@kb-labs/sdk/studio-build`, mirroring `plugins/agents`, `plugins/ops`, `plugins/release`, etc.).
- **Zero duplicate workflow types in `studio/data-client`:** New Visual Workflow Studio surfaces are built exclusively in `services/workflow/studio` consuming `@kb-labs/workflow-contracts` and `@kb-labs/sdk` / `@kb-labs/studio-ui-kit` (never `studio/app` internals). Legacy hardcoded pages under `studio/app/src/modules/workflow/` and hand-rolled workflow contract copies in `studio/data-client/src/contracts/workflows.ts` are migrated into `services/workflow/studio` and removed rather than extended.

Eliminate duplicated status maps and invented output field names across Studio and `services/workflow`:

- **Status presentation adapter (single source of truth):**
  - `running` → `var(--link)` (fixes legacy `StepNode.tsx` `var(--warning)` mismatch).
  - `waiting_approval` → `var(--info)`.
  - `waiting_child` with `metadata.waitReason === 'wait-event'` → distinct **`waiting_event`** presentation (`var(--warning)`), never conflated with generic child-workflow waits.
  - `success` → `var(--success)`, `failed` → `var(--error)`, `skipped` / `cancelled` → dashed neutral.
- **Authoritative builtin schema catalog** derived directly from `@kb-labs/workflow-contracts` and `services/workflow/steps/src/*`:
  - `GateOutput`: `decisionValue`, `action`, iteration details.
  - `WaitEventOutput`: `matched`, `timedOut`, `payload`, and related metadata.
  - **`correlationKey` is mandatory for `builtin:wait-event` authoring** — absence is a blocking validation error (not merely a warning).
- Update `studio/data-client/src/contracts/workflows.ts` trigger union to include `'event'` and `'workflow'`.

### 4.6. Quiet Studio Hierarchy, Accessibility, and C1–C4 Motion Grammar

- **Plain-language primary surfaces** (infrastructure jargon lives behind `Advanced` details per ADR-0069 §4): **`Permissions required`**, **`Review changes`**, **`Waiting for approval`**, **`Changes pending`**, **`Retry failed changes`**.
- **EN / RU parity ([ADR-0062](0062-studio-and-plugin-internationalization.md)):** localized UI chrome; technical IDs, `uses`, `${{ ... }}`, and cron stay monospace English.
- **Touch & keyboard accessibility:** edge insertion handles exceed `20×20px` interactive hit area on touch devices; provide a keyboard-accessible structured outline with equivalent authoring and navigation actions alongside the canvas (`↑ ↓ ← →`, `Enter`, `Space`, `Esc`, `⌘K`, `⌘Z`/`⌘⇧Z`, `⌘\`, `⌘Enter`, `⌘⇧L`).
- **C1–C4 & `workflow-live-graph` visual/motion grammar:**
  - Calm dot grid (`BackgroundVariant.Dots`, `gap={24}`, `size={1}`) on `--bg-primary`.
  - Idle `Edit` state: 100% monochrome (`--bg-secondary`, `1px solid --border-primary`), zero animations; hover-isolation dims unrelated nodes to `opacity: 0.25–0.28` (`140ms --ease-out`).
  - Card micro-anatomy: `2.5–3px` `nodeAccentBar`, mono kind label, 1-line title, 1-line sublabel, edge pill labels, dashed phase/trust boundary frames.
  - `BorderBeam` (`conic-gradient` + `mask-composite: exclude`, `1.5px`) strictly on `running` (`--link`, `4s`), `waiting_approval` (`--info`, `6s`), `waiting_event` (`--warning`, `6s`) — max 1–2 simultaneous.
  - Restrained `<animateMotion>` edge pulse (`r: 3.5–4`, no neon bloom) strictly in `Dry-run` (single pass) and `Live Run` (active edge: `--link` forward, `--warning` `restartFrom`).
  - **`prefers-reduced-motion: reduce`:** disables all pulses and `BorderBeam` rotation; retains static `1.5px` semantic border, background tint, and localized text status.
  - Max **1** solid inverse primary CTA per screen/decision card; zero hardcoded hex glows.

---

## 5. Revised 5-Wave Delivery Plan

Multi-job DAG editing moves forward into **Waves 0–1** to avoid retrofitting graph identity and cross-job semantics onto a single-job editor.

| Wave | Deliverable | Exit Gate |
|---|---|---|
| **Wave 0 — Contracts** | Ratify `ADR-0072` and `S-450..S-459`; canonicalize `trigger.data.*` / `inputs.*` / `context.*` (migrate `trigger.payload.*`); `JobSpecSchema` / `JobRunSchema` `outputs` & worker job-scoped outputs; `manual: false` `.strict()`; three-layer `SourceDocument`/`SemanticModel`/`GraphProjection` model; durable staged activation protocol; shared status adapter & builtin schema catalog; graph identity & layout contract; `Pin Data` sanitized sample contract. | Failing contract tests establish expected behavior (`S-451`, `S-452` security, `S-454`, `S-457`). |
| **Wave 1 — Authoring** | Graph/`Split YAML` editor with `SourceDocument` patching, **multi-job DAG foundations** (collapsible `job:<id>`, `needs`, job outputs, cycle/orphan checks), `N:1` trigger editing, validation, `Undo/Redo`, `Unified Save Summary` backed by staged activation, accessible keyboard outline, early proposal-only AI prototype (once source patching works). | Real Git round-trip, fault-injected staged recovery, and multi-job structural tests pass (`S-450` core, `S-451`, `S-453` core, `S-454`, `S-457` core). |
| **Wave 2 — Execution** | Multi-job editor completion (artifacts overlay, hooks, drill-in), engine-backed `Dry-run` (with `Unknown` paths), secure `Pin Data` (redaction, private/TTL, drift), isolated `Test this step` with containment enforcement (`SIMULATED` external writes), unified `Live Run` graph with C1–C4 grammar, responsive & `0`-nodes-online polish. | Execution parity, containment, redaction, and responsive/offline tests pass (`S-452`, `S-453`, `S-455`, `S-456`, `S-457`). |
| **Wave 3 — Intelligence** | Full governed AI Visual Graph Diff (`Accept`/`Tweak`/`Reject`, digest-bound approval, `403`/`409`), checkpoint-aware `Rerun from here` (vs `Replay original` / `Run again`), critical-path & honest `metering-journal` cost/latency heatmap (`N/A` unmeasured). | Proposal authorization, replay/checkpoint integrity, and parallel timing tests pass (`S-450` full, `S-458`). |
| **Wave 4 — Distribution** | Allow-listed Marketplace packaging, full package scan, immutable candidate + CAS promotion, disabled install, declared-vs-derived `PermissionDiff` reauthorization gate, and full author-to-publish-to-install journey verification. | Full publish → scan → install → upgrade reauthorization journey passes (`S-459`). |

## Consequences

- **Positive:**
  - Single engine (`services/workflow`) and clean Git-native YAML (zero `(x, y)` noise, surgical diffs).
  - Eliminates silent data bugs (`trigger.payload` aliasing, cross-job output collision) and governance hazards (grant widened before CAS update, uncontained step testing, leaky Pin Data, unverified AI/Marketplace changes) **before** implementation.
  - Multi-job DAGs work natively without a later redesign.
- **Trade-offs & Costs:**
  - Wave 0 carries heavier upfront contract engineering (three-layer source patching, durable staged activation, checkpoint compatibility matrix, sanitized sample store) than a naive `stringifyYaml` editor.
  - Clean-break migration of `trigger.payload.*` requires updating existing workflow files (e.g., `.kb/workflows/task-to-pr.yaml`) explicitly.
  - External writes cannot run live inside `Test this step`; authors verify them through full audited runs.
- **Security Impact:** Strictly stronger fail-closed posture across `Pin Data`, `Test this step`, `Unified Save Summary`, AI proposals, and Marketplace publication. Security criteria in `S-452`, `S-458`, and `S-459` are promoted to **P0 acceptance gates**.

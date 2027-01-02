# Product decisions log

## 2027-01-02

### Official plugin tiers (`Core 4` default bundle vs `Official 3` Marketplace add-ons) and `@kb-labs/commit` demotion

- **Core 4 out-of-the-box default bundle (`agents`, `workflow-studio`, `analytics`, `mind`):** Pre-installed default profiles target capabilities useful on 100% of repositories across any language stack without Day-1 configuration noise or blowing past the 32-tool direct MCP budget (`S-374`). `@kb-labs/agents`, `@kb-labs/workflow-studio`, and `@kb-labs/analytics` (`platform.requires: []` over built-in SQLite telemetry) work immediately with zero API keys; `@kb-labs/mind` ships in the Core 4 bundle using built-in SQLite vector storage and surfaces an explicit embeddings-provider setup prompt when no embeddings credentials are configured.
- **Official 1-click Marketplace add-ons (`quality`, `release`, `ops`):** Maintained and signed in the official KB Labs Marketplace Registry (`platform-release.jsonc`), but excluded from default Day-1 laptop bundles so unconfigured screens, SSH daemons, or 30+ release MCP tools do not clutter fresh workspaces. `@kb-labs/quality` serves as the zero-API-key flagship showcase for 1-click Marketplace installation (`S-475`), `@kb-labs/release` covers structured Release Train workflows, and `@kb-labs/ops` covers Linux VPS/container/backup SSH monitoring.
- **Demote `@kb-labs/commit` from default bundles and front-door positioning:** Connected coding agents (`Claude Code`, `Codex`, `@kb-labs/agents`) author commits with full task-intent context rather than raw `git diff` alone. `@kb-labs/commit` is removed from default onboarding positioning and documentation tutorials while retaining package compatibility for existing Marketplace QA fixtures (`S-010`, `S-123`, `S-182`, `S-350`) until those fixtures migrate to `@kb-labs/quality`.

Cases: S-348, S-374, S-409, S-475.

### Case-First documentation truth (`doc_targets`), JTBD design system, compiled snippets, and `Stable` / `Beta` maturity

- **Product cases (`docs/qa/scenarios/`) are the sole upstream truth for user documentation (`ADR-0050`, `S-477.7`):** Scenarios declare their user-facing documentation projections via `doc_targets` frontmatter (canonical `sites/web/apps/docs` `<tab>/<page>` slugs and/or top-level published `(plugins|adapters)/<name>/README.md` or `docs/<path>.md` targets, or `[]` / `scope: internal` for internal invariants; `doc_targets` is forbidden on `status: historical` tombstones). To prevent GitHub Merge Queue collisions across concurrent PRs, documentation case synchronization records sorted per-pair step digests (`"<docTarget>::<caseId>": "<digest>"`) in `sites/web/apps/docs/generated/doc-case-ledger.json` rather than combined per-page frontmatter hashes.
- **Stage-1 TDD non-deadlocking via `planned_steps`:** Active scenarios (`status: active`) support optional `planned_steps: [S-###.n]` in frontmatter for newly drafted Stage-1 TDD steps not yet implemented; planned steps are excluded from `validateReleaseCaseClaims` and `doc-case-ledger.json` digests until implementation completes and removes `planned_steps`.
- **Two onboarding modalities and `Stable` vs `Beta` maturity:** Documentation retires the `"Wave 1: Solo"` ceiling. `Solo` and `Build` lead with an honest zero-API-key Agentic-First loop (~3–5 min cold install; explicit separation between external 1-click MCP clients `S-413` and local-only Studio CLI runners `S-492` `codex`/`claude`/`agy`) paired with inspectable code contracts. `Deploy` (`Team & Enterprise`) uses deterministic Manual-First operator runbooks split into `maturity: "stable"` Foundation (single-server Team `secured` mode, built-in RBAC, `kbl_pat_*`, `kbl_app_*`, Day-2 upgrade/recovery) and `maturity: "beta"` independent scale-out axes (external OIDC/Proxy SSO & Audit, `kb-host-agent` Node Fleet, external MongoDB/Redis/Qdrant/S3 storage, and hierarchical Quotas & Budgets).
- **Zero-hallucination shared TypeScript snippets (`tsc --noEmit`):** Multi-line TypeScript SDK examples live in `sites/web/apps/docs/snippets/**/*.ts`, compile against `@kb-labs/sdk*` and `@kb-labs/platform-client` via `tsc --noEmit`, and expand into both EN and RU MDX pages, raw `.md` routes, and Docs MCP (`get_doc` with `section` filtering and `32,000`-char ceiling) via `<CodeSnippet src="..." />`.

Cases: S-477.7, S-413, S-492. See [ADR-0050](../adr/0050-product-cases-are-the-specification.md) and [ADR-0069](../adr/0069-documentation-architecture-solo-first.md).

## 2027-01-01

### Host-owned 1-click external CLI MCP connect and shared/isolated token scopes (`S-413.2`, `S-413.8`)

- **Host-owned local CLI MCP connect (no plugin shell exec):** Studio's shared `ExternalMcpConnectPanel` (`/account/connections?tab=connect` and `/admin/platform/mcp?tab=connect`) exposes 1-click connect/update/disconnect for detected local CLI clients (`claude`, `codex`, `gemini`, `agy`) backed strictly by Host routes `/api/v1/platform/mcp/clients`, `/clients/install`, and `/clients/remove`. Passive `GET` inspection spawns zero subprocesses; mutations require explicit Studio confirmation previewing the exact CLI command, config path, and env-var-only guarantee, then execute exact vendor `argv` with `shell: false`, minimal clean env (no `KB_*`/secrets), and server-computed URL/slot/env-var. Secured mode, forwarding headers, non-loopback hosts, cross-origin writes, and delegated/machine principals fail closed with `403 KB_AUTH_FORBIDDEN`. Cursor remains snippet-only.
- **Deterministic multi-project slots, rename resilience & honest statuses:** Each project maps to a deterministic slot `kb-labs-<slug>-<hash8>` (≤ 48 chars), while discovery also matches immutable `kb-labs-*-<hash8>` slots so renaming a project never orphans or duplicates its registration. Reconfiguring previews both remove and add commands, fails explicitly on remove errors, and attempts rollback to the previous registration if the replacement add fails. Statuses stay honest (`not_installed`, `not_configured`, `configured_drift` on URL or env-var-reference mismatch, `configured_needs_token` when the expected env var is absent from Host env, `configured`) without claiming a live handshake. AGY's `configPathHint` aligns to `~/.gemini/config/mcp_config.json`, and Claude/Gemini CLI commands align on `--scope user`.
- **Shared default vs optional isolated token env var:** `ExternalMcpConnectPanel` defaults to shared `KB_MCP_TOKEN` (`allowedProjectIds: null`, reloading `/auth/token-profiles` without `projectId`) and supports an optional project-isolated mode emitting immutable `KB_MCP_TOKEN_<HASH8>` (`allowedProjectIds: [projectId]`, reloading `/auth/token-profiles?projectId=<id>`). Secrets are revealed once and never written to CLI configs or browser storage.

Cases: S-413.1, S-413.2, S-413.8. See [ADR-0067](../adr/0067-platform-owned-mcp-registry-and-proposals.md).

### Unified external runner event normalization and honest subagent cards (`S-413.7`)

- **Normalize thinking, tools, MCP calls, and subagents across all local CLI runners:** `BaseCliAgentRunner` supports multi-event NDJSON lines, top-level `toolCallId` correlation, cross-chunk secret redaction across thinking/tool/subagent payloads, and bounded payload sizes. `agy`, `codex` (both headless `exec --json` and interactive App Server), and `claude` map their native thinking, tool, file-change, web, plan, MCP, and subagent lifecycle events into the single `AgentEvent` contract consumed by `TurnAssembler` (`subtask:start`/`subtask:end` → `SubAgentStep`, with streamed text slots closed cleanly before interleaved tools/subagents).
- **Uniform Tool UI/UX and zero dead inspector links for external subagents:** Studio normalizes vendor tool families (`read_file`/`Read`, `write_file`/`Write`, `edit_file`/`Edit`/`file_change`, `list_dir`/`LS`, `find_by_name`/`Glob`, `search_web`/`web_search`/`WebSearch`, `read_url_content`/`WebFetch`, `browser_*`, and `mcp.<server>.<tool>`) onto the same icons, EN/RU labels, exploration clustering, and active `ThinkingRow` verbs as Native. External CLI subagents set `SubAgentStep.external: true` so `SwarmCard` hides the dead native `Inspect run →` action while still surfacing live status in `SwarmCard` and `ComposerDock`.

Cases: S-413.7. See [ADR-0075](../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md).

### Agents real Auto mode, session-scoped approvals, direct-argv safety, and user-scoped grants (`S-369`, `S-413`)

- **Real Auto mode without silent mutable-code execution on unsandboxed hosts:** In `Auto`, reads, ordinary non-sensitive workspace writes, and direct-argv (`shell: false`) bounded read-only shell commands proceed deterministically with zero LLM call. Bounded local dev/test/build commands require an explicit one-click session trust decision (`approve_session_dev_commands`) on first use in a chat (honestly stating that repository code runs without network isolation); once granted, subsequent bounded dev commands execute via direct argv when `assess_tool_risk` returns `low` (or without calling a Native LLM on `Codex Auto` when unconfigured), and invalidate immediately if the agent modifies a build/test manifest. High risk always overrides session trust. Uncertain/invalid/unavailable risk assessments escalate to explicit confirmation in interactive chats and fail closed in headless mode.
- **Session-scoped approvals in Ask (`agent_session_approvals`):** Exact bounded read-only commands offer `Allow once`, `This chat`, and `This project`; exact bounded dev/test commands offer `Allow once` and `This chat` (never `This project`); ordinary non-sensitive workspace writes offer `Allow once` and `Accept edits in chat` (`approve_session_edits`), preserving fresh confirmation for sensitive paths (`.git/**`, `.kb/**`, `.github/workflows/**`, `.env*` excluding `.env.example`/`.env.sample`), plugin source batches (`S-369.17`), shell commands, and MCP calls. Keyboard shortcut `Y` remains strictly one-shot; `Escape` never rejects.
- **Strict direct-argv execution and multi-user isolation:** Auto-cleared and saved commands bypass `shell: true` via explicit `{ executable, args }` segments, disable `git` external helpers (`--no-pager`, `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `diff.external=`, `--no-ext-diff`, `--no-textconv`), and canonicalize every path operand with `realpathSync` (catching symlinked ancestor dirs). Project grants (`tool_approvals` v2) and session grants (`agent_session_approvals`) bind to trusted `userId` (legacy ownerless records ignored fail-closed), verify `receipt.actorId === expectedActorId` in secured mode before persisting any grant, enforce explicit RBAC in `manifest.ts`, never copy on `branch`, and never apply to delegated/automation principals.
- **Codex Auto parity in Studio, headless preserved:** Studio interactive Codex supports both `ask` and `auto` via `codex-interactive.ts` (preserving `S-369.3` usage accounting when Native small tier is configured); headless `kb agent run --backend=codex --tool-policy=auto` continues to fail closed with `KB_AUTH_FORBIDDEN`.
- **Three-mode Tool access in Studio (`Ask | Auto | Full`):** Studio's `Tool access` control exposes only the three switchable approval policies (`Ask`, `Auto`, `Full access`) and does not mix an irreversible session-lock profile (`Read-only`) into the same segmented control. `accessProfileId: 'read-only'` remains authoritative in `ToolAuthority`, CLI, subagents, and RBAC; opening an already read-only thread renders a locked `Read-only` indicator (`readOnlyLocked`).

Cases: S-369, S-413. See [ADR-0058](../adr/0058-agent-execution-policy.md).

### Platform-owned hierarchical adapter quotas, budgets, and alerts (`ADR-0076`, `S-499`–`S-504`)

- **Platform owns quotas and accounting across all 10 governed resource surfaces:** `llm`, `embeddings`, `vectorStore`, `storage`, `runtime.fs`, `documentDatabase`, `kvStore`, `notifier`, `eventBus`, and `cache` are metered and enforced inside KB Labs (`QuotaGovernanceEngine` + `plugin-runtime` wrappers + stateless adapter accounting capabilities). Adapters stay policy-blind and tenant-blind; `logger`, `audit`, `auth`, `config`, and `policy` are permanently exempt.
- **Mode-honest defaults:** `local` mode ships unlimited with zero setup and calm empty UI while offering opt-in personal guardrails. `secured` mode enforces a tightening-only shared-pool hierarchy (`installation ∩ tenant ∩ project ∩ subject`), retires legacy hidden `$25`/`$50` daily traps, and provides presets (`Monitor only`, `Balanced Team`, `Strict Sandbox`) with diff preview and monotonic `policyRevision` undo.
- **Exact `bigint` `femto_usd`→`nano_usd` financial ledger with 3-commit fencing:** Every billable AI call uses three short `<1ms` transactions (`tx1` `reserved` → `ResourceBroker` permit wait → `tx_dispatch` `dispatched` before socket open → `tx2` settlement + outbox) with `ownerEpoch`/`activeAttemptEpoch` late-packet fencing, `90d` receipt-based `adjusted` CAS, disjoint token accounting, OpenAI SDK `maxRetries: 0`, and fail-closed unknown pricing.
- **Principal attribution parity:** `BillingContext` propagates across execution planes; `kbl_app_*` Platform App Gateway routes use a method-exact allowlist and atomic `initialQuotas` rollback on `POST /auth/apps` (`quotaSummary` on `GET /auth/apps`); `kbl_pat_*` remains denied on `/api/v1/llm/chat/completions`; `/api/v1/internal/adapter-call` fails closed on `executionRequestId`.
- **SDK, Agents, Studio Hub & Spokes, and CLI parity:** `@kb-labs/sdk` exposes `isQuotaExceededError` and `useQuotas()`; `@kb-labs/agents` adds `onApproachingQuota`, `onQuotaExceeded`, `onStop` 3rd `meta`, `'quota_exceeded'` checkpoint pause/resume, storage-full safe terminal completion, and chat quota UX (`QuotaComposerPill`, `QuotaRecoveryCard`, `StorageCleanupDrawer`); Studio delivers `/admin/platform/quotas`, `/projects/:projectId/access?tab=quotas`, `/account/quotas` (linked under `Settings → Account` in `secured` mode), and Platform Apps/Adapters/People spokes alongside CLI `kb quotas`.
- **Post-Release-1 seam (`S-504`):** `IQuotaEntitlementProvider`, `WalletAuthority`, and transactional `quota_metering_outbox` projections into `ExecutionMeteringJournal` remain `status: planned` / `release: false` / `scope: post-r1` for SaaS PAYG and distributed `kb-node` billing.

See [ADR-0076](../adr/0076-hierarchical-adapter-quotas-budgets-and-metering.md). Cases: S-499, S-500, S-501, S-502, S-503, S-504.

### Configurable model and embedding pricing catalog (`ADR-0076` Rev 11, `S-505`)

- **One authoritative pricing decision across all execution planes:** Precedence is strictly `override > config > trusted provider costUsd > builtin > fallback_max > unknown`. Admin overrides (paid or explicit free) supersede provider-reported `costUsd`; original provider observations remain preserved as `reportedProviderCostFemto`.
- **Provider-aware identity and revision-validated admission:** Tariff keys are `(installationId, resource, providerKey, modelPattern)` with `'*'` global fallback. `tx1` verifies `pricingDecision.catalogRevision` against `pricing:${installationId}` in `quota_policy_revisions` (retrying on `409 KB_QUOTA_PRICING_REVISION_CONFLICT`) and pins an immutable `PricingDecision` onto `QuotaReservationRecord` and `QuotaUsageReceiptRecord`.
- **Explicit free vs exhausted monetary budget:** Explicitly free models (`isFree: true`, `0n` hold) pass exhausted `ai.cost_nano_usd` ceilings while `llm.tokens`, `llm.rpm`, and `per_call` limits continue to enforce independently.
- **Disjoint 6-bucket accounting and truthful SSE streaming:** One shared normalizer handles `input`, `cachedInput`, `cacheWrite5m`, `cacheWrite1h`, `output`, and `reasoningOutput` across Gateway, REST, Plugin Runtime, and Host IPC. Gateway SSE streaming consumes terminal `onUsage` tokens for `verified` settlement (and emits OpenAI `usage` chunks when requested) and marks streams lacking terminal usage `pending_reconciliation` instead of charging UTF-8 byte counts as tokens.
- **Dedicated installation authority and scoped observations:** Pricing mutations require `requireInstallationOperator` on multi-tenant hosts and human `platform-settings:write` + CSRF on single-tenant hosts (`project-admin`, `developer`, `viewer`, `kbl_pat_*`, and `kbl_app_*` denied `403` + audited). Effective read access (`GET /api/v1/quotas/pricing/effective`) stays open to authenticated users, while `quota_unpriced_observations` remains strictly `tenantId`-scoped.
- **Distinct reset semantics over `platform.core.pricing`:** Config seeds import from `platform.core.pricing` (legacy fallback `platform.pricing`) without overwriting overrides or `restore_builtin_tombstone` records; mutations use `If-Match` / `expectedRevision` CAS (`412`) and never reprice historical receipts (fenced receipt corrections preserve original `pricingDecision`).

Cases: S-505 (reconciles S-500.2).

## 2026-12-31

### Wave 2 EventBus coalescing, workflow artifact storage, and `doc_logs` index hygiene (`S-481`)

- **Coalesce and bound `CacheEventBusAdapter` without adding a daemon SSE protocol:** One coordinator per topic fetches once from the minimum active subscriber cursor, parses once, fans out independently with per-subscriber delivery serialization, backs off when idle (`pollIntervalMs` → `maxIdlePollIntervalMs`, separate from outage backoff), wakes immediately on in-process `publish()` (when healthy) without awaiting handlers, and caps cardinality (`maxEventsPerTopic`, default 1,000, + 24h TTL) including on zero-subscriber publishes.
- **Move bulky workflow snapshots and DLQ artifacts out of `ICache` into `IStorage`:** `RunSnapshotStorage` and `deadLetterJob` write exclusively to `IStorage` under `workflowProjectStoragePrefix(projectId)` with 7-day `expiresAt` envelopes, keeping read-fallback to legacy `ICache` strictly for genuine absence (never on corruption, expiry, or storage error), deleting both copies on cleanup, and sweeping expired envelopes non-overlappingly with per-path FIFO serialization.
- **Explicit, safe index pruning on `IDocumentDatabase`:** `EnsureCollectionOpts` gains optional `obsoleteIndexes?: IndexSpec[]` (additive by default; rejects overlap and `unique`/`sparse`/`ttl`; verifies exact generated name, table/keys, and ordinary-index definition before dropping in SQLite, MongoDB, and InMemory). All three `logs` schema owners (`DocumentLogPersistence`, `PlatformAuditStore`, `SecurityAuditStore`) share `LOG_COLLECTION_INDEXES` (26 indexes) and `LOG_COLLECTION_OBSOLETE_INDEXES` (16 redundant single-field indexes) from `@kb-labs/core-platform`, and `LOG_CONTEXT_FIELDS` is deduplicated.
- **Keep `S-479` single-collection audit intact:** Fix wildcard `event` query filtering (`rbac.*`) in `buildFilter()` and align `PlatformAuditStore.record()` with shared `resolveLogRetention` / `computeLogExpiresAt`.

Cases: S-481, S-027, S-270, S-280, S-378, S-479, S-480.

### Wave 1 platform idle efficiency, declarative telemetry persistence, and supervisor resilience (`S-480`)

- **Telemetry filtering belongs in declarative persistence policy, not adapter hacks:** `shared/http` tags both `"HTTP request started"` and `"HTTP request completed"` with `http.request_kind` (`probe | polling | business`). `core/platform` adds `requestKind` to `LogRetentionRuleMatch` and defaults routine `probe`/`polling` `debug`/`trace` logs to `maxAgeMs: 0` (placed after `DEFAULT_HIGH_RETENTION_EVENT_PATTERNS` so `S-479` audit events always win). `adapters/log-document` remains driver-agnostic and enforces `maxAgeMs === 0` before buffering (`policyDroppedRecords`), leaving explicit `append(record, { tx })` and slow/non-2xx/5xx escalations (`ADR-0036`) untouched.
- **Stop idle write/poll amplification at the producers without breaking adapter boundaries:** `WorkflowWorker` uses a single shared queue dispatcher with in-process `onWorkAvailable` wake-up and adaptive idle backoff while preserving full `concurrency` execution. `HistoricalMetricsCollector` serves `metrics:history:*` from a single bounded in-memory ring buffer (zero 5-second cache read-modify-write amplification) and persists heatmaps at most once per minute when updated.
- **Event-loop-aware supervision:** `ProjectRuntimeManager` accepts classified probe outcomes (`healthy | observer_stalled | dependency_degraded | runtime_unresponsive | process_exited`) from `probeRuntimeDetailed`, deferring failure counts during bounded host event-loop stalls (`observerStallDeferrals`) while still recovering genuinely unresponsive runtimes or stalls exceeding `maxConsecutiveStalledProbes`.
- **Single-collection `logs`, `ICache`, `IEventBus`, and `IDocumentDatabase` contracts remain unchanged** (`ADR-0034`, `ADR-0039`, `S-280`, `S-479`). `S-480` stays `status: planned` until Journey soak evidence runs.

Cases: S-480, S-226, S-270, S-280, S-378, S-479.

## 2026-12-30

### Retire `FirstWinMissionCard` from the Studio Dashboard (`S-415.2`, `S-415.3`)

- **Dashboard stays calm and operational:** The always-on `FirstWinMissionCard` checklist and dismiss/restore bar are removed from `/` so returning operators see `ProjectOverviewStrip`, installed apps, and recent activity immediately without persistent onboarding clutter.
- **`GET /api/v1/onboarding` (`S-415.1`) and Cursor MCP deeplink (`S-415.4`) remain active.** Future onboarding guidance belongs in a dedicated first-run flow rather than an inline Dashboard card.

Cases: S-415.

## 2026-12-29

### `@kb-labs/quality` v2 engineering standards plane, `@kb-labs/qa` boundary cut, and Marketplace availability (`7 → 8`)

- **Clean product boundary (`Quality` vs `kb-devkit`):**
  - **`@kb-labs/quality`** owns engineering standards, architectural zone boundaries, deterministic polyglot codebase anatomy & retroactive Git trends, Tornhill file-modularity hotspots & budgets, project conventions, dead-code hygiene, shrink-only scoped **Debt Ceilings**, a Product-First Studio governance UI (`/p/quality` + `?view=settings`), and surgical diff-centric CLI/MCP guardrails for coding agents (`quality brief show`, `quality diff`, `quality debt list`, `quality overview show`, `quality ratchet update`).
  - **`kb-devkit`** remains the fast Go workspace & structural rules engine (`kb-devkit deps --json`, `kb-devkit check --fast`, and workspace-agnostic `allowed_deps` / `forbidden_deps` / `allowed_imports` / `forbidden_imports` / `isolate_peers`), consumed by `@kb-labs/quality` as an auto-detected provider while `@kb-labs/quality` provides a lightweight built-in polyglot zone/diff-guard fallback when `kb-devkit` is not installed (`ADR-0045`).
- **Two-plane configuration & runtime state:** Deterministic repository/CI policy (`budgets`, `classification`, `zones`, `diffGuards`, scoped `ratchets`, `externalRatchets`) persists in git-tracked `.kb/quality.json` (`kb.quality-policy/1`) so Studio, coding agents, and CI evaluate identical thresholds and ceilings, while machine/personal runtime preferences stay in `ADR-0065` `manifest.settings` and commit-keyed trend history persists in `documentDatabase` (`history` collection).
- **High-signal `Quality × Activity` governance loop (zero scan spam):** Read-only telemetry scans and `quality diff` runs emit zero `Activity` noise. `Activity` is reserved strictly for human-in-the-loop governance: coding agents and developers (`ratchet-tighten`, without `manage`) can escalate legitimate debt-ceiling exception requests (`quality ratchet request` / `POST /ratchets/requests`) into `Activity → For you` as `operatorOnly: true` choice interactions (`approve-freeze` / `reject-decompose`) with clickable `quality-standard` deep-link references (`/p/quality?tab=standards&standard={id}`), reconciled via `quality ratchet sync` / `POST /ratchets/requests/sync`, while rare governance milestones (`quality.policy.updated`, `quality.ceiling.frozen`, `quality.ceiling.tightened`, `quality.ceiling.locked-strict`) publish cleanly to `Activity → History`.
- **Official Marketplace availability (`7 → 8`, non-default in installer):** `@kb-labs/quality` moves from `marketplace.excludedPlugins` into `marketplace.plugins` in `tools/kb-create/config/platform-release.jsonc` (joining `@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/ops`, `@kb-labs/analytics`, and `@kb-labs/workflow-studio`), making it installable from the official KB Labs Marketplace Registry while keeping `kb-create` default installer selections unchanged.

Cases: S-475, S-375.1.

### Clean split between `@kb-labs/quality` and `@kb-labs/qa`, fail-closed QA truth engine, and Studio V2 QA redesign

Following the [2026-12-28 Release 1 deployment scope](#release-1-includes-local-solo-and-secured-team-self-hosted-deployments) and [ADR-0074](../adr/0074-qa-product-truth-and-quality-boundary.md):

- **Strict two-plugin boundary:** `@kb-labs/quality` owns codebase engineering health (polyglot LOC, growth deltas, `git churn` hotspots, file modularity budgets, `kb-devkit` static/structural checks, and debt ratchets). `@kb-labs/qa` owns product-case truth, release profile coverage (`local-linux`, `local-macos`, `secured-linux` configured in standard `kb.config.jsonc` `plugins.qa` / `manifest.settings`), unmapped public surface discovery, fail-closed test run & flaky history, and the case-change review inbox. Legacy `kb-devkit` task/check/stats/gate/baseline wrappers are removed from `@kb-labs/qa` cleanly (`S-326`, `S-330`, and `S-333` move to `status: historical, superseded_by: S-477`, with duplicate-case-ID validation retained in `S-328.5` and `S-329` dogfood verification migrated from `qa run` to `qa verify run` while keeping patch-before-verification).
- **Both `local` and `secured` gate Release 1 in QA tooling:** `S-314.1`, `S-261.2`, `S-262.8`, `S-262.16`, and `@kb-labs/qa` inventory/coverage policies align with the 2026-12-28 decision requiring both `local` and `secured` modes for Release 1.
- **Fail-closed Playwright/Journey bridge & zero false-green states:** `tools/kb-journey` Playwright execution fails closed on any non-zero Playwright exit code, `FAIL` spec, or unexpected `SKIPPED` spec rather than emitting a passing parent YAML scenario. `@kb-labs/qa` never reports green regression status or `Invalid Date` when zero run records exist.
- **Asymmetric case protection, unified `Activity Center` proposal inbox, standard `kb.config.jsonc` plugin settings & calm single-page Studio V2 UX:** Zero separate QA config files are created; all QA settings (`casesPath`, `profiles`, `executionModels`, `gates`, `defaultScope`, `attentionMode`) live in `kb.config.jsonc` (`plugins.qa`) via `ADR-0065` `manifest.settings` (`scope: "project"` and `scope: "user"`), while `documentDatabase` owns review proposals and run/flaky ledgers (strictly via platform `IDocumentDatabase` with zero file/memory fallbacks). Adding tests proceeds autonomously (`baseProtected <= currentProtected`), while changing case expectations or relaxing release coverage opens an `operatorOnly: true` request in Studio `Activity Center` (`For you`, with `qa-proposal` and `qa-case` `activityReferences` and zero passive verification/flaky noise in the Activity feed) synchronized 1:1 with Studio `/p/qa?tab=review` (rejecting CLI/MCP, `api-token`, and `secured` self-approvals). Studio V2 `/p/qa` mirrors sibling `/p/quality` with a single-page `1360px` frame, 4 tabs (`Overview`, `Cases`, `Runs`, `Review`), `?view=settings` (`840px` narrow), and headless `StudioAttention` in EN/RU locales, paired with verb-last `kb qa brief show`, `kb qa verify run`, and `kb qa proposal list/create` for agents.

Cases: S-314, S-477 (superseding S-326, S-330). See [ADR-0074](../adr/0074-qa-product-truth-and-quality-boundary.md).

### Explicit marketplace source modes, registry precedence, full Registry identity, receipt split, and strict Ed25519 PEM canonicalization

Building on [S-052](../qa/scenarios/S-052-platform-channels.md), [S-343](../qa/scenarios/S-343-marketplace-lock-provenance-preservation.md), and [2026-12-22 independent Marketplace signing](#official-marketplace-adapters-and-plugins-publish-independently-with-server-side-ed25519-signing):

- **Explicit `--marketplace-source-mode` replaces loopback heuristics:** `kb-create` accepts an explicit `--marketplace-source-mode` (`preserve` | `override-npm` | `npm-only`) instead of inferring intent from loopback npm URLs. `preserve` retains configured Registry and npm sources, `override-npm` overrides only the npm source URL while preserving Registry sources, and `npm-only` is used explicitly by isolated local Verdaccio fixtures so production canary generation never drops configured Registry sources.
- **Explicit `KB_CREATE_REGISTRY` precedence (ambient npm env ignored):** During `kb-create update`, only explicit `--registry` flags and `KB_CREATE_REGISTRY` override channel-resolved registry defaults. Ambient `npm_config_registry` and `NPM_CONFIG_REGISTRY` environment variables are ignored so wrapper processes such as `pnpm exec` cannot hijack registry selection.
- **Full Registry source identity with path-segment boundary matching:** Registry sources are identified by the full tuple `(kind, normalizedBaseURLIncludingPath, canonicalSigningKeyFingerprint)`. Credential scoping and reuse enforce normalized path-segment boundary matching (for example `/registry/private` never matches `/registry/private-other`) across primary metadata requests, `30x` redirects, tarball downloads, and `pnpm` subprocess invocations.
- **Separated `RegistryOverride` vs `ResolvedRegistry` in `installer/receipt.json`:** Installer receipts distinguish intentional operator overrides (`RegistryOverride`) from the channel-resolved registry (`ResolvedRegistry`). Legacy receipts without the split classify `https://registry.npmjs.org` and `https://npm.kblabs.ru` as channel-managed defaults, while custom URLs are preserved as intentional overrides across compatible updates.
- **Strict Ed25519 SPKI PEM canonicalization:** `keyFingerprint` canonicalizes Ed25519 SPKI public key PEMs strictly (rejecting malformed, multi-block, private-key, and non-Ed25519 inputs) while remaining read-compatible with the four historical lock encodings (`LF+\n`, `LF-no-NL`, `CRLF+\r\n`, `CRLF-no-NL`) during `update` and `rollback`.

Cases: [S-468](../qa/scenarios/S-468-zero-flag-update-and-restart-resilience.md), [S-470](../qa/scenarios/S-470-reachability-safe-gc-and-trusted-repair.md), [S-052](../qa/scenarios/S-052-platform-channels.md), [S-343](../qa/scenarios/S-343-marketplace-lock-provenance-preservation.md).

### Studio & Native Desktop platform updates reuse ADR-0066 supervisor lifecycle and isolate Tauri privileges

- **Execution & rollback honesty:** Studio never spawns `kb-create update` or `kb-create restart` from `rest-api`. Local-managed updates extend [ADR-0066](../adr/0066-staged-adapter-config-and-async-host-restart.md)'s supervisor/control boundary with async `POST /v1/update/apply` + `GET /v1/update/operations/{id}`, reuse `/v1/host/restart/prepare|commit|{id}` verifying both `bootId` and `runningVersion === targetVersion`, persist durable operation records under `state/installer/host/operations/` (`0600`, keeping application `state/` outside `state/installer/host/` byte-for-byte unchanged per `S-023.12`), and distinguish `rolledBack` from `succeeded` so an automatic rollback never masquerades as success.
- **Authorization & deployment honesty:** Discovery requires `platform-settings:read`; local mutations require dedicated `platform-updates:manage` enforced in Gateway Policy PDP (`operatorOnly: true`, `browser-operator` assurance, recovery-session exclusion, CSRF + `Origin`). Container/VPS deployments set `canSelfUpdate: false` (`409 KB_UPDATE_SELF_UPDATE_UNSUPPORTED`) with copyable operator commands; `dev` checkouts suppress the top banner. `pendingRestart`, `rolledBack`, and failed-update recovery notices are never hidden behind `HealthBanner`.
- **Tauri privilege isolation:** `studio/native/src-tauri/capabilities/default.json` must not grant `updater` or `process` capabilities to remote origins. Updates execute strictly in Rust behind a native-owned confirmation dialog.
- **Major updates & Marketplace separation:** Compatible Marketplace plugin updates are pre-staged and verified before platform switch, optional incompatible plugins are intentionally paused with data preserved (no permanent `HealthBanner: degraded` noise), incompatible required adapters hard-block fail-closed, and out-of-band manual upgrades trigger the Runtime Quarantine Guard (`degraded` + Marketplace recovery link).

See [ADR-0073](../adr/0073-studio-and-native-platform-updates.md). Cases: S-474 (related: S-023, S-375, S-396, S-395.9).

### Shared external-service test pool, snapshot secret guard, and honest P0 release truth

Building on the [2026-12-27 Zero-Mock E2E decision](#zero-mock-e2e-and-protective-scenario-driven-testing) and [2026-12-28 Release 1 deployment scope](#release-1-includes-local-solo-and-secured-team-self-hosted-deployments):

- **Shared external-service test pool (`tools/kb-testservices`):** Reusable third-party protocol doubles consolidate in the Go pool `tools/kb-testservices` (`kb.test-services/v1`: `llm`, `github`, `s3`, `telegram`, `netproxy`), consumed from TypeScript via `@kb-labs/testing-doubles` (auto-rebuilding `tools/kb-testservices/kb-testservices` on demand when missing or older than `go.mod`/`*.go` sources) and from Playwright via `@kb-labs/e2e-shared/test-services.js` (rejecting duplicate unnamed kinds and exposing `byName`). The pool is bounded to external wire protocols with zero internal KB Labs backdoors: `services/s3` verifies AWS SigV4 HMAC-SHA256 and body SHA-256 for ordinary signed payloads (`403` on wrong `accessKeyId`/`secretAccessKey`; `UNSIGNED-PAYLOAD` and `STREAMING-*` skip body-digest recomputation); `services/github` persists GitHub entities (`POST /issues`, `404` on nonexistent issues/comments, PR `html_url`/`node_id`, repo-wide `/actions/runs` filtering/pagination, and strict GraphQL `enablePullRequestAutoMerge` root mutation + variable binding + `mergeMethod` enum validation); `services/llm` has protocol-double integration coverage in `adapters/vibeproxy` and `adapters/openai`; `services/github` and `services/telegram` use race-free snapshot encoding; dynamic secret redaction covers generated GitHub installation tokens and JSON credential fields; and `Verify()` fails closed (`truncated: true`, `ok: false`) if the 500-event ring buffer evicts earlier events.
- **Fail-closed snapshot secret guard (secured shard routing deferred):** `tools/kb-journey/internal/snapshot/snapshot.go` enforces a fail-closed secret guard during snapshot creation (with staged CoW re-validation before publication), rejecting `*.key`, `.env`, and `.env.*` (allowing `.env.example`, `.env.sample`, and `.env.template`). For `secretstate` private records, identity-only records containing only `installation.id` are allowed, while secret-bearing, bootstrap-state, or malformed `secret-state.json` records and interrupted-write temp files (`.secret-state-*`, `.secret-state.json.tmp-*`) fail closed. `KB_SNAPSHOT_TOPOLOGY=secured` and `shards.yaml` `topology`/`platforms`/`fixtures` metadata are **not** active yet; they will land in a dedicated follow-up once CI routing is implemented, `kb-create` suppresses initial password logging, and `snapshot` handles fresh per-run secrets.
- **Mandatory `release: true` P0 ratchet, AST guard & per-scenario No-Potemkin guard:** `scripts/checks/check-qa-release-truth.mjs` (`devkit.yaml` custom check `qa-release-truth`) requires explicit `release: true|false` frontmatter, aligns frontmatter parsing with `plugins/qa/src/core/cases/catalog.ts` (quoted scalars, frontmatter `id:`, filename mismatch detection), and forbids new `P0` product cases marked `release: false`. Both `scripts/checks/qa-release-false-baseline.json` and the shared JSON `plugins/qa/src/core/cases/release-claim-baseline.json` (imported by `release-claim-baseline.ts`) are unconditionally shrink-only under `scripts/checks/check-no-baseline-growth.mjs` (no `approvedBy` bypass). `tools/kb-journey/internal/guard/guard_test.go` uses Go AST analysis (rejecting syntax-only `exec.Command(..., "--check")` and unexecuted/discarded `_ = exec.Command(...)`), enforces function-level claim association requiring each claiming `FuncDecl` in `_suite.go` and `_test.go` to either execute a real harness directly or call a reachable package-local real-harness helper (falling back to file-level only when claims appear solely outside function bodies), and enforces a per-scenario No-Potemkin guard (`TestNoPotemkinJourneySpecs`) requiring both a product-invoking step and a substantive assertion (rejecting inline `marketplace install`, pure `fs`/`git` setup including `writeFile` and `commitAll`, `--help`, `/health`, and empty or `noSecret`-only `expect` blocks, while expanding non-boilerplate `uses:` composite steps). In [S-396](../qa/scenarios/S-396-unified-release-train-and-plugin-ux.md), `S-396.5` tracks the shipped 3-step Studio stepper (`Plan → Verify → Approve & Ship`), while scoped Journey coverage splits into `S-396.6` (CLI `kb release train plan` / canary guard / missing-plan error contract) and `S-396.7` (Studio Releases navigation, stepper labels, empty-state guards, and legacy toggle).

Standard: [protective-testing-and-zero-mock-e2e.md](../standards/protective-testing-and-zero-mock-e2e.md). Strategy: [TESTING-STRATEGY.md](../qa/TESTING-STRATEGY.md).

## 2026-12-28

### Release 1 includes local solo and secured team self-hosted deployments

Superseding the local-only narrowing in the [2026-12-11 decision](#release-1-a-selectable-local-platform-for-one-developer):

- **Release 1 ships for both solo local developers and teams.** Both deployment modes are part of the Release 1 gate (not supplemental):
  1. **Local solo mode** (`gateway.access.mode: "local"`, macOS and Linux, selectable CLI / Workflow / MCP / Studio).
  2. **Secured team self-hosted mode** (`gateway.access.mode: "secured"`, multi-user RBAC, owner bootstrap, invites, sessions, scoped API tokens, shared projects, and the self-hosted team/VPS deployment profile).
- **Consequence for verification and adapters:** Agents must **not** narrow Release 1 down to solo local-only or treat secured/team runs and the adapters required by the self-hosted team profile as optional/out-of-scope. Every adapter bound or required by the team self-hosted profile (e.g., `redis`, `mongodb`, and the storage/analytics/transport/logging stack selected for self-hosted deployments) must meet its Release 1 stability, concurrency, and security gate before stable promotion.
- **Explicitly still post-Release-1:** Distributed multi-node `kb-node` execution plane ([ADR-0064](../adr/0064-distributed-execution-plane-and-project-nodes.md), `S-420`–`S-425`) and remote Workspace Agents (local and secured team installations run on the platform-owned host with no Workspace Agent dependency).

### Retirement of 6 redundant adapters (`27 → 21`)

To keep the adapter catalog focused on three clean tiers (**Local**, **Cloud / Team VPS**, and **Future Enterprise**) without redundant packages:

- **Removed from workspace and official Marketplace pool:**
  - `@kb-labs/data-store` (`adapters/diskio`) → replaced by `@kb-labs/adapters-fs` (local/VPS) and `@kb-labs/adapters-s3` (cloud).
  - `@kb-labs/adapters-analytics-duckdb` → replaced by `@kb-labs/adapters-analytics-sqlite`.
  - `@kb-labs/adapters-analytics-file` → replaced by `@kb-labs/adapters-analytics-sqlite` (existing JSONL import scripts stay in `adapters/analytics-sqlite/scripts/`).
  - `@kb-labs/adapters-snapshot-localfs` → unconfigured by default (`S-054`); `ISnapshotProvider` contract remains intact for future cloud snapshots.
  - `@kb-labs/adapters-kblabs-gateway` → replaced by `@kb-labs/adapters-openai` with `baseURL`.
  - `@kb-labs/adapters-voyage-ai` → replaced by `@kb-labs/adapters-openai/embeddings` with `baseURL`.
- **Remaining official adapter pool (21 packages):**
  - **Local (13):** `fs`, `sqlite`, `analytics-sqlite`, `state-broker`, `eventbus-cache`, `service-transport-http`, `pino`, `log-ringbuffer`, `log-document`, `openai`, `workspace-localfs`, `workspace-worktree`, `vibeproxy`.
  - **Cloud / Team VPS (5):** `redis`, `mongodb`, `s3`, `qdrant`, `environment-docker`.
  - **Future Enterprise (3):** `notifier-router`, `telegram`, `workspace-agent`.
- `S-054.11` and `S-054.14` switch their non-default replacement fixture from `@kb-labs/adapters-analytics-file` to `@kb-labs/adapters-s3` (clean `fs` ↔ `s3` storage-ownership proof).

## 2026-12-27

### Retirement of `@kb-labs/review` (D-07)

- **`@kb-labs/review` is retired and removed from the workspace and official Marketplace pool.** Code review is handled by coding agents and deterministic static checks rather than a standalone legacy review plugin.
- **Official Marketplace product plugins (`8 → 7`):** `@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/ops`, `@kb-labs/analytics`, and `@kb-labs/workflow-studio`. `S-015` moves to `status: historical, release: false`. Shared isolation and foreign-repo Journey fixtures switch to `@kb-labs/ops`.

### Zero-Mock E2E and protective scenario-driven testing

- **Zero mocks in E2E and Journey layers:** Mocking KB Labs HTTP APIs, WebSockets, SSE streams, or frontend responses (`page.route`, `context.route`, `routeWebSocket`, `vi.mock`, `MSW`, `nock`) is prohibited across `e2e/**` and `tools/kb-journey/**`. Canned-data layout/state tests belong strictly in unit/component tests inside `<pkg>/src/**/__tests__/` or `<pkg>/tests/` and do not count as E2E or Journey evidence. Enforced mechanically via `scripts/checks/check-e2e-zero-mocks.mjs` and its shrink-only burnlist (`scripts/checks/e2e-mock-burnlist.json`).
- **Real user gestures and visible feedback:** UI E2E tests must execute the actual button click / form submission rather than asserting `.toBeVisible()` and invoking `page.evaluate(fetch)` or `request.*`. Every active CTA click must result in an observable outcome or an in-viewport error (`0` silent failures).
- **Strict external protocol doubles & no theater assertions:** Local loopback doubles for third-party providers (OAuth IdP, GitHub, S3, npm) must enforce real protocol constraints (for example rejecting `http://` CIMD `client_id` URLs and requiring PKCE `S256`). Trivial assertions (`expect(true).toBe(true)`), loose `status() < 500` checks, conditional `if (await el.isVisible())` guards, and mock-call-only tests are disallowed; regression tests must be sabotage-checked to fail when the target handler breaks.
- **Stabilization precedes refactoring:** Burn down mocked `e2e/studio/` specs (`38 → 0`), fix dead clicks, and close critical scenario coverage gaps before structural Waves 1–4 refactoring.

Standard: [protective-testing-and-zero-mock-e2e.md](../standards/protective-testing-and-zero-mock-e2e.md). Cases: S-436, S-437, S-438 (plus tracked burnlist specs).

## 2026-12-26

### Unified Studio Administration & Settings IA, mode-aware visibility, and auth-aware Query layer

Following a live UX audit across `local` and `secured` modes (unauthenticated onboarding, Owner, and non-admin Developer personas on desktop and mobile):

- **Streamlined Administration IA:** Groups platform operations (`Overview`, `Adapters`, `MCP & Agents`, `Execution & Nodes`), `Team & Access` (`People` with `Members | Invites` tabs in secured mode, `Roles & permissions`, and secured-only `Platform apps` hidden in `local` mode), and `Diagnostics` (`State Broker`, `Configuration`, `API routes`, `Updates`; the standalone `System Events` SSE debug page was retired). `Execution residency` merges into `Execution & Nodes` alongside worker nodes.
- **Streamlined Settings IA:** Consolidates `Appearance`, `Backup & Reset`, and the developer `DevTools` toggle into `General` (`/settings`), redirecting legacy `/settings/privacy`, `/settings/experimental`, and `/settings/execution` routes cleanly. `Account` lists `API tokens`, `Personal MCP servers` (renamed from `My connections`), and secured-only `Sessions` and `Password`. `Project access` remains under `Project` when permitted.
- **Mode-aware & scope-honest shell:** The header project switcher renders only on project-scoped admin/settings routes (`MCP & Agents`, `Personal MCP servers`, `Project access`) and stays hidden on global/device routes. Disabled secured-only sections (`Platform apps`) are omitted from `local`-mode navigation. Global `/logs/stream` SSE subscriptions are gated on `USERS_READ` in secured mode to prevent non-admin `403` reconnect loops.
- **Auth-aware data fetching:** Studio IAM/account screens move onto typed TanStack Query hooks with explicit runtime envelope normalizers (`use-auth-queries.ts`), eliminating ad-hoc `authClient.fetch<T>` casts that caused blank `/account/sessions` rendering against Gateway's `{ sessions }` envelope. `@kb-labs/studio-hooks` `useData`/`useMutateData` support an injectable auth-aware fetch adapter registered by `studio/app`.
- **Automated coverage:** Live unmocked Playwright specs and `kb-journey` suites (`studio-admin-and-settings-local` and `studio-admin-and-settings-secured`) verify IA, profile menu readability, Help dropdown, Russian pluralization, human project names, active sessions rendering, and non-admin RBAC behavior.

Cases: S-102.4, S-106, S-107, S-108.4, S-183.6, S-362, S-397.14.

### Marketplace RBAC visibility, fail-closed Trust Gate, PR #1097 integration, and flat CLI

- **Marketplace is an RBAC-gated operator console:** Marketplace is hidden by default from `guest`, `viewer`, and `developer` via additive permissions `marketplace:read` (granted by default to `project-admin`, `platform-admin`, and `*`) and `marketplace:trust` (granted by default to `platform-admin` and `*`). Hiding Marketplace closes primary rail, Mobile `Menu`, `⌘K`, Dashboard shortcuts, Apps `Manage apps`, NotFound links, and direct `/marketplace/*` route guards. Personal `userOverridable` plugin settings (`/marketplace/settings?pluginId=...` and custom settings routes such as `/p/agent?view=settings`) remain outside the Marketplace admin guard (`ADR-0065`). Host `/api/v1/plugins/*`, Gateway `/api/v1/marketplace/*`, and Marketplace API enforce one server-side PDP authorization policy, and `POST /api/v1/marketplace/packages/registry/install` closes the Registry install route gap.
- **Three-section Installed inventory & PR #1097 boundaries:** The shared extension store backs distinct `Project plugins` (project lock, takes precedence on ID overlap), `Platform plugins` (platform lock), and `Platform adapters` (strictly platform-only). Adapter slot editing, `active` vs `staged` config, and restart lifecycle stay delegated to `/admin/platform/adapters` (`platform-adapters-editor.tsx`, gated on `platform-settings:read`), with no unsafe `Unbind & Remove` shortcut. Plugin Settings actions always resolve via `resolvePluginSettingsTarget`.
- **Fail-closed Untrusted isolation + reassuring Developer Trust Gate:** Side-loaded / unsigned packages (`local`, `.tgz`, npm, unsigned) execute only inside confirmed container isolation when available and fail closed when container isolation is unavailable (`ADR-0061`, `S-244.4`). Studio UI is withheld server-side before Module Federation (`remoteEntry.js`) and untrusted adapters are blocked before dynamic import (`adapter-manifest-loader.ts`). Instead of a scary error, Studio and CLI render a calm **Trust required** gate offering `Trust this version` (pinned to `(canonicalId, kind, version, artifactSha256, source, keyId, scope, permissionsFingerprint)`) or, in `local` topology for `--link`, `Trust live dev path`, stored in protected platform state outside editable project `marketplace.lock`. Install and update share an authoritative server-side `PermissionDiffGate`, where CLI `--yes` never implies `--approve-permissions` or `--trust`.
- **Unified flat `kb marketplace <action>` CLI preserving `kb hub` and `kb scaffold`:** All consumer/operator/admin commands consolidate under `kb marketplace` (`link`/`unlink` separate from `install`/`remove`, `slots` separate from `list --kind adapter`, plus `bind`, `unbind`, `info`, `trust`, `sources`), removing `kb adapter *`, `kb marketplace plugins *`, and unused `cli/commands/src/commands/system/plugins/` registrations cleanly without legacy aliases. `kb hub` (`plugins/marketplace-registry`) stays the dedicated author publishing/sharing CLI (`S-264.4`), and `kb scaffold run plugin` remains unchanged (`S-003.1`).

Cases: S-431, S-432, S-433, S-434, S-435. Related: ADR-0026, ADR-0050, ADR-0061, ADR-0063, ADR-0064, ADR-0065, ADR-0066.

### Marketplace MCP server catalog, OAuth 2.1 Host token vault, and `mcp.json` import

- **Descriptor-only Marketplace catalog (`kind: 'mcp-server'`):** External MCP servers (curated Figma, Linear, GitHub, Notion, Sentry, Cloudflare, Context7 plus configurable feeds including the official MCP Registry) appear in Marketplace as remote descriptors — not npm packages on disk. Admins can constrain `allowedRemoteDomains`, `allowedCatalogSources`, and `catalogFeeds` in `secured` mode; every outbound URL obeys SSRF policy, DNS pinning, and no-redirect rules.
- **RBAC reuse & request flow:** Reuses `platform-settings:write` (`platform`), `plugins:write` (`project`), and `mcpPolicy.allowUserMcpServers` (`user`). Users without write permission can submit a project proposal (`Request for project`, ADR-0068) directly from the catalog.
- **OAuth 2.1 + encrypted Host vault + Host-side execution:** Shared servers default to per-user OAuth grants, with optional explicit admin `service-account` grants governed by `allowSharedOAuthGrants`. Tokens and dynamic client secrets are stored only in Host's AES-256-GCM vault (AAD-bound, versioned keys, fail-closed on missing key, refresh-locked, instant revoke on disconnect); `launcher.ts` strips `KB_MCP_VAULT_*` env vars from child runtimes. OAuth-backed MCP calls execute strictly through Host (`POST /api/v1/platform/mcp/execute`).
- **`mcp.json` import:** Supports Cursor/Claude (`mcpServers`) and VS Code (`servers`) schemas with preview, secret rejection without echoing values, and ADR-0068 scope/transport enforcement.

Cases: S-436, S-437, S-438. See [ADR-0070](../adr/0070-marketplace-mcp-catalog-and-oauth.md).

### Observability console navigation, honest metrics, and dead legacy page retirement

- **Single shell back control on `/observability/logs/:id`:** Reconciles `S-378.6` with `design-system.md` §4.5 by using only the shared TopBar `useShellBack` control (`← Logs`) across loading, error, and loaded states — removing duplicate inline `← Logs` links.
- **Unmounted observability stubs retired:** Removes the unrouted `incidents-page.tsx`, `incident-detail-page.tsx`, and `devkit-page.tsx` modules along with their unused `devkit`, `incidents`, and `incidentDetail` translation blocks.
- **Standalone AI log summary modal retired from `/observability/logs`:** Removes the `AI Summarize` button, modal, and prompt templates from the Logs view (keeping the backend `POST /api/v1/logs/summarize` endpoint intact for programmatic/compatibility use) because ad-hoc log investigation belongs in internal Agents/MCP rather than a bolted-on summary modal.
- **Unified incident-investigation contract:** Logs summary counts are computed across the matched query (not only the current 50-row page), `Metrics` and `State Broker` share cache formatting and health thresholds, `plugin` filtering matches both short (`agents`) and scoped (`@kb-labs/agents`) IDs, and `Notification Bell` never navigates to synthetic random log IDs.

Cases: S-122, S-270, S-378.

## 2026-12-25

### Platform-owned outbound MCP capability, proposals, and personal connections

- **Governed `useMcp()` / `IMcpClient` SDK capability:** Outbound MCP consumption is exposed through `@kb-labs/sdk` (`useMcp()`) backed by a first-party governed `PlatformMcpClient` in `@kb-labs/core-runtime`, enforced both in-process and over IPC via `permissions.platform.mcp` (`discover`, `call`, `propose`). Effective authorization intersects plugin grant, caller RBAC, policy, and server allowlist on every call. `@kb-labs/agents` keeps only agent-specific `>32` tool budgeting and isolated worktree omission.
- **Host-owned MCP proposals via Activity Center:** MCP server add/update/remove proposals move into `McpServerProposalService` in `@kb-labs/host-app` (`/api/v1/platform/mcp/proposals`), creating `operatorOnly: true` Activity Center approval interactions under `host:mcp-server-approvals` (mirroring `S-416`). External MCP clients propose via built-in `kb_mcp_propose_server`. Legacy `/settings/mcp/proposals*` routes in `@kb-labs/agents` are retired.
- **Additive `user`-scoped personal MCP connections:** Personal servers are stored per `(tenantId, projectId, userId)` and cannot shadow shared platform/project server IDs (`409`). Controlled by `mcpPolicy.allowUserMcpServers` (default `true` in `local`, `false` in `secured`); `stdio` and private/loopback/NAT64/metadata targets remain forbidden in `secured` mode. Delegated PATs and background automations never implicitly inherit personal servers.

Cases: S-428, S-429, S-430. See [ADR-0068](../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md).

### Platform-owned MCP server registry and external MCP connect

- **Platform ownership over MCP configuration and onboarding:** Outbound MCP server definitions (platform defaults at `<platformRoot>/.kb/mcp-servers.json`, project overrides reusing `<projectStateDir>/agents/mcp-servers.json`) and inbound *Connect external agent* onboarding (client snippets + project-scoped PAT minting) belong to the platform (`@kb-labs/core-config`, `@kb-labs/host-app` `/api/v1/platform/mcp/*`, Studio Shell `/admin/platform/mcp`).
- **Zero platform leakage inside plugins:** `ExternalMcpConnect.tsx`, `McpSettings.tsx`, and `external-mcp-config.ts` are removed from `@kb-labs/agents`. Plugins never read `kb_csrf` cookies or call `/api/auth/*` / `/api/v1/admin/rbac/catalog` directly. `AgentProjectSettings` keeps only agent-domain tabs (`Skills`, `Instructions`, `Command permissions`) plus a quiet link panel to Platform MCP settings. In-chat `McpProposals` (`S-374.4`) and built-in activation confirmation (`S-374.9`) remain fully enforced.

Cases: S-374, S-413. See [ADR-0067](../adr/0067-platform-owned-mcp-registry-and-external-connect.md).

### Execution-scoped plugin settings and opt-in user preferences

- **Three-level layering without coupling plugins to scopes:** Plugin configuration resolves `manifest → generated → platform → local → container → project → overlay → user`. Plugins continue calling `await useConfig<T>()` with no scope awareness; execution-scoped `AsyncLocalStorage` snapshots deliver the resolved section (with user overrides stripped for cron, webhook, automation, machine, and app principals). Changes apply live to warm `kb-project-runtime` processes without restarting `kb-host`.
- **Custom reservation vs schema-driven Studio UI:** Plugins may reserve their own Studio Settings view via `manifest.studio.settings: { pageId, query? }` (for example `@kb-labs/agents`). Otherwise Studio renders a schema-driven form at `/plugins/settings?pluginId=...` with provenance badges, tag editing for `string[]`, reset-to-inherited, optimistic concurrency (`expectedRevision`), and a `zod-json-editor` fallback for Zod-only schemas.
- **RBAC boundary:** Shared project settings (`scope: "project"`) are visible and editable only with `projects:read ∧ plugins:write ∧ plugin:<id>:access` (`developer` and `viewer` never see shared settings, even read-only, and receive `403 KB_AUTH_FORBIDDEN`). Personal preferences (`scope: "user"`) are deny-by-default opt-in via concrete scalar dotted paths in `manifest.settings.userOverridable`, scoped strictly to `(tenantId, projectId, pluginId, userId)`. Personal entities (such as personal MCP servers) remain separate durable entities outside JSONC settings.

Cases: S-417, S-418. See [ADR-0065](../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md).

### Staged platform adapter configuration and managed async host restart

- **Reconciling `S-183`:** Low-level core configuration (`generated`, `execution`, `host`, `core`) remains strictly read-only on `/admin/platform/configuration`. `/admin/platform/adapters` is capability-driven (`adapters.writable`, `restartMode: "launcher" | "manual" | "none"`): editable on writable local/self-hosted installations and honestly read-only on externally managed or GitOps deployments.
- **Secret reference hygiene:** Credential fields (`secret: true`) accept only full allowlisted `${ENV_VAR}` references with read-only `Set` / `Not set` badges and doctor hints. Plaintext secrets, homegrown secret stores, and arbitrary host env probes (e.g. `${HOME}`) are rejected. Switching providers clears prior provider options/credentials.
- **Staged activation & two-phase async restart:** Studio adapter edits write exclusively to `.kb/kb.config.staged.jsonc` without mutating live `kb.config.jsonc` until activation. Under `kb-create` supervision (`restartMode: "launcher"`), restart executes `prepare → 202 Accepted → commit → verify (bootId + activeConfigRevision + /ready) → finalize`, enforces `active-work-control` checks (`409 KB_RESTART_WORK_IN_FLIGHT`, fail-closed), shares the lifecycle operation lock, and performs automatic config-only rollback to `last-known-good` on startup/readiness failure (`rolled-back`, or `failed` with `kb-create doctor` guidance on double failure).
- **RBAC & owner protection:** Platform adapter reads require `platform-settings:read`; mutations and restart/status require `platform-settings:write` + verified human `browser-operator` session + `Origin` + `X-CSRF-Token` on single-tenant/installation-authorized hosts. `kbl_pat_*`, `kbl_app_*`, `project-admin`, `developer`, and tenant-scoped `org-admin` on shared multi-tenant hosts are denied. `authProvider` and `gateway.auth.*` remain protected (`409 KB_AUTH_OWNER_PROTECTED` for secondary `org-admin`, audited).

Cases: S-183, S-419, S-426, S-427. See [ADR-0066](../adr/0066-staged-adapter-config-and-async-host-restart.md).

### Unified RBAC and scoped agent tokens in `local` mode

Superseding the "local mode is a no-op" wording in the authentication gate decision and qualifying the 2026-12-20 token-management and D49 local MCP notes:

- **`authEnabled` controls login only; `AuthenticatedPrincipal` controls authorization:** In `local` mode (`gateway.access.mode: "local"`), the loopback solo developer remains auto-authenticated as synthetic owner `local-admin` with zero login/password friction, while the same ADR-0063 RBAC engine (`RolesStore`, `ApiTokensStore`, `UnifiedPolicyDecisionPoint`) runs across `local` and `secured`.
- **Strict security-realm isolation (`local` vs `secured`):** Local roles, the synthetic `local-admin` owner (no password, no IdP binding, no login session), and local `kbl_pat_*` tokens live strictly in realm `'local'` (`tenantId: 'local'`). `local` startup never runs secured owner bootstrap/migration or writes `owner-ambiguous`. `secured` mode rejects local-realm tokens (`401`) and never promotes `local-admin` into a secured Owner.
- **Fail-closed credential validation & provenance:** Any request supplying an `Authorization` header in `local` mode (including invalid, expired, revoked, wrong-realm `kbl_pat_*`, or malformed Bearer) fails closed with `401` and never falls back to `local-admin`. Local operator management routes (`/auth/tokens*`, `/auth/token-profiles`, `/auth/roles*`, `/api/v1/admin/rbac/catalog`) require verified loopback provenance (rejecting foreign `Origin`, cross-site/same-site `Sec-Fetch-Site`, forwarding headers, and non-loopback `Host` with `403`).
- **Explicit roles & catalog permissions (no magic PAT presets):** Personal API tokens authorize via `all` (full owner delegation ceiling), a server-resolved non-wildcard role snapshot (`role:<id>` from `/auth/roles`), or explicit catalog permissions from `/api/v1/admin/rbac/catalog`. Heuristic magic presets (`read-only`, `dev`, `ci`) are removed from PAT issuance because tool-safety cannot be guaranteed generically; tool-level `AccessProfile` (`read-only`/`dev`/`all`) remains exclusively inside `@kb-labs/agents` `ToolAuthority` and CLI backend sandboxes.
- **Authenticated external MCP by default in `local` mode:** `gateway.access.localMcpAuth` defaults to `'required'` (may be set to `'optional'` explicitly in config). When `'required'`, external MCP requests must present a valid scoped `kbl_pat_*` token; unauthenticated calls return `401`.
- **Secured-only identity lifecycle preserved:** Login, passwords, OAuth, recovery, sessions, users, invites, and project visibility/membership administration remain strictly `secured`-only (`S-362.1`–`S-362.3`). Studio exposes **Roles** (`/admin/roles`) under **Administration → Access** and personal **API tokens** (`/account/tokens`) under **Settings → Account** (and the profile menu), plus direct project-scoped PAT minting in **Connect external agent**.

Cases: S-103.9–S-103.11, S-253.6–S-253.7, S-362.13, S-413.1–S-413.2. See [ADR-0063](../adr/0063-pluggable-auth-adapters-and-project-rbac.md).

### Canonical product terminology: Marketplace, Apps, Plugins, and Adapters

To keep navigation, Home `/`, Marketplace, and documentation consistent across EN and RU:

- **Marketplace (`Маркетплейс`)**: ecosystem catalog and package manager for all extensible package types — currently Plugins and Adapters, and in future Workflows, Skills, and templates.
- **Apps (`Приложения`)**: UI-bearing Studio workspace extensions that users open and pin in Studio navigation (a subset of installed packages; CLI-only plugins such as Mind/Review and Adapters live in Marketplace, not the Apps rail).
- **Plugins / Adapters (`Плагины` / `Адаптеры`)**: concrete package kinds managed inside Marketplace.

### Distributed execution plane, project-assigned nodes, and transparent plugin containment (post-Release-1)

- **Post-Release-1 scope (`release: false`):** Release 1 `local` mode remains untouched with zero embedded node, queue, or pull-lease overhead. All distributed execution cases (`S-420`–`S-425`) stay outside Release 1 gating until explicitly promoted.
- **Project-assigned nodes without user-facing "Space" UI:** Admins assign outbound-connected `kb-node` workers (carrying a hardware passport of CPU/RAM/Disk/GPU) to projects. End-users see only Projects, Agent Sessions, Workflows, Preview, and Commit — never "Space" bars, `Sleep/Wake` toggles, or `CPU/GPU` pickers. Interactive `ctx.cwd` uses sticky single-node affinity with S3 revision failover on `drain`/loss; clean-ref `workflow`/`cron` runs fan out across assigned nodes.
- **Zero stack-guessing & physical capsule split:** The platform does not infer tech stacks or run implicit buildpacks; remote runtime materialization may pass `installDeps: false` to skip automatic `pnpm install`. On `kb-node`, the project's command runtime keeps a persistent writable rootfs/dockerd volume, while every plugin invocation executes in its own immutable `--read-only --cap-drop=ALL` OS cell with fail-closed mount projection and read-only overlays for `.git/hooks`, `.git/config`, and `.kb`. Plugins keep zero cloud/node branching (`0` `if (isCloud)`) and `git.push` / Draft PR credentials stay exclusively in the Control Plane.
- **Transparent Studio trust & no iframes:** Studio avoids `<iframe sandbox>` plugin wrappers; both `studio/app/server.js` and `services/gateway/app/src/studio/static.ts` move to strict `'self'` CSP (self-hosted fonts, nonce/same-origin bootstrap config, `HttpOnly; Secure; SameSite=Strict` cookies) backed by a transparent Trust Matrix and Permission Diff Gate on plugin updates.
- **Explicit preview plugin & execution residency:** Live previews go through `@kb-labs/preview` (CLI/MCP tool/Workflow step/`Apps → Preview`) over a separate registrable preview domain with RBAC and TTL. Execution preference supports `local-only` (hard lock excluding cloud registration, sync, and telemetry; never uploading `.kb/**` or `.kb/kb.config.local.jsonc`), `prefer-local`, and `prefer-cloud` (prompting on cloud outage instead of silently falling back locally).

See [ADR-0064](../adr/0064-distributed-execution-plane-and-project-nodes.md). Cases: S-420, S-421, S-422, S-423, S-424, S-425.

## 2026-12-23

### Local plugin install/link ergonomics and unified `package.json` version

- **Local-topology-gated filesystem install and external link:** Operators in `deployment.topology: "local"` (or unset default local topology) can install a local plugin directory or `.tgz` archive directly via `kb marketplace install <path|tgz>` (without running a temporary npm registry) and live-link an external directory via `kb marketplace plugins add --link <path> --external`. Non-local topologies (`container`, `cloud`, `distributed`, `secured`) fail closed. Default `--link` without `--external` continues rejecting paths outside the scope root.
- **Immutability preserved for published artifacts:** `--replace` permits replacing a local build at the same version (or switching a pin to a local build explicitly). Published `registry`/`npm` version immutability remains unchanged for marketplace installs and updates.
- **Canonical runtime version:** Plugin discovery resolves `package.json` `version` ahead of placeholder manifest versions (e.g. `0.1.0`), so `kb marketplace plugins list`, `GET /packages`, `kb health --json`, and Studio Installed Plugins show the same version, source label, and short integrity digest for both `local` and `marketplace` plugins.

Cases: S-406.1, S-406.2, S-406.3, S-406.4, S-406.5.

## 2026-12-22

### Studio Web UI and Tauri shell support EN/RU; CLIs, MCP, and wire protocols remain English

- **Surface boundary:** Studio Web UI (desktop and mobile), UI Kit primitives/formatters, Tauri desktop menus, human-facing Studio error rendering, and plugin Studio metadata/UI are localized starting with `en` and `ru` (`SUPPORTED_STUDIO_LOCALES = ['en', 'ru']`). All 6 CLIs, `--help`, `--json`, MCP tool schemas/descriptions, REST/Gateway wire protocols, server logs, and wire `ErrorEnvelope` payloads remain English.
- **Language preference:** Settings → Appearance exposes a `system` / `English` / `Русский` switcher using endonyms, stored under `UserSettings.appearance.locale` and preserved across reload, export, import, and reset. Language switching is live with no reload or remount of open pages/forms.
- **Amendment to ADR-0049:** Human-facing Studio error rendering may localize `message` and `hint` by `error.code` and validated `details` / `correlationId` parameters with independent per-field fallback to English, while preserving `code`, `correlationId`, and English wire/CLI/CI payloads.
- **Agent response language:** `agentLanguage` (`'auto' | 'ui' | 'en' | 'ru'`, default `'auto'`) is independent of `uiLocale` so a localized Studio shell does not override the language of a user's prompt.
- **Third-party plugins:** Plugins without `i18n` run cleanly with no warnings and no "unsupported language" page banners, using silent per-key fallback to English; Marketplace badges reflect verified UI translations.

See [ADR-0062](../adr/0062-studio-and-plugin-internationalization.md). Cases: S-397 (related: S-203.5, S-362, S-395).

### Official Marketplace adapters and plugins publish independently with server-side Ed25519 signing

Superseding the npm-adapter distribution and five-plugin pool wording in the
[2026-12-20 decision](#platform-and-adapters-use-npmjsorg-plugins-use-the-kb-labs-marketplace-registry)
(while preserving the separate-artifact boundary and explicit-source override
rules):

- **Platform ships minimal default adapters via sealed pins.** The platform
  release consumes immutable, exact Marketplace default references (automatic
  provisioning of signed, pinned adapters). It never builds, packs, publishes,
  or promotes Marketplace artifacts. Two consecutive platform releases with
  unchanged defaults produce zero Marketplace publications and identical
  artifact digests.
- **Official plugins and adapters publish exclusively to the KB Labs Marketplace
  Registry (`kind: "registry"`) independently as ready.** The official release
  workflow (`.github/workflows/release-marketplace-package.yml`) builds, packs,
  attests (`sha256-<base64>` SRI), publishes (`POST /api/v1/packages/publish`),
  and promotes/rolls back explicit channel pointers (`candidate`, `canary`,
  `stable` with `expectedRevision`) for allowlisted official adapters and the
  seven configured product plugins (`@kb-labs/mind`, `@kb-labs/agents`,
  `@kb-labs/review`, `@kb-labs/commit`, `@kb-labs/release`, `@kb-labs/ops`,
  and `@kb-labs/analytics`). `@kb-labs/viewer`, `@kb-labs/quality`,
  `@kb-labs/steward`, Journey-only plugins, and fixtures are excluded.
- **Server-side Ed25519 signing only.** Ed25519 signing keys live exclusively
  inside the Marketplace Registry (`services/marketplace-registry`) and are
  never embedded in GitHub workflows, artifacts, or logs. Official namespace
  ownership and signing authorization are enforced server-side (PR #1007).
- **Third-party plugins remain installable without login,** clearly marked
  `unsigned` / `untrusted`, with mandatory integrity verification and no
  downgrade or escalation of official trust.
- **SRI alignment & migration compatibility.** New Marketplace manifests and
  attestations emit `sha256-<base64>` SRI matching Registry Ed25519 signing;
  historical sealed `sha512-<base64>` npm entries remain accepted for backward
  compatibility and historical rollback during migration.

> **Rollout note:** The live public Marketplace Registry endpoint
> (`https://api.kblabs.ru/api/v1/registry`) and its Ed25519 public verification
> key are now provisioned and configured as the default `kind: "registry"`
> source ahead of `https://registry.npmjs.org` in
> `tools/kb-create/config/platform-release.jsonc` and `.kb/kb.config.jsonc`.
> Paired Marketplace adapter npm delivery jobs remain temporarily in
> `release-build-candidate.yml` and `release-deliver-candidate.yml` until the
> pilot independent publication succeeds and Phases 4–5 cut over platform CI.

Cases: S-375, S-217, S-338, S-339.

### Unified Release Train (`kb.release-train/1`) coordinates four tracks while preserving S-375

Building on the [independent Marketplace decision above](#official-marketplace-adapters-and-plugins-publish-independently-with-server-side-ed25519-signing)
and keeping [S-375](../qa/scenarios/S-375-platform-and-marketplace-release-boundaries.md)
intact:

- **One orchestrator, four independently verifiable producers.** A unified
  Release Train coordinates `platform`, 8 GHCR `images`
  (`platform-images.json`), macOS `native` Studio (`studio-native-macos.json`),
  and changed-only `marketplace` packages behind one `trainId`, one immutable
  commit SHA, and one `planSha256`. Existing producer manifests remain their
  respective installer/infra contracts; `release-train-manifest.json`
  (`schema: "kb.release-train/1"`) seals them by digest.
- **Independent Marketplace ownership preserved.** The platform candidate never
  builds, packs, publishes, or promotes Marketplace artifacts. Changed-only
  selection compares deterministic package inputs (package files, manifest
  excluding train-injected version, relevant dependency closure, packaging
  config, and lockfile resolutions) against prior channel fingerprints.
  Empty selection skips publication with `zeroPublish: true`. Packed tarballs
  are verified against their actual archive `package.json` `name`/`version`
  before attestation, and whole-batch Registry preflight runs before any write
  (same digest reuses; same version with different bytes aborts the entire
  batch).
- **Deterministic changelog, breaking-change declarations, compatibility matrix & non-publishing rehearsal.** Changelogs group
  changes deterministically by artifact/package with a frozen `changelogSha256`
  embedded in `release-index.json.releaseNotes` (LLM enhancement optional with
  deterministic fallback). Releases support explicit breaking vs non-breaking
  declarations across CLI flags, MCP/REST fields, and Studio toggles alongside
  commit/SemVer auto-detection (explicit override always wins), emitting a
  machine-readable `compatibilityMatrix` inside `kb.release-train/1` and a
  matching Markdown table in release notes. Dry-run rehearsal exercises all four
  tracks with zero external mutations, credentials, or GitHub Releases.
- **Compensated promotion, rollback receipts, and human approval.** Promotion
  advances the platform binary pointer last and never deletes or overwrites
  immutable published versions. Rollbacks emit separate
  `kb.release-train-rollback/1` receipts without mutating sealed manifests.
  Agents may plan, inspect changelogs, dry-run rehearse, and monitor across
  CLI/MCP/REST; mutating actions require human approval bound to `planSha256`.

Cases: S-396, S-375.

## 2026-12-21

### Fast workspace standards gate every PR and merge group; perimeter PRs auto-run Docker E2E

Superseding the 2026-12-04 PR policy on workspace standards and perimeter E2E:

- **Fast workspace standards (`Quality / Workspace standards`):** Every `pull_request` and `merge_group` (except verified draft-only Markdown diffs under `docs/plans/agents/`) builds the small shared check-prerequisite packages (`@kb-labs/core-platform`, `@kb-labs/core-discovery`, `@kb-labs/core-workspace`, `@kb-labs/core-project-registry`, `@kb-labs/core-runtime`, `@kb-labs/plugin-contracts`, `@kb-labs/studio-plugin-tools`, `@kb-labs/shared-http`, `@kb-labs/adapters-fs`, `@kb-labs/workflow-contracts`, `@kb-labs/studio-data-client`, `@kb-labs/studio-federation`) and runs `kb-devkit check --exclude ci-clean-machine-lanes,go-module-suite,adapter-manifest,plugin-cli-test-policy,plugin-package-exports,plugin-package-identity` after `build-tools` and `preflight`, without waiting for `warm-build` or `build` (so fork PRs run the same gate). `PR gate / Affected` requires it to pass. `ci-clean-machine-lanes`, `go-module-suite`, and checks requiring all plugin/adapter/service build outputs (`adapter-manifest`, `plugin-cli-test-policy`, `plugin-package-exports`, `plugin-package-identity`) remain in `ci.yml` and `release-build-candidate.yml`.
- **Automatic perimeter Docker E2E on `pull_request`:** Pull requests touching shared security/runtime perimeter paths (`services/host/`, `services/gateway/`, `services/state/`, `services/marketplace/core/`, `core/plugin-execution/`) automatically run the targeted `gateway`, `services`, and `auth` Docker E2E suites without requiring the `full-ci` label. Pull requests touching `e2e/auth/`, `e2e/gateway/`, or `e2e/services/` automatically run the matching suite(s). Adding `full-ci` keeps the full affected E2E selection (including `oauth` and other suites). Ordinary non-perimeter PRs and all `merge_group` runs continue to skip Docker E2E so routine feedback and the merge queue stay fast.

Cases: S-262.21–S-262.25 and S-262.27.

### Platform trust boundaries, transparent capability scoping, and uniform supply-chain cooldown

Under a public-repository white-box cloud model, the platform standardizes its security boundaries in [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md):

- **Honest plugin isolation boundary:** `in-process` and `worker-pool` are cooperative capability governance for user-trusted code (protecting against bugs and accidental collisions). Untrusted third-party plugins and multi-tenant SaaS workloads require `container` execution mode (`kb-sandbox-runner`).
- **Four principals:** Human Browser Session (`HttpOnly` cookie + CSRF, sole principal for `operatorOnly` approvals and credential/app management), Personal Access Token (`kbl_pat_*`, `source: 'api-token'`), Platform App (`kbl_app_*` using the plugin `PermissionSpec` contract through `applyPluginGovernance`), and Host Runner (`kbl_host_*`, enrolled via authenticated/one-time bootstrap flow).
- **Platform-owned transparent scoping (`ExecutionScope`):** Plugins and apps never construct or strip namespace prefixes; adapters prepend on write/query and strip on read/`list`/`scan`/`search` using `{ tenantId, projectId, userId, actorType, principalId }`. Defaults are `tenantId: 'local'`, `userId: 'local-admin'`, `projectId: <projectId> | '_platform'` in `local` mode, and fail-closed `auth.namespaceId` in `secured` mode. Default scope is project-scoped; user scope is opt-in via `{ scope: 'user' }`. System prefixes (`sys__*`, `auth:*`) are reserved.
- **Uniform 7-day supply-chain policy & Golden Docker images:** Monorepo, `kb-create`, and `extension-store` share `minimumReleaseAge: 10080`, `minimumReleaseAgeStrict: true`, `strictDepBuilds: true`, `blockExoticSubdeps: true`, `trustPolicy: no-downgrade`, and CVE overrides. Service and sandbox images layer on audited digest-pinned base images.

Cases: S-380 (cloud edge, Registry, and public web hardening; `release: false`), with Waves 2–6 tracked in [2026-12-21-platform-security-hardening.md](../plans/2026-12-21-platform-security-hardening.md).

## 2026-12-20

### Human user sessions vs. delegated agent API tokens

Authentication keeps two distinct tracks:

- **Human user sessions** (Studio browser cookie sessions with `source: 'browser-session'` and CLI bearer JWT sessions with `source: undefined`) may manage account credentials: personal API tokens, active sessions, and password changes.
- **Delegated agent API tokens** (human-minted personal tokens marked `source: 'api-token'`) inherit the owner's permissions for ordinary API and MCP operations, including `GET /auth/me` and `GET /auth/permissions`, but cannot manage account tokens, sessions, or passwords.

Gateway enforces this boundary with HTTP `403` (`KB_AUTH_FORBIDDEN`) across `/auth/tokens*`, `/auth/sessions*`, and `/auth/password/change`. MCP exposes `kb-labs__auth_tokens_list`, `kb-labs__auth_tokens_create`, and `kb-labs__auth_tokens_revoke` only to human user sessions: they are omitted from `tools/list` and rejected with `KB_AUTH_FORBIDDEN` on direct `tools/call` for API tokens, and they always forward the caller's own auth headers without elevating privileges. Studio exposes token management to signed-in human users at `/account/tokens`. See [S-103](../qa/scenarios/S-103-api-tokens-for-agents-and-ci.md).

### Platform and adapters use npmjs.org; plugins use the KB Labs Marketplace Registry

Release 1 splits package distribution by artifact role:

- **Platform and adapters** install from `https://registry.npmjs.org` as the
  default public npm registry. Internal canary, RC, and mirror workflows may
  override this explicitly (for example, `https://npm.kblabs.ru` via
  `--marketplace-npm-url`, `--registry`, or the named `kblabs` delivery target).
  Ambient `.npmrc` and environment registry settings do not silently override
  the configured Marketplace source.
- **Official and third-party plugins** distribute through the **KB Labs
  Marketplace Registry** (`kind: "registry"` with Ed25519 signature verification
  and the Studio catalog), **not** directly from raw npm.
- **Official Release 1 plugin pool** is exactly five plugins:
  `@kb-labs/agents`, `@kb-labs/mind`, `@kb-labs/review`, `@kb-labs/commit`, and
  `@kb-labs/release`. `@kb-labs/quality` and `@kb-labs/steward` are removed from
  the public Release 1 list. Selectable official plugins remain separate
  Marketplace artifacts and are never bundled into the sealed platform binary,
  preserving the
  [2026-12-13 separate-artifact boundary](#marketplace-defaults-are-separate-release-artifacts).

> **Known Release 1 architectural gap (must not be masked with fake defaults):**
> `tools/kb-create/config/platform-release.jsonc` does not yet have a live
> public Marketplace Registry URL (e.g. `https://registry.kblabs.ru`) or a
> production Ed25519 signing public key. Both
> `tools/kb-create/v2/contracts/request.go` (`InstallRequest.Normalize`) and
> `services/marketplace/npm/src/registry-source.ts` (`RegistryPackageSource`)
> fail closed if a `registry` source URL is configured without its signing
> public key. In addition, `services/marketplace/app/src/bootstrap.ts` only
> constructs `RegistryPackageSource` when `marketplace.sources[0].kind === 'registry'`,
> and `MarketplaceService` resolves adapters and plugins through one shared
> ordered `sources` list rather than enforcing Registry-only routing for
> plugins. Until the public Registry endpoint and signing key are provisioned
> and per-kind routing is implemented, `platform-release.jsonc` keeps
> `marketplace.sources` honest as
> `[{ "kind": "npm", "url": "https://registry.npmjs.org" }]`; no placeholder
> Registry URL or fake Ed25519 key is committed.

This supersedes the `https://npm.kblabs.ru` fresh-install default in
[Marketplace npm endpoints come from platform source configuration](#marketplace-npm-endpoints-come-from-platform-source-configuration)
and the npm-only plugin default in
[Release 1 Marketplace defaults use npm until the public Registry is deployed](#release-1-marketplace-defaults-use-npm-until-the-public-registry-is-deployed)
while retaining explicit-source override rules and the separate-artifact
boundary. Cases: S-010, S-011, S-012, S-047, S-268, S-342, S-348, S-350, S-375.

## 2026-12-19

### Built-in MCP connects by confirmation; worktrees omit project MCP

Studio Agent settings → MCP servers adds 1-click *Connect built-in KB Labs MCP*
(pre-filling the local `kb-labs` Streamable HTTP endpoint and requiring explicit
user confirmation per S-374.4, never auto-connecting or auto-saving silently)
and *Copy MCP config* for external clients (with a JSON fallback when clipboard
access is unavailable, without secret values). Isolated git worktree runs
intentionally omit project MCP
(`plugins/agents/src/rest/handlers/run-handler.ts:279-281`) because project
MCP processes can act on the project checkout; project-checkout chats exercise
built-in MCP tools while worktree chats verify isolated edits and approvals.
Cases: S-045, S-364, S-369, S-374.4, S-374.9.

## 2026-12-17

### MCP activity shows the operation and server

Studio shows the operation, server and a short result preview in the chat.
The technical details keep the original tool name and output for debugging.
Generated identifiers still route calls to the correct server.
See [S-364.39](../qa/scenarios/S-364-studio-agent-chats.md).

### Chat commands share one registry

Studio and the agent CLI use the same command descriptions and project aliases.
The composer keeps model and access visible. New chats choose a workspace once.
An isolated chat stays in that worktree for plans, queued tasks and follow-ups.
If the worktree is unavailable, execution stops. Context compaction requires
review before it changes future context. See [S-364](../qa/scenarios/S-364-studio-agent-chats.md).

### Activity links can open external business resources

Studio opens authorized same-origin Activity links directly. For another
origin, Studio shows the normalized host and full destination URL and waits
for explicit confirmation each time. Only HTTP and HTTPS links without
embedded credentials are eligible. See [S-354](../qa/scenarios/S-354-activity-center.md).

### Agent approvals apply to one operation or an exact project command

Studio defaults to Ask. A permitted write or shell command waits for a decision.
A user can save an eligible routine command for the project in the approval
prompt or under Agent settings → Command permissions. The same command in the
same directory can run across chats until revoked. The model selector is
independent of tool access. Auto uses rules first and a structured risk
assessment for operations that need review. Full access retains hard restrictions.

In secured mode, operator decisions require a verified browser session with
answer permission. In local mode, the operator uses same-origin Studio on the
loopback Gateway. Local mode assumes a trusted machine. Local operator access
does not establish human identity for human-only Activity requests.

See [S-369](../qa/scenarios/S-369-agent-tool-policy.md) and
[S-364](../qa/scenarios/S-364-studio-agent-chats.md).

## 2026-12-13

### Marketplace defaults are separate release artifacts

A clean local Release 1 install still resolves its standard adapter defaults
without user bindings or adapter options. The platform candidate contains the
platform core, services, binaries, and the shared runtime packages required by
those platform packages. It does not contain Marketplace adapter or plugin
package roots, or packages used only by those extension artifacts. Shared
packages required by the platform remain in its candidate even when
Marketplace extensions also depend on them. Candidate verification rejects
adapter/plugin roots and extension-only artifacts in the platform artifact
set; it does not reject shared platform dependencies.

The platform declares the default provider identities, and installation
obtains their package artifacts from Marketplace automatically. The
Marketplace installation record must retain source, resolved version, and
integrity provenance. OpenAI remains the default LLM and embeddings provider;
its missing external credential is a warning during install/startup, and a
request that needs it returns the typed missing-credentials error without
sending a request. Default local providers require no external credentials.
Release 1's clean-install proof includes a useful installed operation: the
default filesystem provider persists the successful `e2e-hello` Workflow run
without adapter configuration. Provider bindings, adapter options, and
replacement are opt-in user choices; installation does not silently write
them. The OpenAI-backed LLM and embeddings rows remain unavailable to requests
until the user supplies the external credential, even though installation and
host startup succeed.

Marketplace plugins and adapters, including `@kb-labs/commit`, are separate
release artifacts and are not platform package members. This is a logical and
artifact boundary; it does not decide their physical installation location or
the format used to represent provider declarations. Marketplace package
versioning is also outside this decision. Journey fixtures remain test-only and
are not production package roots.

This decision supersedes the 2026-12-12 preliminary combined package scope and
"bundled adapter defaults" wording, the historical built-in-adapter packaging
statement, and the earlier statement that platform adapters remain in the
sealed platform package graph. Those earlier entries remain as decision
history. Cases: S-054.1, S-348.5, S-375, S-350.1, PC-001.4.


## 2026-12-15

### Agent tool discovery

Agent runs start with a small set of common tools and a compact catalog.
Plan tools are available in Plan mode. The agent can discover permitted
tools by name or group for subsequent requests in the same run. Each run
and thread starts independently. Existing authorization applies to discovery
and execution. Small MCP catalogs remain directly available and large
catalogs retain their search and call interface. Context inspection
separates base, loaded and MCP definitions. Cases S-370.9–10 and S-374.6.

### Project Agent settings

Studio exposes project skills, MCP servers and applicable instructions in one
settings page. Skills can be enabled per project and referenced with $ in chat.
MCP changes proposed by an agent require a human decision in the originating
chat. Starting a connection or enabling a server requires confirmation.
Credentials use platform secret references. See [S-374](../qa/scenarios/S-374-agent-project-settings.md).


### Agents conversations and execution policy

The first migration uses one conversation per view and project-scoped nested
runs. Studio uses UI Kit and renders plugin controls through SDK panels.
Agents exposes run controls, model and reasoning selection, bounded automatic
escalation, plan approval, tool access modes and confirmations. Context
inspection, guided and automatic compaction, branching and usage attribution
are visible through the relevant views and Analytics. Ephemeral workers are
sufficient for this migration.

The follow-up considers durable domain heads and leads with ephemeral workers
and explicit recovery boundaries. See [S-363 through S-371](../plans/2026-12-15-agent-migration.md)
for sequencing and [ADR-0058](../adr/0058-agent-execution-policy.md) for the
proposed execution policy. These decisions do not add a release commitment.

The Studio transcript prioritizes message content. Effective model and routing
information is available through Response details. Users can copy message text
and inspect tool activity and failures through compact controls. Chat header
actions retain accessible labels and tooltips. See [S-364](../qa/scenarios/S-364-studio-agent-chats.md).


### Workflow reports progress and accepts controls through Activity

Workflow owns execution and confirms actions after applying them. Pause
stops new work at safe boundaries. Retry preserves the failed run and links
one new attempt. Schedule changes publish project events. Plugin sessions
remain reachable through generic references. See [S-361](../qa/scenarios/S-361-workflow-activity.md).

### Project Activity is available to people and external agents

The target release includes project activity, standalone events and requests
for user input. CLI users can publish and inspect work without Studio. When
selected, MCP and Studio use the same project permissions and work identities.
Publishers link work through the platform. Studio requires no knowledge of
individual publishers. Notification read state is independent of task state
and pending decisions. Test publishers demonstrate these contracts without
adding marketplace plugins to the install.

Studio exposes a dedicated Activity section. Owners can offer pause, resume,
cancel and retry where supported. Requests cover confirmation, choice, text,
forms and acknowledgement. Clients can subscribe to important changes.
Keep unfinished work visible and mark stale updates. A machine may respond
only within its authority. Human-only actions require verified human identity
even before full RBAC is available.

History retention is configurable and defaults to 14 days.

Each producer decides what to publish and when. Workflow, Marketplace,
plugins and external clients use the same Activity contract and authorization
rules. Source labels confer no privileges. The host can propagate an existing
activity context without creating a record. Publication is explicit.

Plugin handlers use `useActivity()` or `ctx.platform.activity`. The host
supplies the project, publisher identity and any parent activity. The standard
plugin manifest grants publication, updates and reading separately. Reading
other publishers requires an explicit source allowlist or project wildcard.
Handlers need no separate Gateway credentials. The Agents plugin publishes run and
child progress without copying prompts or replies into Activity. Losing
telemetry must never cause the agent to execute a task twice.

Cases: S-353 through S-359 and optional Agents case S-360. [ADR-0056](../adr/0056-activity-and-interactions.md)
describes the architecture. Release verification remains outstanding.

## 2026-12-12

### Release 1 requires a no-configuration local install and bundled adapter defaults

A clean local Release 1 installation must provide a working CLI and host
without an adapter binding, user-written adapter options, or an OpenAI API key.
The installed platform resolves its declared local defaults, including
filesystem storage, SQLite document/KV/vector storage, SQLite analytics,
StateBroker-backed cache/event bus, Pino logging, and persisted log readers.
OpenAI remains the default LLM and embeddings provider, but credentials are
external and optional for installation and startup: doctor reports the missing
key as a warning, and a request that needs OpenAI returns the typed missing
credentials error without sending a request. The clean-install and component
selection release contract is S-348, especially S-348.1, S-348.2, and
S-348.5. S-054 remains the broader adapter behavior catalog; its other cases
are not pulled into the Release 1 gate by this decision.

The preliminary package scope for the first candidate is the separately
installed Marketplace plugin `@kb-labs/commit` plus the adapter package
closure declared by `tools/kb-create/config/platform-release.jsonc` and the
adapter manifests: `@kb-labs/adapters-fs`, `@kb-labs/adapters-sqlite`
(including its `kv` and `vector-store` entrypoints),
`@kb-labs/adapters-analytics-sqlite`, `@kb-labs/adapters-state-broker`,
`@kb-labs/adapters-eventbus-cache`, `@kb-labs/adapters-pino`,
`@kb-labs/adapters-log-ringbuffer`, `@kb-labs/adapters-log-document`,
`@kb-labs/adapters-service-transport-http`, and `@kb-labs/adapters-openai`
(including embeddings). This is a planning baseline, not evidence that these
packages have already been published together or passed a clean candidate
install. Record the exact package versions and sealed release-index identity
from candidate evidence before claiming that set as published.

S-348 is `planned` and `release: true`, so its clean-install and no-config
adapter obligations remain outstanding. PC-001 and S-054 are deliberately not
promoted wholesale: their larger case scopes include secured installation,
updates, provider replacement, and other behavior outside this focused gate.
Release cases:
S-348.1, S-348.2, S-348.5, S-350.1–S-350.5. Related non-gating
provider-credential contracts remain in S-054.5, S-054.8, S-054.24, and
S-054.25.


## 2026-12-11

### Release 1: a selectable local platform for one developer

> **Superseded in scope by [2026-12-28](#release-1-includes-local-solo-and-secured-team-self-hosted-deployments):** Release 1 now includes **both** solo local mode and secured team self-hosted deployments. Do not treat secured/team runs or self-hosted team adapters as supplemental or outside Release 1.

Release 1 is for a developer working locally on macOS or Linux without a human
login. The installer always provides the CLI and lets the user choose Workflow,
MCP, and Studio. It resolves the dependencies of each selection and starts the
selected components; CLI-only use remains possible. Each selected component
must work in its supported combination. The first release requires local runs
on both supported operating systems; secured runs are supplemental, not a
release gate.

The release promises a usable install and health diagnostics; multiple local
projects with isolated project state and an unambiguous current project; and
installation, use, removal, and a local authoring loop for plugins. Platform
adapters can be installed and selected, and an author can build, link, select,
and exercise an adapter locally. Adapter bindings are platform-wide. The Commit
plugin remains a representative separately installed product example.

When selected, Workflow supports a manual run with inputs, visible outcome,
history, and failure details; MCP exposes and runs a tool for the chosen
project; Studio opens locally and supports project selection and the selected
capabilities. Basic local logs let users find a failure by time, level, or
execution/correlation ID without exposing secrets. Basic analytics means run
status, time, duration and failure, plus token usage when available; it does
not require a general analytics platform.

Secured access and teams, remote workspaces, public publishing of authored
extensions, workflow schedules and webhooks, platform updates and rollback,
advanced plugin version management, an exhaustive execution-backend matrix,
and advanced analytics are outside the Release 1 gate. Existing cases and
implementations may remain available without being promised by this release.
Safe uninstall and actionable failures remain in scope. This decision narrows
and supersedes the release-scope list in the 2026-10-22 decision below; other
decisions remain in force unless they conflict with this scope.

Case applicability describes where a case applies, not which optional
components every installation contains. A selected component's release cases
must be verified using a profile that includes it, while the CLI-only profile
must also work. Every applicable `release: true` case is a release obligation
regardless of whether it is active or planned; each step needs a passing
journey/e2e result and the case must be active before the coverage verdict can
pass. Planned release cases are outstanding product obligations, not evidence
of implementation or a passing release. Mark a case active only after installed
journey evidence verifies its user-visible behavior. Coverage continues to rely
on explicitly selected component profiles; it does not infer a selected
component matrix from case frontmatter.

Cases: S-003, S-010, S-043, S-196, S-270, S-292, S-346, S-347,
S-348, S-349. The case frontmatter and steps define the complete current set;
this list highlights the new or central obligations rather than replacing it.

Safe uninstall remains covered by S-050, including confirmation, preservation
of project files and foreign entries, and ownership of the CLI shim. PC-001
and PC-002 retain the broader installer and host lifecycle contracts outside
the release gate.

### Filesystem storage publishes durable file replacements atomically

For regular files, `IStorage.write` writes and fsyncs a temporary file in the
destination directory before atomically renaming it over the target, then
fsyncs the containing directory chain within the configured storage root. A
write that fails before rename leaves the previous complete value intact.
Case: S-344.

### Standalone Linux StateDaemon uses a persistent single-writer journal

Standalone StateDaemon runs may opt into durable storage with
`KB_STATE_DAEMON_DATA_ROOT`; a platform-layout root supplied by the host always
takes precedence. On Linux containers, the image entrypoint holds an exclusive
kernel lock for the daemon lifetime, serializing writers and releasing the lock
on process death. The daemon fails closed if legacy PID-lock markers remain and
never removes them automatically. Case: S-341.

### Registry updates preserve the installed trust source

Marketplace locks record the Registry URL, selection channel, and signing-key
fingerprint used for a Registry install. Updates resolve only through that same
configured source and channel, and refuse a changed trust source or canonical
identity before replacing installed files. Registry locks created before these
fields exist require an explicit reinstall before they can be updated. Cases:
S-338.3, S-339.1–S-339.4.

## 2026-12-10

### Registry catalog browsing uses only an explicitly configured Marketplace source

Marketplace may expose the public catalog of the configured Registry source,
but it does not add a production Registry URL to a fresh install or change the
default npm source order. Catalog reads send no Registry install credential.
The Gateway exposes the configured Registry's package list and public package
details as anonymous GET reads at `/api/v1/registry/packages`; write methods
remain behind Gateway authentication. Case: S-338.9.
Registry-selected adapter installation is a separate platform-only operation
that requires `platform-settings:write`, validates Registry package kind and
manifest identity, and records the adapter in the platform lock without
changing its active binding. For a Registry package, the package.json name is
the artifact name; the Registry canonical identity must match the installed
adapter manifest ID and is the identity recorded in the platform lock. Cases:
S-338.

## 2026-12-06

### Scoped QA schedules selected tasks and their build prerequisites

`kb qa run --packages` requests the chosen task variants only for the selected
workspace packages. DevKit may also build workspace dependencies needed by
those packages, but it does not schedule those dependencies' test tasks unless
they were selected. If no task variant matches the explicit package scope,
the command returns `KB_RUNTIME_INPUT_INVALID` with the selected packages and
task plus a hint to check `devkit.yaml`. Workflow examples pass an optional QA
package scope through the QA command; omitting it keeps the configured full
task selection. QA also rejects a successful DevKit envelope that contains no
scheduled task results with `KB_RUNTIME_INPUT_INVALID`. A relative DevKit path
configured by the owning project is resolved from that project when QA runs
inside an isolated workflow worktree; an invalid absolute path fails without
falling back. Cases: S-326, S-330, S-333.

### Workflow source refs select the isolated workspace base

`target.sourceRef` on a workflow or job selects the Git revision used to
materialize its execution workspace; `HEAD` resolves against the owning
project's current checkout, including detached checkouts. The source ref is
workspace metadata, not plugin execution routing. A child workflow inherits
its parent's persisted workspace, owner, and resolved source commit. A child
cannot silently switch to a different source ref; that request fails with
`KB_WORKSPACE_PATCH_BASE_MISMATCH` before the child executes steps. Cases:
S-329, S-333.

## 2026-12-05

### Workflow captures the agent patch before QA runs

Native workflow agent-to-QA runs export a binary-safe patch from the owned task worktree immediately after agent success and before QA. The artifact records its base commit, changed paths, size, and SHA-256; QA failures and timeouts preserve that artifact and the worktree for diagnosis. Export is restricted to the owning project, run, and workspace, excludes ignored content, and fails closed for unverifiable ownership or unsupported nested repositories. Case: S-329.

### Master push runs the fast lane; nightly owns repeated full workspace verification

Master pushes that match `ci.yml` path filters keep dependency hygiene; documentation-only paths ignored by the workflow do not start a run. The full master CI workflow,
including the TypeScript workspace build, lint, type-check, unit tests, CLI
tests, DevKit workspace checks, coverage, release preflight, Helm topology,
launcher contracts, and source-built E2E, runs in nightly against its
triggering SHA through the same reusable workflow. Installer and platform
journeys plus the installed smoke also run in nightly against that SHA. The
nightly report fails closed for missing or failed jobs and retains the installed
smoke artifact. The CI workflow remains available with `workflow_dispatch`.
Case: S-261.12.

### Ordinary PRs get non-required affected quality feedback from warm builds

Same-repository ordinary PRs may run an optional warm affected build. When it
completes with an affected build artifact, separate advisory type-check and
unit/CLI checks provide earlier feedback. These checks are not required for
merging and are not dependencies of the PR gate. They report `NOT RUN` when no
successful affected warm build is available. The required merge-group checks
remain authoritative. Case: S-262.29.

## 2026-12-04

### The affected PR gate replaces broad PR verification without freshness revalidation

`PR gate / Affected` is the required pull-request check. Ordinary PRs run the
fast affected lint, dependency policy, affected internal-tool tests, source
selection, and applicable launcher contracts. Affected build, type-check, and
unit/CLI tests run for `full-ci` PRs and merge groups. Selected platform
E2E and release preflight run for `full-ci` PRs; merge groups do not wait for
those suites. Unit and CLI tests use up to four exact package shards derived
from the tested base-to-head diff; the full `kb-create:test` suite is deferred
to master and nightly, with launcher contracts retained before merge. This 2026-12-04 rollout description was superseded by the 2026-12-05 decision above, which moved full master CI and its complete workspace suites to Nightly. A
successful gate is not invalidated solely because the base branch advances after
the tested merge SHA.
Integration differences are detected by post-merge master CI and integration
smoke. Cases: S-262.21–S-262.25 and S-262.28.

### The merge queue requires a passing affected check on the combined revision

When the merge queue is enabled for `master`, each merge group must pass
`PR gate / Affected` on its exact head SHA before merging. GitHub supplies the
base and head for that group. Their full diff determines affected packages and
applicable launcher contracts, including changes from earlier entries. Merge
groups run affected build, checks, unit/CLI shards, and internal-tool tests;
selected platform E2E and release preflight remain `full-ci` PR checks. If
GitHub rebuilds a group with a new head, that revision needs its own passing
result. Case S-262.27.

## 2026-12-02

### Workflow task worktrees survive daemon restarts

The workflow daemon preserves existing Git worktrees at startup because a clean
worktree does not establish that no active or resumable workflow or developer
still owns it. Startup logs each retained workspace ID, absolute path, and
reason. If provisioning fails after creating a worktree, the path remains
available for recovery and the error identifies it. Explicit workspace
destruction remains the operation that ends the worktree lifetime. Case:
S-198.8.

### Dependency Review reports vulnerabilities introduced by a PR

Dependency Review runs on pull requests targeting `master` when an npm, pnpm,
or Go dependency manifest or lockfile changes. The GitHub Actions summary lists
vulnerable versions added by the PR, and the check fails for high or critical
findings. The daily audit covers existing dependency exposure. See S-324.7.

### Dependency maintenance proposes routine updates and expired exception cleanup

Automated dependency updates, including security fixes, wait seven days from
publication. Selected patch and minor updates in the root and devkit tooling
manifests can automerge after required checks. Security fix PRs require review.
Dependabot alerts and the daily audit report vulnerabilities as they are found.
Disable Dependabot security update PRs in the repository settings because its
cooldown applies only to routine version updates.

For a critical advisory that requires an earlier fix, open a manual PR with the
GHSA or CVE, the exact fixed version, and the reason to update before seven days.
Add only that exact `package@version` to `minimumReleaseAgeExclude` and get the
PR reviewed. The daily cleanup proposes removing the exception when the version
reaches seven days.

The Security scan runs the full npm audit daily and on demand. To verify the
cleanup without publishing, run the workflow manually with `publish_cleanup`
left unchecked. The preview shows the verified diff and keeps it as an artifact.
On the default branch, the scheduled run or a manual run with `publish_cleanup`
checked opens or updates the cleanup PR when there is a verified diff. A
candidate that fails lockfile or audit verification stays in the workflow log
for a maintainer. The cleanup branch uses the usual PR checks and review. The publisher uses a
GitHub App installed only on `kb-labs`. Store its client ID in the Actions
variable `DEPENDENCY_MAINTENANCE_APP_CLIENT_ID` and its private key in
`DEPENDENCY_MAINTENANCE_APP_PRIVATE_KEY`. The app needs write access to
repository contents and pull requests.
Cases S-324.4–S-324.6.

## 2026-12-01

### Local dependency audit deferrals expire with the patch's release-age window

The batch gate can defer a moderate or high advisory already present on the
Git base. It reads the deferral policy and `minimumReleaseAge` from that base,
so a candidate change cannot approve its own deferral or extend the wait. A
review of the policy change must confirm that the selected patch is compatible,
release age is the only blocker, and the remediation deadline allows waiting.
Record the GHSA, package, exact fix, and reason in
`scripts/ci/dependency-cooldown.json`. For example, an entry in `deferrals`
for an advisory on `example` would have this shape:

```json
{
  "advisory": "GHSA-abcd-efgh-2345",
  "package": "example",
  "fixedVersion": "1.0.2",
  "reason": "Existing exposure, waiting for the compatible patch to clear the release-age window."
}
```

The local audit prints the eligibility time computed from npm publication
metadata and the base workspace `minimumReleaseAge`. It blocks new vulnerable
versions or paths, increased severity, critical advisories, unavailable audit
evidence and unresolved advisories once the configured patch is eligible. Remove
the deferral when the advisory is fixed.
The GitHub dependency audit keeps its
`moderate` threshold and runs alongside the daily check for expired exact
`minimumReleaseAgeExclude` entries and tracked temporary overrides.

When adding a temporary override, add an entry to `temporaryOverrides` with
its `selector`, current `value`, replacement `package` and `version`, and
`reason`. The cleanup job tests an eligible replacement and proposes removal
of the override together with its tracking entry. Run
`node scripts/ci/dependency-cooldown.mjs expiry` to check the workspace locally.
Cases S-324.1–S-324.3.

## 2026-11-29

### Freeze kb-runner as a legacy internal tool

`tools/kb-runner` is retained as frozen legacy tooling for possible future
evaluation or removal. It is not a platform dependency or a source of new
product requirements. Ordinary workspace builds and affected verification
must not automatically build or test it; maintainers can still select its
build and tests explicitly. Its former product scenarios are historical.
This decision does not change the shipped clikit child-process contract or
its coverage. Cases: S-237, S-261.6, S-310.

## 2026-11-23

### Higher config layers replace arrays consistently

Generated, platform, project, and overlay layers share one merge rule:
objects merge recursively, while an array supplied by a higher layer replaces
the lower-layer array. Array concatenation requires an explicit
`kb:merge: append` directive. Raw config inspection and the structured runtime
reader use the same rule, so their effective values and provenance agree.
Platform user config candidates fold in this order: root `.json`, root `.jsonc`,
`.kb/kb.config.json`, then `.kb/kb.config.jsonc`. This makes the candidate
selected by `config set` the highest-precedence file when multiple candidates
exist. Case: S-316.

## 2026-11-19

### Agent CLI token budgets use command, configuration, then default precedence

`kb agent run --budget N` overrides `tokenBudget.maxTokens` from plugin config;
without the flag, the configured value applies, and without either value the
runner's documented default applies. The budget counts combined prompt and
completion usage after each provider response. Because usage is only known when
the response returns, that response may cross the limit; any tool calls from
that response are handled, then the agent stops with `hard_budget` before a
subsequent provider request. Cases: S-299.1–S-299.5.

### Registry versions without visibility snapshots fail closed

Legacy Registry entries did not record visibility per release, so their prior
version-by-version privacy cannot be reconstructed. A release without its own
visibility snapshot is treated as private, and legacy aggregate install stats
are private for the same reason. Publishing a new release snapshots its own
visibility and preserves old releases as private without deleting their
metadata or tarballs. Owners and valid share-token holders retain access.
Case: S-268.21.

## 2026-11-21

### Secured installed project commands execute in the project runtime

When a secured CLI invocation has positively verified the installed Gateway
identity, no explicit `--gateway-url`, and a registered project scope, the CLI
sends the plugin identity, canonical command path, bounded arguments, and
flags to that project's runtime. The runtime resolves the enabled manifest,
handler, permissions, environment, and canonical package root from its own
catalog, then executes through its host-owned `platform.executionBackend`.
Workspace Agent registration is not required. Explicit Gateway overrides and
unverified targets retain the existing Gateway execution path; local CLI mode
retains its existing execution path. A stopped secured host returns
`KB_HOST_UNREACHABLE` before the plugin handler runs. Changing a platform
adapter binding takes effect after the project runtime reloads. Cases: S-160.1–
S-160.4, S-203.26.

### Registry tarball downloads follow the configured source origin

Marketplace resolves a Registry path-reference for package bytes against the
configured Registry source, preserving a Gateway route prefix. An absolute
tarball URL is accepted only when its origin matches that source. This keeps
Registry credentials and trusted Gateway routing within the configured source
boundary. Cases: S-268.1, S-268.3, S-268.4.

### Package-manager output is captured and redacted before use

Package-manager stdout and stderr are untrusted. Each stream is captured
separately under a fixed byte limit; known secret values are replaced before
credential-pattern redaction, and clipping happens only after that complete
redaction pass. If a stream exceeds the limit, the installer drops that entire
stream and reports a safe notice rather than retaining an unredacted slice.
Failures retain the process exit code and bounded redacted stderr evidence.
Cases: PC-001.2, S-285.18.

## 2026-10-31

### SQLite vector search breaks equal-score ties by record ID

SQLite vector search orders equal cosine similarity scores by stable record ID
ascending. This makes the returned order deterministic across database query
plans and reopenings. Case: S-281.4.

### Stock embeddings and vector storage are local-install defaults

Fresh Release 1 installs select the bundled OpenAI-compatible embeddings
entrypoint and the bundled SQLite vector-store entrypoint through their adapter
manifests' `defaultFor` declarations. OpenAI credentials remain optional during
installation and host startup; adapter listing and doctor report a missing key,
and the first embeddings request returns the typed credentials error with the
platform config command. The SQLite vector store persists beneath each
registered project's durable state directory and uses brute-force cosine
search for small local indexes. Its
scale limits are documented; larger indexes can bind another provider.
`snapshotManager` remains optional and unconfigured because no active Release 1
case requires it. This supersedes the embeddings and vector-store portion of
[Persistent adapter defaults and analytics persistence disclosure](#persistent-adapter-defaults-and-analytics-persistence-disclosure).
Cases: S-054.1, S-054.2, S-054.4, S-054.6, S-054.24, S-054.25.

This log records the product decisions behind the case catalog (`docs/qa/scenarios/`). Cases state *what* the product does. This log records *why* a boundary sits where it does, so a later change of mind can be made deliberately, starting with a new entry and a case change.

The current cross-cutting product invariants and their enforcement status are listed in [invariants.md](./invariants.md).

Each entry names the decision, the reason, and the cases that encode it. When a decision changes, add a new dated entry that supersedes the old one; don't rewrite history.

## 2026-10-29

### Auto-advance review and landing outcomes follow durable side effects

A review child with no valid verdict is a decision-needed outcome for both the child and its parent, committed through one transition and one orchestrator event; recovery does not recreate an already escalated review. For auto-advance acceptance, commit-only landing must succeed before the accepted advancement and event become durable. A landing refusal is escalated without accepted status. Scheduler recovery re-derives the worker run after the atomic rework handoff from its persisted run identity, so a restarted scheduler consumes the resumed worker result. The crash matrix observes all kb-runner durable state writes through `runnerStateStore`; clikit run-record internals remain covered at the Start API boundaries because their write is owned by clikit. Case: S-237.149.

## 2026-10-27

### macOS process ownership uses an inherited run-token descriptor

macOS does not expose environment strings for Apple platform binaries through
`kern.procargs2`, so the run environment marker cannot prove ownership of
commands such as `/bin/sh` and `/bin/sleep` after exec and detachment. Each
supervised command therefore inherits a run-unique file descriptor; the process
owner matches the descriptor's vnode device and inode for same-UID processes
across process inventory snapshots. This survives exec of platform binaries,
setsid, and reparenting. A readable environment marker and recorded PID/start
identity remain additional evidence. Foreign-UID unreadable candidates remain
visible as potential setuid owners but are not accepted without other ownership
proof. A recorded process that closes the token and loses its marker remains
visible as unverified. A process that closes every inherited descriptor before
it is observed and then detaches cannot be attributed after that point. Cases:
S-237.1, S-237.7.
## 2026-10-23

### Built-in scenario plugins are Marketplace install specs

A scenario plugins entry is the same install spec a user types into Marketplace. Marketplace resolves that spec through the rendered source order (Registry first, then an explicit npm fallback), and records the requested spec beside the canonical entity identity read from the installed manifest. Release 1's npm-only Commit install spec is @kb-labs/commit, and the installed manifest resolves to the same identity. An install spec can include a version or range; the receipt preserves that requested spec separately from the manifest identity. If all sources report not-found, a plain Marketplace install retains KB_PLUGIN_NOT_FOUND and records the sources tried. kb-create wraps Marketplace failures for scenario installs in KB_MARKETPLACE_INSTALL_FAILED, preserving the original Marketplace error code and message as the cause. The retry command uses the exact install spec. Cases: PC-001.4, S-039.1, S-051.2, S-268.9, S-268.13, S-268.14.

### Host exclusivity follows claimed resources, not machine identity

Independent install roots may run at the same time when they hold different
resources. Each root owns its resolved Gateway address and service ports. A
start or apply is refused with `KB_HOST_ALREADY_RUNNING` only when the requested
host needs a Gateway address or port held by another verified live host; the
diagnostic names that root and PID after process identity verification. A
stopped root retains its allocation, and stale or malformed root indexes remain
diagnosed by the index owner. Cases: PC-001.10, PC-001.12, PC-001.16, S-025.8.

### Marketplace npm endpoints come from platform source configuration

The npm source URL is explicit in the installed platform configuration: Fresh Release 1 installs declare https://npm.kblabs.ru, and `kb-create --marketplace-npm-url` replaces it for a mirror. When no Marketplace-specific npm URL is supplied, an explicit `--registry` also selects the Marketplace npm source, as described by S-285.14. Ambient npmrc, `npm_config_registry`, and `NPM_CONFIG_REGISTRY` settings affect package-manager operations only; they must not silently change the source used to resolve Marketplace identities. This keeps the URL visible in status/doctor and stable across updates. Cases: S-268.6, S-268.12, S-285.14.

## 2026-10-22

### Release 1 is local-only

Release 1 supports local macOS and Linux development. It includes plugins,
the public SDK and default adapters, workflows, marketplace management, and
in-process, subprocess, and worker-pool plugin execution. Container execution
and secured access (users, authentication, invites, and tokens) are Release 2.
Several local repositories remain separate projects. The release headline gates
only the local lane; the secured lane continues to run and report as
non-gating. The cases below define the Release 1 promise:

1. Install the platform with one command and start Studio without manual setup:
   PC-001, PC-002, S-040, S-120, S-125, S-181.
2. Install Commit from the marketplace and create AI commits in the selected
   repository: S-010, S-160, S-182, S-123.
3. Find, install, update, enable, disable, pin, and uninstall plugins:
   S-010, S-011, S-012, S-047, S-050, S-182.
4. Run workflows with inputs, inspect history, logs, and failures, cancel,
   rerun, and schedule them from CLI and Studio: S-002, S-007, S-008, S-009,
   S-021, S-022, S-029, S-044, S-056, S-143, S-184.
5. Scaffold a plugin on the public SDK, check compatibility, configure default
   adapters, and run it in supported Release 1 execution modes: S-003, S-048,
   S-053, S-054, S-186, S-240, S-241, S-242, S-243, S-246, S-247.
6. Update, roll back, uninstall safely, receive typed errors with next steps,
   and diagnose the platform: PC-001, S-023, S-024, S-025, S-050, S-051,
   S-053, S-258.
7. Use multiple isolated local repositories as projects: S-043, S-124, S-187.
8. Inspect analytics and platform, plugin, and workflow logs from CLI and
   Studio: S-009, S-044, S-121, S-191, S-270.

The Release 2 case list is S-039, S-042, S-045, S-046, S-052, S-055, S-100,
S-101, S-102, S-103, S-104, S-105, S-106, S-107, S-108, S-140, S-188, S-189,
S-190, S-245, S-253, and S-266. The S-266 case is landing from x128 and will
be marked `release: false` there. There is no existing docs roadmap page in
this checkout, so no new roadmap page is introduced.

### Release 1 Marketplace defaults use npm until the public Registry is deployed

Every Release 1 install renders `marketplace.sources` from the platform release
configuration. Its default list is `[npm]`, so a fresh local install works before
the public Registry is deployed. A Marketplace source explicitly supplied at
install time overrides that default and persists across updates. Once the public
Registry is live, changing the release-owned default to Registry-first is a
separate owner decision. Case: S-268.9.

## 2026-11-24

### Studio Registry catalog is public; installs require a matching trusted source

Studio's separate Marketplace catalog reads public Registry metadata through
the configured public Registry Gateway endpoint. The default catalog remains
read-only when the host has no explicit Registry URL and signing key. Catalog
installation is enabled only when the host can verify that the configured
trusted Registry is the same source as the displayed catalog. Catalog-selected
plugins install through the Registry-only project API; adapters use the
Registry-only platform API. Neither path silently falls back to npm, and the
generic Marketplace source order remains unchanged. Case: S-342.

## 2026-10-21

### Marketplace management is built in; the publishing registry is optional

Plugin and adapter installation is a platform capability: every installed
platform includes the marketplace service and the built-in `kb marketplace`
command group. The marketplace talks to package registries as a client. The
marketplace-registry backend serves publisher operations and self-hosted
deployments, so it is released and operated as a separate optional service,
not included in the default installed service graph. The host still composes
the consumer marketplace service directly. Cases: S-252, S-264.

## 2026-10-20

### Release sealing checks install scenarios without requiring operator input

The release sealer validates built-in install scenarios against each candidate
index for artifact and compatibility resolution. A required configuration
value or secret that the operator has not supplied does not make that index
invalid; the resolver still refuses the install or update until the value is
provided. Other scenario resolution failures, including missing artifacts and
incompatible releases, still fail sealing. Update-only requirements remain on
their staged update index and do not appear in the base index. Cases: S-023.12,
S-214.11.

## 2026-10-16

### D49 — MCP tool calls are durably audited with user and token identity

Every MCP `tools/call` admitted in secured mode carries the authenticated user
and API token identifiers into one durable platform audit record. The record
contains project, tool, outcome, correlation ID, and timestamp, but no tool
arguments or secrets. Local mode has no token identifier and records a null
token ID. Audit records share the platform audit collection with Gateway auth
events; analytics remain a separate signal. A secured forwarded identity
without its token ID is refused before tool dispatch. Permissions remain the
stub defined in the existing project MCP decision. Cases: S-253.3.

### Worker pool health includes startup and replacement recovery

The shared `kb.health/1` execution component reports resolved execution mode,
pool capacity, and the latest worker start or replacement failure. Health is
degraded when no worker is available, startup has failed, or replacement
failure leaves fewer live workers than the configured minimum. A failed pool
start is retried before the pool serves work; a half-started pool is not
published. Cases: S-241.

## 2026-10-15

### Human lifecycle translation publishes acknowledged progress

The event daemon is the sole translator from runner lifecycle JSONL to the
human-facing event stream. It publishes a cursor only after each translated
event has been appended. A lag notice begins after five seconds so short
scheduling delays do not look like a stalled translator, while sustained
backlog becomes visible. A dead daemon is reported through its runner-owned
`lost` state in `kb-runner ps`; a second heartbeat would duplicate the runner's
identity-based liveness owner. Every translated human line keeps its existing
prefix and ends with the source run tag and one-based runner event position,
so identical prose from separate runs remains tied to a single event. Cases:
S-237.15.

### D41: resource pressure queues work and reports the wait

When free disk is below a run's admission budget, the run stays queued/blocked
and visible in `kb-runner ps`; admission does not refuse or fail the run. On
the blocked transition the human stream emits one `LOW DISK` line with the run,
required and available bytes, and the `retire-stream.sh <accepted-stream>`
remedy. Cases: S-237.10, S-237.16.

### Cutover refuses while a ROOT is busy

The orchestrator quiesces a ROOT before replacing its launcher scripts. Cutover
refuses when any process from the install manifest is running in that ROOT, or
when the legacy batch lock exists. It checks the manifest inventory before and
after the atomic per-file replacements; if a launcher starts during installation,
the new watcher is not started and the operator waits for the run to finish
before retrying. The recorded event watcher is stopped by its verified identity
before the initial busy inventory. Completed legacy `.exit` files are imported
once; in-flight legacy agents are not migrated. The old reap helper remains
until the post-install inventory passes, then is removed because `kb-runner`
owns process-tree cleanup. Case: S-237.18.

### D42 — Host pressure admission follows level and cost class

When no resource-costed run is active, admission does not wait on the memory
or CPU quota or live available-memory check because no work under this
admission system can release memory. Host-pressure admission is level-aware:
normal admits both cost classes, memory warn admits light work and holds heavy
work, and critical pressure holds both. The governor retains its pressure
hysteresis and light concurrency limits; held work reports the pressure sample,
current level, and when that level began. An unknown sample preserves the last
known level for two minutes; once that sample is stale, the effective level is
unknown, which admits light work and holds heavy work until a known sample
updates the state. A held unknown-pressure run reports when pressure became
unknown. Slots, gates, FIFO, and disk admission remain enforced. When another
resource-costed run is active, memory/CPU quota and live available memory both
gate admission. If live available memory cannot be read, quota admission remains
authoritative and the resource notice reports the failed signal and OS reason.
Cases: S-237.29, S-237.38, S-237.53, S-237.74.

### D43 — kb-runner cleanup protects against accidents, not deliberate same-user races

kb-runner supervises processes and resources; it is not a sandbox. A run has
the same user authority as the cleaner, so cleanup guarantees prevent accidents
rather than contain a deliberately racing process. Registered paths are created
exclusively and checked against their owner nonce; scratch is created by the
keeper and checked against its recorded device and inode. Cleanup never follows
symlinks, including a replaced scratch root or a symlinked parent
present when cleanup starts, never resolves a deletion outside configured
cleanup roots, and refuses and reports identity mismatches. Deliberate same-user
TOCTOU races during the final filesystem syscall are outside the guarantee.
Cases: S-237.43–S-237.44.

## 2026-10-13

### Installation identity is validated at the shared boundary

Gateway allocation, registry claims, and the `kb` shim use the installation ID
from a validated version-root layout. An absent layout can request a new
Gateway allocation but cannot identify an existing registry row. Uninstall
captures its receipt's validated installation ID before removing the layout,
then releases that row by ID. A shim target that cannot resolve to a validated
installation is foreign, even when it resembles a managed path; apply and
doctor leave it untouched and doctor explains the target and the deliberate
remove and recreate commands. A shim belonging to another validated
installation also stays in place until the user deliberately switches it.
Cases: PC-001.10–PC-001.11, S-025.9, S-181.1.

## 2026-10-12

### Bootstrap credentials stop being startup credentials after first-admin completion

The bootstrap password only creates an unfinished first-admin account. Once the account is active, later user-driven password changes are independent of bootstrap configuration; the Gateway does not compare the stored bootstrap secret against an active user's credential. After the installer records completion, the host receives no bootstrap-password environment variable. Readiness counts an admin only through an operational configured identity provider. Cases: S-222.

### Gateway readiness follows configured identity methods

An active tenant administrator is usable when a configured login method can authenticate that user: the configured email-password provider needs its credential, while a configured redirect provider resolves an authenticated provider email to an active user in the tenant. A secured install with no bootstrap email does not require a bootstrap-completion marker; Gateway readiness and `kb-create doctor` report the configured sign-in path. Cases: S-100, S-222.

## 2026-10-11

### The chosen install directory is the complete installation container

The user-provided install root is a real directory containing `versions/`, a
relative `current` symlink, and declared installer state. Only `current`
changes during a version switch. There are no sibling version directories or
implicit user-data directories. Mutable runtime state that must survive a
switch is stored once under the install root and linked into each version;
sealed version roots never copy mutable state. Host process, supervisor,
control, update queue, and lifecycle-lock state lives at
`state/installer/host`. Lifecycle operations write outside the container only
to the install shim location selected by the invoked launcher and the existing
per-user Gateway registry and CLI diagnostic log. Uninstall removes
contract-owned entries, then removes the install root only when no foreign
entries remain. This supersedes the sibling-directory location below.
Cases: PC-001.5, PC-001.17, PC-003, S-023.10, S-023.16, S-023.17, S-050.5,
S-050.6, S-050.8, S-223.

### Version-root updates recover to the last healthy installation

Fresh installation creates a stable platform-root link and a versioned tree in
the `versions/` directory inside the user-chosen install root. Update
verification is offline while a host is running; starting a staged host could
bind the same service ports or open live project state. Update never restarts
services. It keeps the active root, last healthy root, and any tree still used
by a running host, pruning other version roots. If no healthy start was ever
recorded, the prior active root is the recovery root. A failed restart restores
that root; a successful restart records the new healthy root and then prunes
the former recovery root. Update, restart, and rollback refuse roots outside
this layout with a typed reinstall hint; they do not migrate legacy roots.
Uninstall removes the stable link and the entire owned version-root directory.
Cases: PC-001.5, PC-001.13, S-023.3, S-023.15, S-023.16, S-024.6,
S-050.5, S-050.6, S-223.

## 2026-10-09

### First-administrator disclosure is recorded after a successful result write

A secured install with a first-admin email and no supplied password generates a
password and seeds the administrator. The installer records disclosure only
after a result containing that credential was successfully written. Failures
before the result write leave the credential eligible for the next successful
install or apply result. A crash after the write and before the marker can show
the credential again on retry; avoiding that duplicate is less important than
avoiding lockout when the only generated password was never delivered. The
password remains in the platform secret store and is absent from the plan,
receipt, logs, and diagnostics. If the disclosure marker exists or the password
is absent, a later result gives the administrator's email and the exact
stop/recovery/start sequence without a password. `kb-create doctor --recover`
remains for account recovery after installation. Cases: PC-001, S-040, S-100,
S-222.

### Marketplace integrity pins may bypass registry freshness for the pinned artifact

For an urgent workspace security fix, add only the exact `package@version` to
`minimumReleaseAgeExclude` in the root `pnpm-workspace.yaml`, with the reason
recorded in the change. Remove the exception once the release-age window has
passed; do not use a package-wide wildcard.

The Marketplace npm source may exclude one exact package version from
`minimumReleaseAge` only when the request resolves to an exact version with
catalog integrity and pnpm records that same tarball integrity after install.
Marketplace coalesces versions for a package into one union selector and keeps
all unrelated selectors unchanged. Transitive packages remain subject to the
release-age policy. This supersedes the earlier rule that Marketplace never
edits package-manager configuration: Marketplace owns only its exact integrity
pin in `minimumReleaseAgeExclude`; kb-create remains the owner of sealed
platform `overrides`. The npm source writes the workspace file at the root it
installs into (normally platform root for adapters, or project root where the
npm source is used there); kb-create writes the sealed platform root. Cases:
S-054.11, S-220.1, S-220.4, S-220.5.

### Marketplace versions are immutable and installed versions only move forward

Cases: S-026.5, S-054.11, S-220.6–S-220.9.

A published package version is immutable. Republishing an existing version is a conflict; publishers must bump the version. The package identity is its exact version and integrity. Installing the same installed version with different registry integrity is treated as tampering and must not mutate the installed package or lock. Marketplace updates must resolve to a strictly higher version than the installed pin; equal and lower versions return a catalogued refusal naming the installed version. Plugin pins keep integrity and the optional platform signature as sibling fields so signature verification can be added without changing the lock shape. Signature verification remains a follow-up.

## 2026-10-07

### Credentials are kept per Gateway origin; the marketplace is a KB Labs Gateway

The official marketplace will be a hosted KB Labs Gateway in secured mode, using
the platform's own accounts, sessions, and API tokens. The CLI therefore keeps
saved credentials keyed by Gateway origin, uses each one only at the origin that
issued it, and lets a user stay signed in to several Gateways at once. Public
plugin installs need no credential. A team's private or paid plugins are fetched
by the host with the installation's marketplace credential, so members only
authenticate to their own platform. Author actions use a personal author
credential scoped to the author's plugin scopes; CI uses short-lived, scope-limited
publish credentials. Case S-216 is active; S-217 remains planned.

### Plugin lock keys are the manifest IDs

The canonical plugin identity is `id` from the package's `kb.plugin/3` manifest,
including its scope. Every platform and project marketplace lock uses that exact
ID as its plugin key; package names and shortened release-index IDs are not
alternate identities. The release-index sealer rejects a plugin artifact whose
ID differs from its manifest ID before producing a sealed index. CLI JSON
stdout contains one result envelope, while discovery diagnostics stay on
stderr. Cases: S-010.3, S-179.14, S-203.1.

### Offline plans show artifact resolution per artifact

`kb-create plan --offline` exposes the actual source selected for each resolved
artifact. An artifact is marked `resolvedFrom: "cache"` only when its
checksum-verified cache entry exists; the plan omits a resolved network URL in
that case. An offline plan with a missing or corrupt cache entry fails during
planning, before apply. Online plans identify registry resolution explicitly.
This keeps offline selection inspectable without treating the request flag as
proof of where the artifacts can be fetched. Case: S-181.4.

## 2026-10-01

### Project membership comes from the platform registry

`kb project add <path>` registers the canonical path regardless of whether the repository contains `.kb/`. The platform does not create files in the user's repository during registration, and a repository's `.kb/` directory is not the authority for whether it is a project. Project configuration and state ownership are tracked as separate follow-up work.
Cases: S-043, S-124, S-187.

### Adapters and LLM settings are platform-only

Adapter bindings, adapter options, LLM credentials, and model selection are
configured once in platform config and apply to every registered project.
Projects may attach plugins at project scope, but cannot configure or override
adapters. A project config containing `platform.adapters` or
`platform.adapterOptions` fails with typed code `KB_ADAPTER_PROJECT_SCOPE` and
an actionable hint to move those fields to the platform config. This removes
project-level adapter configuration from the config schema/loader, CLI, REST,
Studio, health, doctor, and user documentation.
Cases: S-017, S-018, S-048; S-200 is historical and superseded by S-048.

Installing an adapter from the Marketplace does not select it. The platform
owner explicitly binds an installed package with `platform.adapters.<slot>`;
the matching options, including the LLM model, stay under
`platform.adapterOptions.<slot>`. An adapter with a required model has no
implicit model fallback. Cases: S-292, S-293, S-294.

### Plugin settings are platform-owned and project-scoped

Plugin defaults are layered with platform defaults and per-project overrides.
Project config is stored by `projectId` in platform state; the platform never
reads project plugin settings from `.kb/kb.config.*` in the consumer
repository. `kb config` resolves project scope from cwd, Studio edits the
selected project, invalid values are checked against the plugin's declared
settings schema, and removing a project archives its config for restoration
when the same deterministic project ID is registered again. The SDK currently
has no plugin settings-schema declaration; use the existing manifest
`SchemaRef` for the planned declaration rather than adapter `configSchema`.
Cases: S-043, S-124, S-196, S-204.

### Cases are the product specification

The case catalog is the product truth for code, tests and docs. Work is case-first TDD: case → e2e claim (red) → integration and unit tests → implementation. See [ADR-0050](../adr/0050-product-cases-are-the-specification.md).

### Release scope: platform core plus the Commit plugin

Plugins don't ship with the platform. Users install them from the marketplace by choice. Release cases cover the platform core and the Commit plugin installed from the marketplace. Other plugins (Review, Mind, Agents, Release, QA, Inbox, ClickUp, Steward, DevLink, Site Tools, Quality) remain marketplace plugins outside the release contour; their roster will be decided separately.
Cases: S-010, S-011, S-012, S-047, S-123, S-160.

### Supported operating systems: Linux and macOS

Windows is not supported, so no Windows installer is shipped. A macOS journey lane is required once CI is available again.
Cases: S-053.

### No self-registration

The first administrator bootstraps the platform and has an offline recovery path (`kb-create doctor --recover`). Users join only through admin invites. Members see no user administration and are denied direct access to it. Machine registration for Workspace Agents is not human self-registration: it stays admin-gated and outside the first release. Workspace Agents serve remote project workspaces that are separate from the KB Labs platform host; local and secured installations use their platform-owned host and do not depend on Workspace Agent installation, registration, or connectivity.
Cases: S-100, S-104.6, S-105, S-106, S-107, S-108.

### Roles, invites, reset links and API tokens

- Two roles:
  - `admin`: everything, including inviting admins or members;
  - `member`: projects, plugins and workflows, with no user management.
- Admins can change roles. The last active admin can't be disabled or demoted.
- Invites are valid for 7 days, reset links for 24 hours, and both are single-use. Admins generate a reset link and share it themselves; email delivery comes later through the notifier adapter.
- API tokens inherit the user's role, can have an optional expiry, and are revocable.
Cases: S-101 to S-108.

### Built-in local adapter defaults

A built-in default adapter pack ships with the platform. Every capability that something local can serve without external dependencies gets a default: storage (filesystem), cache, logs, state and queues. LLM and vector store have no default, because a local one can't be guaranteed. Features that need them fail with a typed "adapter required" error and a `kb adapter bind` hint.
Cases: S-047, S-048, S-160.2, S-123.

### Commit plugin without an LLM

Generating a commit plan needs an LLM, so without a bound LLM adapter the Commit plugin returns the typed "LLM adapter required" error instead of silently falling back to a heuristic plan. The release journey binds a deterministic test LLM adapter through normal adapter configuration; that adapter is test infrastructure, not a product shortcut.
Cases: S-160, S-123.

### Scheduling: workflow, job, cron

- A **workflow** is an automation scenario, a **job** is a background task, and a **cron** is a schedule.
- A cron is its own entity in `.kb/crons/<id>.yml`: schedule, timezone (default UTC), enabled, and a target (`workflow: <id>` with input, or a job).
- Missed runs are not caught up.
- Crons are managed through `kb workflow crons list|enable|disable`, the Studio Crons page and `/api/v1/crons`. Plugin manifest crons stay.
- The old `.kb/jobs` inline-workflow schedule is removed without compatibility.
- A project with enabled schedules keeps its runtime warm.
- Workflow run records persist through the storage adapter.
Cases: S-044 and the cron cases.

### Workflow operations in the release

Cancel and rerun are release behavior. Restart-from-step and approvals are active but don't gate a release. Inbound webhook triggers are not supported: there is no public ingress, authentication or retry contract, so the unreachable `on.webhook` trigger shape is removed.
Cases: S-008, S-143, S-144, S-145, S-032 (historical).

### Project MCP

- Commands of installed plugins automatically become project MCP tools.
- In secured mode, access uses the user's API token with that user's role.
- Tool failures are `CallToolResult` values with `isError: true`, the ADR-0049 envelope as `structuredContent`, and a `"<code>: <message> — <hint>"` text line; protocol errors stay JSON-RPC errors.
- Project MCP is release; agent sessions and Workspace Agent registration for remote project workspaces are not. Local and secured project execution remains on the platform-owned host and has no Workspace Agent dependency.
Cases: S-045, S-140, S-141, S-142.

### Platform update and rollback

- Two compatibility policies:
  - `strict`: the exact release matrix;
  - `compatible`: semver ranges, the installer default.
- Update checks every installed plugin and adapter from the receipt and refuses, naming the one that would break.
- Updates move forward only. N+1 patch, N+1 minor, and matrix-admitted jumps across releases are supported; downgrades are refused with `KB_UPDATE_DOWNGRADE_REFUSED`. Rollback is recovery to a saved snapshot, not an update path.
- Update stages a side-by-side installation and verifies artifact checksums, materialized manifests, rendered config, and doctor checks before an atomic active-version switch. Before the switch, failure leaves the active installation byte-for-byte unchanged and removes the staged tree.
- Update never stops or restarts services. The old installed version remains intact until services restart and is retained as the rollback target. The result gives the exact restart command; status and doctor show running and installed versions plus pending services. A stopped host starts the new installed version.
- A failed health check after restart automatically restores the previous snapshot and starts the previous version. Manual rollback to a named saved snapshot remains supported.
- Plans and results list each component from -> to, release notes for each intervening release from the sealed index, download size, added/removed packages, phase progress, and durations. Each platform release entry carries markdown `releaseNotes`, keeping notes self-contained and available offline; release flow population belongs to r05 (see planned S-214.10).
- Update never interrupts work. Before restart, the platform-owned in-flight-work query returns workflow runs, service jobs, and long-command registrations as `{ kind, id, owningService }`, based on platform state rather than process inspection. Non-interactive restart refuses with `KB_RESTART_WORK_IN_FLIGHT` and a hint to wait or rerun with `--interrupt`; interactive mode asks whether to wait or proceed.
- Retain the active version, previous version, and at most two recovery snapshots. Prune older versions and snapshots only after the new version restarts healthy. Doctor reports disk use of retained versions and snapshots; there is no byte cap.
- The update result and status/doctor JSON share `pendingRestart: { services: [{ id, runningVersion }], installedVersion, command }`; it is absent when nothing is pending. Human output lists affected services and the command.
- `status` and `doctor` show the channel and the exact version.
- Installing and updating from the canary channel is supported.
Cases: S-023, S-024, S-052, S-053, S-194.

### Recovery hints on installed platforms

Error hints on an installed platform point to `kb-create status` and `kb-create doctor --platform-root <path>`. They don't point to `kb-dev`, which is a development tool.
Cases: S-125, S-100.

### Installed artifact manifests come from the sealed plan

`kb-create` materializes each selected package's `kb-create.manifest.json` from that artifact's config requirements in the sealed release index after every pnpm operation that can replace package directories, including install, update, and snapshot restore. The release tarball stays unchanged, so its published bytes and sealed checksum remain the same; doctor reads the exact metadata the installer resolved and recorded in its receipt. pnpm links `node_modules/<package>` into its virtual store, so a later `pnpm install` can replace that directory and remove launcher-written files.
Cases: S-054.2, S-024.5.

### Studio first tier

The first-tier Studio pages are the current dashboard (described as it is), analytics, observability, user administration, projects, workflows, the marketplace, and the Commit plugin page as proof that marketplace plugins load.
Cases: S-020, S-046, S-106 to S-108, S-120 to S-125.

### History retention

There is no retention policy for run history yet.

### Developer tooling comes last

kb-dev and kb-devkit are functionally solid and need cases and tests only. kb-deploy and kb-monitor need stabilization. Deployment and container cases (S-004, S-034 to S-038) stay planned and outside the release until that phase.

### One UX outcome contract across every surface

All TypeScript and Go CLIs and HTTP/MCP machine results use `{ok:true,data,meta?}` for success and `{ok:false,error}` for failure. Failures use the existing platform `ErrorEnvelope` and `KB_*` catalog; unknown failures use `KB_RUNTIME_UNEXPECTED` with a correlation ID and a stack only in structured logs. CLI exit codes are shared: 0 for a normally completed command call, 2 for invalid usage/input, and 1 for other operation failures. A normal return, including void, verifies completion of the command call only; any product postcondition is owned by its case. Human errors use one renderer for code, message, known cause, and next step. Registry-driven coverage is required across commands, HTTP routes, MCP tools, and Studio error boundaries.
Cases: S-203.

### Workspace CLI resolves configured adapters from the workspace

In a monorepo development checkout, configured adapter packages resolve directly from pnpm workspace package roots only when the platform-owned config contains `"platform": { "mode": "development" }`. This explicit marker is absent from kb-create's rendered installed-platform config; a retained `pnpm-workspace.yaml` does not enable workspace resolution. The root package does not mirror every adapter binding as a dependency, because that duplicates `.kb/kb.config.jsonc` and can drift. Adapter classification follows the KB manifest, and only configured platform adapters resolve from the platform workspace. A bound invalid package returns typed `KB_HOST_ADAPTER_UNAVAILABLE`; if the package is absent from both workspace and lock, the error directs the operator to `kb marketplace install <package> --scope platform`. An unbuilt workspace adapter returns the build command `pnpm build`.
Cases: S-179.5, S-179.6, S-179.7, S-179.8, S-179.9, S-179.10, S-179.11, S-179.12.

## 2026-10-02

### System CLI commands declare startup scope

Every registered system CLI command declares whether startup requires a
registered project. Plugin commands are always project-scoped because plugins
attach to projects (ADR-0052). Global help without a command and version are
platform-scoped global flags. `project show` is platform-scoped and resolves an
explicit reference itself, or looks up cwd when no reference is given; an
unknown cwd returns `KB_PROJECT_UNKNOWN`. Scope and auth exemption remain
independent declarations.
Cases: S-124, S-054.17, PC-002.6.

### Platform CLI authentication gate

The platform owns one deny-by-default authentication gate at each entry point. CLI wraps every system and plugin command before dispatch; only its platform-owned auth/help/version/bootstrap/diagnostic allowlist bypasses the gate. Plugins and services declare no auth metadata. The Gateway authenticates globally before routing to registered services, project runtimes, or plugin REST handlers; only explicit public routes pass anonymously. Unmatched Gateway paths reach the shared not-found boundary and return its catalogued 404, including in secured mode. Manifest-declared webhook routes are authenticated by their declared webhook verifier (secret, HMAC, or custom validator), not by a user session; undeclared paths cannot bypass the gateway gate by resembling webhook routes. MCP authenticates at its transport boundary before session or tool dispatch and retains HTTP 401 for unauthenticated clients. In all entry points, authentication precedes permissions and product preconditions. Local mode is a no-op. Authenticated authorization failures use `KB_AUTH_FORBIDDEN` with the permission the Gateway checked, or a catalog message that does not name a role when no permission is available.

A CORS preflight (`OPTIONS` with `Access-Control-Request-Method`) receives only a CORS response and never dispatches to a session, tool, service, or plugin handler; ordinary OPTIONS requests remain authenticated.

`/health/auth` is a self-guarded loopback operator route: the platform gate lets only this exact route reach its own checks for loopback peer, loopback Host, and absent forwarding headers. Every other caller receives the same HTTP 404 and catalogued `KB_RUNTIME_RESOURCE_NOT_FOUND` envelope as an unknown Gateway path (only `correlationId` may differ), before readiness is computed; no readiness details are disclosed. `/health`, `/health/adapters`, and `/ready` remain public because health probes need coarse readiness before login. `/auth/token` remains public because its client-credential body is the proof used to obtain a machine session. Public marketplace-registry package-list, package-metadata, and package-stats GET routes remain available without a user session; package visibility still goes through `canAccess`, using the optional identity forwarded by the Gateway when present.

Owner intent (2026-10-02): “главное сделать платформенно (чтобы все подключенные плагины сразу получали защиту от доступа) без необходимости добавлять что-то в потребитель. по сути для разных точек разная защита — CLI - общая обертка над всеми командами (до вызова команды идет проверка авторизация и только после доступ), gateway - тоже все запросы не публичные перехватывает и отдает ошибку до того как запрос дойдет до сервисов. ну и MCP аналогично”

Cases: S-007.4, S-041.7 to S-041.10, S-041.12, S-255.7 to S-255.10, S-045.5, S-104, S-140.6.

### Persistent adapter defaults and analytics persistence disclosure

"The idea is that the user has no headache at the base level and doesn't need to configure everything from scratch. Instead of an InMemory fallback, the minimum is FS/SQLite or something cheap and easy to install. No local databases with lots of replicas are needed, but later the user can replace adapters with the ones they need."

Fresh local and secured installs resolve the SQLite analytics adapter from the shipped platform release index, so a fresh install displays real aggregate stats with durable persistence and no volatility notice. If no persistent analytics binding resolves, the runtime can use its in-memory analytics buffer; Studio then states that those real stats cover only the current host process and reset on restart, and shows the catalog-owned `KB_ANALYTICS_PERSISTENCE_VOLATILE` hint for configuring a persistent adapter. Each adapter declares persistence through its structured stats capability; Studio does not infer it from provider names. Defaults are replaceable through `kb adapter bind <slot> <package>`; replacing a provider does not migrate or delete data held by the previous provider. An available persistent adapter must never be silently replaced by an InMemory fallback. OpenAI remains the implicit LLM provider; its adapter can construct without a key and reports `KB_ADAPTER_CREDENTIALS_MISSING` only when used. Missing credentials for optional capabilities are warning-severity doctor findings and do not make an otherwise healthy install fail; use reports the typed credentials error. Adapter manifests may declare required credential options as secret values with environment sources; these credentials may be missing at construction, while required structural options such as a service map exclude a provider from implicit defaults. Embeddings and vector store remain unconfigured and return typed adapter-required errors without configured providers. Durable account, workflow, KV, and document data survives a host restart. Doctor diagnosis is read-only; `kb-create doctor --fix` is the explicit repair operation for missing installed manifest projections. Cases: S-121.6, S-275.1.

The sealed base install includes `@kb-labs/adapters-openai` so the runtime can
select it through `defaultFor: { llm: ["llm"] }` without writing an explicit
`platform.adapters.llm` binding. Each `defaultFor` entry maps a platform slot
to package entry-point path segments; an empty array selects the package root.
With `OPENAI_API_KEY` unset, adapter list and doctor report the missing
credential as a warning; an LLM request returns the typed credentials error.
Cases: S-054.1, S-054.2, S-054.9, S-054.10, S-054.11, S-272.1.

### 2026-10-01: Explicit token kinds and lifecycle contract changes

Every JWT carries an explicit token kind. User access, user refresh, machine access, and machine refresh tokens use distinct `type` values, and each verifier accepts only its own kind. There is no compatibility for tokens issued before this contract. When an update crosses this contract change, saved user sessions become invalid and the CLI reports `KB_AUTH_REQUIRED` with the `kb auth login` hint so users can sign in again. Machine credentials are re-established automatically: hosts register and obtain fresh machine tokens on start, including after rollback to a release that does not recognize the new token contract. Cases: S-041.4, S-023, S-024.

### 2026-10-06: Saved user sessions survive same-contract platform lifecycle changes

A saved CLI user session survives platform update, rollback, and host restart while the token contract remains unchanged. If a host rejects a saved token, protected commands return `KB_AUTH_REQUIRED` with the login hint. The host machine connection still authenticates from stored machine registration credentials on every start. No legacy token compatibility path is retained. This supersedes the 2026-10-01 lifecycle expectation for updates that do not change the token contract. Cases: S-041.4, S-023, S-024.

### 2026-10-06: Diagnostic reports succeed and gates return structured findings

Commands whose purpose is to inspect and report (doctor, diag, logs diagnose,
registry diagnostics, and equivalent report commands) succeed even when they
find problems. Their result is `{status: "healthy"|"degraded"|"unhealthy", ...report}`
inside the success `data`, and they exit 0; this follows the existing doctor
decision that diagnosis is read-only. Gate commands such as validate and sync
that reject an operation return a catalogued failure envelope and put findings
in its `error.diagnostics` array (`code`, `message`, `severity`, optional
`path`, `line`, and `hint`). `error.details` remains a flat string map of
identifiers and must not encode objects or arrays as JSON strings. The shared
human renderer presents the same diagnostic records as a list.
Cases: S-203.1, S-203.2.

### 2026-10-06: Command handlers return data and throw typed failures

Every system and plugin CLI handler returns plain command data or a typed
plugin-contracts `CommandFailure`; the shared command boundary creates the
ADR-0049 result envelope exactly once. A handler returning a success-envelope
shaped object is a contract violation, and payload fields such as `ok` remain
payload data. Both handler types use the same `CommandFailure` for catalogued
operation failures. Known
actionable conditions retain their catalogued code and matching next-step hint;
only unexpected failures use `KB_RUNTIME_UNEXPECTED`. The platform
`toErrorEnvelope` is the only TypeScript error normalizer and accepts typed
platform errors through a shared structural contract without depending on
higher-level command packages. Structured findings use `error.diagnostics`;
error details remain a flat string map and are never JSON-encoded objects.
Cases: S-203.1, S-203.2.

### Platform members: core plugins only

The platform includes built-in capabilities: `workflow` (the CLI for the workflow service), `marketplace` (installing plugins) and `scaffold` (plugin authoring). Commit, Review, Quality, Release and Steward are marketplace plugins and are not platform members. This applies the 2026-10-01 release-scope decision to the release configuration (`release.flows.platform.platformMembers`) and to the journey candidate. Before this change, the journey candidate didn't install the workflow CLI at all, so `kb workflow …` was unknown on installed platforms.
Cases: S-006, S-008, S-010, S-160.

### 2026-10-01: Platform installs seal runtime peer dependencies

The platform release index includes every runtime peer dependency reachable
from its installed platform members and SDK, recursively. SDK peers are shared
platform copies for all plugins, so the platform install owns those artifacts;
plugins do not install their own copies. The release sealer derives this set
from the exact staged package manifests and published `dist` imports. Internal
imports must resolve through a declared dependency or a peer sealed in the
platform set; external packages resolve through the npm dependency graph.
Packages imported at runtime remain peers when the host provides the
shared copy; ordinary package dependencies remain dependencies. The SDK does
not bundle peer packages such as `shared-tool-kit` and `shared-command-kit` as
special cases.

The release sealer analyzes SDK exports except subpaths declared in
`kbLabs.release.nonRuntimeEntrypoints`; test and build helper subpaths are
omitted there, while new exports remain runtime by default. Optional SDK peers
are consumer-provided and are not platform members.
If a declared runtime entrypoint statically imports an optional peer, sealing
fails so runtime code cannot rely on a package the platform does not provide.

Cases: S-003.1, S-054.2.

### Adapter installs preserve sealed platform artifacts

Platform adapters remain installed in the platform root because runtime adapter discovery reads their package paths from the platform marketplace lock. Before adding an adapter, marketplace records exact `file:.kb/v2/cache/packages/*.tgz` dependencies as pnpm overrides, so pnpm cannot replace sealed packages while resolving the new adapter. Plugin packages continue to use the shared extension store at both scopes.
Cases: S-010.1, S-054.11.

### The gateway-to-service secret is required and installer-managed

`GATEWAY_INTERNAL_SECRET` is required by the gateway, REST API, and marketplace-registry in every mode because each service boundary denies requests without the shared value. A fresh local or secured kb-create install generates it in the private secret store, passes it to every protected service, and retains the same value through update and rollback. Container and team deployments provide the required variable through their deployment secret configuration; startup fails with `KB_CONFIG_SECRET_MISSING` when it is absent. Users of kb-create never enter this secret manually.
Cases: S-038.1 to S-038.7.

### Superseding decision: kb-create owns sealed artifact overrides

The installed platform's package-manager configuration belongs to kb-create,
which seals the release artifacts. Install and update write an override for
every sealed package to its exact cached `file:` archive; snapshots include
`pnpm-workspace.yaml`, so rollback restores the previous pins. Marketplace
never edits package-manager configuration. A platform without a required pin
gets a typed error directing its operator to `kb-create update` rather than an
automatic repair. This keeps direct and transitive instances of a sealed
package on the same artifact and makes lifecycle recovery deterministic.
Cases: S-010.1, S-054.11, S-054.12.

### One storage default

> **Updated by [2026-12-28](#retirement-of-6-redundant-adapters-27--21):** `@kb-labs/data-store` has been retired and removed from the workspace and Marketplace pool. `@kb-labs/adapters-fs` is the local/VPS default and `@kb-labs/adapters-s3` is the cloud storage option.

`@kb-labs/adapters-fs` is the only adapter that declares itself the default for `storage`. `@kb-labs/data-store` stays installable and bindable, but two defaults made install resolution ambiguous.
Cases: S-047, S-048.

### 2026-10-20: Keep implicit storage project-scoped

The fresh-install release config selects the filesystem adapter without writing
`platform.adapterOptions.storage`; the adapter manifest supplies its implicit
`<KB_HOME>/state/<projectId>/storage` path. A user-selected relative storage
path remains platform data and is configured explicitly.
Cases: S-048.2, S-054.1, S-054.21.

### 2026-10-20: Release defaults have a release-owned config source

The developer workspace config and the fresh-install release config have
different owners and purposes. `.kb/kb.config.jsonc` retains the explicit
workspace storage directory; `tools/kb-create/config/platform-release.jsonc`
is the release producer's source for the config sealed into a fresh install and
leaves implicit storage to the adapter manifest. Release tooling reads that
source directly instead of deriving it by filtering developer settings. Cases:
S-054.1, S-054.21, S-179.5.

### Marketplace plugins never mutate the sealed platform dependency graph

Marketplace plugin entry packages use the shared extension store at both project
and platform scope. The selected scope still controls the marketplace lock and
visibility; it does not decide whether pnpm may rewrite the installed platform's
package graph. Platform adapters remain installed in the platform graph because
the host resolves them as platform runtime providers. This supersedes ADR-0048
D1's platform-scope plugin placement, which predates sealed installed receipts.
Cases: S-010.1, S-123.1.

### Proposed: sealed service lifecycle after installation — needs owner confirmation

Recommend selective service installation from the platform's sealed release
index, with `kb-create service add|enable|disable` operating on the installed
receipt. Adding a service should resolve only artifacts in a verified index,
preserve the existing service set on failure, and record a snapshot before
changing the installation. Enabling or disabling a service should update the
host's managed service state and make its associated CLI plugin available or
unavailable with it where a service has an associated CLI plugin. Updates
preserve the installed service set and enabled states; rollback restores both
from the snapshot. Platform-root operators
manage local installs; secured-mode service changes require a platform
administrator. This avoids paying the package, install, and operational cost
of every official service on every install while retaining a convenient path to
add services later. Marketplace installation remains the plugin mechanism and
does not own service artifacts.

Cases: S-194. This is a proposal only; confirm the command and secured-mode
authorization surface before implementation.

### 2026-10-02: CLI config absence is valid; present broken config is an error

Platform and project config layers are optional. An installed platform can use
its built-in adapter manifests when it has no user-written platform config, and
a source checkout can omit `platform.mode`; absence does not imply malformed
configuration or trigger a setup error. When a config file is present but
cannot be read, parsed, or validated, CLI startup returns a shared typed config
error before running a command. It must not silently replace that configuration
with NoOp adapters. Adapter initialization degradation remains governed by
S-054.2 and is not covered by this config-load decision.

System logs query platform and host records without project registration.
Project-specific workflow log views remain scoped to their selected project.
`mcp config` stays project-scoped because its URL and result contain the
registered project identity. `docs generate-cli-reference` stays
project-scoped because it writes documentation into the project tree. The
simple `hello` command is platform-scoped because it reads no project state and
writes no project files. `config get`, `config set`, and `config show` are
project-context commands: their default/effective view includes project state,
while explicit `--scope platform|project` selects the corresponding user config
file from any registered project cwd. Platform adapter changes require an
explicit host restart, which `config set --scope platform` reports as the exact
next command.

Cases: PC-002.7, S-003.7, S-017.5, S-018.3, S-054.2, S-054.18, S-199.6,
S-201.1–S-201.2, S-203.7–S-203.8.

## 2026-10-08

### Plugin discovery fails closed on an unusable governance policy

An absent optional config leaves plugin governance unset. Once a config file is
present, an unreadable, malformed, or wrongly typed `plugins.allow` or
`plugins.block` policy is a discovery diagnostic and cannot be treated as an
empty policy. Discovery fails closed for marketplace-installed third-party
packages in the affected scope, while first-party, linked, and workspace
plugins remain available for development and platform operation. Plugin
manifests are recognized only through `kb.manifest` or `kb.plugin.json`; a
package entry point is not evidence that a package is a plugin. Declared
manifest modules export one named `manifest`; loaders, build emitters, and
diagnostic commands do not fall back to a default export or module namespace.
Entity kind comes only from the registered `schema` value. First-party status
comes from discovery provenance: workspace and linked candidates, plus entries
shipped in the platform-scope lock; npm package names do not grant an exemption.
Config diagnostics retain their original code and repair hint, followed by a
doctor command with the affected scope. The governance behavior is proved in
installed local and secured journeys with a registered project and the
marketplace-published `@kb-labs/e2e-analytics-emitter` fixture. Cases: S-203.25.

### CLI authentication has one session owner

The CLI auth-session owner selects a saved human session before a machine
credential when a caller accepts either kind. A caller that requires one kind
requests that kind explicitly; an unusable or wrong-origin preferred session
does not silently fall through to another identity. REST, platform auth
preflight, and SSE accept either kind, with the human session preferred. The
owner enforces issuing-origin isolation, refresh, verification, and safe
Gateway error decoding for every caller. Login and logout use the same owner.
Cases: S-005, S-031, S-041, S-042, S-100.

## 2026-10-07

### 2026-10-07: Human CLI passwords stay out of process arguments

`kb auth login` accepts `--password-stdin` for automation and prompts securely
when a human omits `--password`. Auth catalog hints show the login command
without a password argument. There is no password environment-variable
fallback. When no TTY is available, a missing required password is invalid
usage; the CLI exits 2 and gives the exact `--password-stdin` command. Cases:
S-007.4, S-010.6, S-031.4, S-041.6, S-041.7.

### 2026-10-07: CLI Gateway routing follows the installed platform root

The CLI resolves a local installed Gateway from the active platform root's
verified URL in `.kb/v2/receipt.json`. Only `KB_GATEWAY_URL` explicitly
overrides an installed receipt; `GATEWAY_PORT`, `GATEWAY_HOST`, and
`KB_NET_OFFSET` select the workspace listener only when there is no installed
receipt. The Gateway's public `/health/identity` response exposes only the
non-secret installation ID. A mismatch reports the local platform root and
both installation IDs, never a remote filesystem path. Client roots continue
to use their saved session Gateway URL.

The installation ID is generated once for a platform root, persisted as
`installation.id` alongside launcher secrets, and recorded as `installationId`
in every V2 receipt. Update, rollback, and restart preserve it;
the kb-create host launcher passes it to the Gateway as
`KB_INSTALLATION_ID`. An installed Gateway without a matching launcher identity
does not start. A receipt without this field is unavailable and must be updated
or reinstalled; the transaction-specific receipt `id` is not a platform
identity.

Saved user sessions and machine credentials may be used only with the Gateway
origin that issued them. If the selected Gateway origin differs, CLI API
calls do not send or refresh those credentials and return `KB_AUTH_REQUIRED`
with a login hint for the selected Gateway.
Cases: PC-001.12, S-054.12, S-203.22–S-203.23.

## 2026-10-06

### Enabled plugin identity must match its manifest

An enabled marketplace lock entry whose canonical package/plugin ID differs
from `ManifestV3.id` is invalid and contributes no commands or other entities.
Discovery retains a typed diagnostic, CLI unknown-command output points to
`kb marketplace plugins doctor --scope <scope>`, and plugin doctor lists the
failed enabled entry. No silent continue is allowed. Cases: S-203.21.

### Gateway authentication exposes only safe rejection categories

Protected Gateway rejections may include `details.reason` only from the closed
set `expired`, `invalid`, `unknown-issuer`, `inactive`, and `revoked`. Missing
or invalid credentials use `KB_AUTH_REQUIRED`; expired, revoked, and inactive
credentials use their catalogued actionable auth code. The Gateway logs the
same category with the request correlation ID. It never returns raw verifier
messages, token claims, token IDs, or secret material. Cases: S-203.20.

### Plugin command declarations have one shared schema

The `@kb-labs/plugin-contracts` CLI declaration schema is the source of truth
for the SDK authoring types, CLI registration, and discovery. CLI flag names
use lowercase letters, digits, and hyphens; choices apply only to string
flags. Invalid first-party declarations fail the workspace manifest test and
enabled invalid plugins receive a retained discovery diagnostic. Discovery
and CLI execution use one handler-path resolver. Cases: S-203.21.

### Gateway credential failures use catalogued actionable codes

Missing and invalid credentials remain `KB_AUTH_REQUIRED`. Expired access
credentials use `KB_AUTH_TOKEN_EXPIRED`; revoked sessions and inactive users
use their own catalogued codes. Safe `details.reason` values remain available
for automation. The CLI renders the returned catalog envelope and fills its
Gateway URL template from the saved auth context. KB-signed JWTs use an
explicit issuer; tokens without that issuer require a fresh login. Cases:
S-203.20.

### macOS user temp directories are valid plugin workspaces

The hardcoded filesystem boundary denies operating-system paths such as `/etc`,
`/usr`, and system-owned `/var` content. macOS places the current user's private
temporary directory under `/var/folders`, often exposed through `/var` while
resolving to `/private/var`; that directory is valid project cwd and output
storage. Resolve paths through symlinks before checking the boundary and exempt
only paths inside the canonical macOS user temp directory. Other `/var` paths
remain denied.
Cases: S-210.

### Product analytics excludes raw adapter operation telemetry

`IAnalytics` stores product actions and usage that answers a product question.
Raw cache, storage, and vector-store calls are adapter telemetry and must not
be written as analytics events. LLM and embeddings events remain because their
usage and cost inform product usage. Adapter errors belong in contextual
operational logs; operation counts and latency belong in metrics where the
runtime exposes a metrics registry. The current core platform has no shared
adapter metrics registry, so it does not synthesize analytics or per-call log
events as a substitute. Local SQLite analytics retains 90 days by default;
`platform.adapterOptions.analytics.retentionDays` overrides the age in days.
Cases: S-002, S-121, S-191.

## 2026-10-07

### Team members install a client profile

`kb-create apply --service-profile client` installs the CLI and the user's
`kb` shim without declaring services, writing host runtime configuration, or
starting a host. The client profile shares the installer with host profiles
and uses the existing shim ownership rules. The single-host guard applies only
to profiles that run a host, so client installation succeeds beside a running
host. `kb-create status` and `doctor` report `profile: client` as healthy without
expecting a host. The member then signs in with `kb auth login --gateway-url
<url> --email <member>` and uses the secured team Gateway. Cases: S-005.1,
S-005.6–S-005.7.

### One `kb` command belongs to one live platform root

The user has one managed `kb` command. Shim ownership is the validated
installation identity, so an install root, its `current` path, and its active
version path identify the same owner. Applying another platform leaves the
shim with its current owner while that installation has a valid V2 receipt.
Apply takes the shim when it is absent, already points to the requested
installation, or points to a managed target whose receipt is no longer valid.
JSON reports the canonical installation root when apply leaves the shim in
place, and human output gives the direct CLI path for the new root. Uninstall
removes the shim only when the uninstalling installation owns it; uninstall
does not guess a replacement owner. A target that cannot be mapped to a
validated installation is foreign and remains untouched. Doctor names the link
and target, explains why it is foreign, and tells the user to inspect it before
removing that exact link and running doctor fix for the intended installation.
User-owned files at the shim path are never modified. The decision is enforced
at the shared `shim` ownership boundary used by apply, uninstall, and doctor.
Cases: PC-001.10–PC-001.11, S-025.9.

### Installed host roots receive distinct Gateway addresses by default

When a machine installs another host profile without `--gateway-url`, kb-create
reuses the release Gateway address if no installed root claims it. Otherwise it
allocates the next free 100-port Gateway origin. The allocated origin is stored
in the resolved plan and receipt; host-managed and project-runtime modules use
ephemeral loopback addresses and their catalog port metadata does not reserve
or shift listener ports. Explicit service transport URLs for declared external
services remain unchanged. A stopped root retains its Gateway claim; only uninstall releases it.
Update, rollback, and restart preserve the allocation. The
shim identifies only its current owner, and the host PID record identifies
only a currently running root; neither enumerates installed roots. Project
registry entries do not identify platform roots. A machine-level launcher
registry therefore records all successfully applied root and Gateway pairs for
subsequent allocations. An occupied port owned by a non-KB process fails
planning with `KB_INSTALL_PORT_IN_USE` and a `--gateway-url` hint. An explicit
`--gateway-url` remains the operator override. Cases:
PC-001.10, PC-001.12, PC-001.16.

### 2026-10-30: automatic Gateway allocations stay within the local port domain (superseded 2026-12-11)

When kb-create selects a Gateway address automatically, it uses 100-port
boundaries from 4000 through 9900 and accounts only for installed Gateway
origins and the actual Gateway listener. This historical decision was
superseded on 2026-12-11: internal runtime modules bind ephemeral loopback
addresses, and explicit external service transport URLs are preserved without
being derived from the Gateway port. Explicit `--gateway-url` remains the
operator override. Cases: PC-001.10, PC-001.16.

### 2026-12-11: installed runtimes expose only the Gateway listener

The host Gateway is the platform's only externally reachable listener.
Host-owned modules and project runtimes bind ephemeral loopback addresses and
publish their actual addresses through service transport at runtime. Installer
port preflight, automatic allocation, and Gateway URL configuration operate on
the Gateway only; manifest service port fields remain catalog metadata and do
not reserve or shift ports. An explicit `serviceTransportURLs` value for a
declared external service is preserved exactly and is not offset from the
Gateway address. Explicit Gateway URLs are accepted when they are valid loopback
origins with a bindable TCP port. Cases: PC-001.16, PC-001.20, S-348.4.

### Destructive confirmation without a TTY is invalid usage

Destructive `kb-create` operations require explicit `--yes` when no terminal is
available. Missing confirmation is invalid command usage and exits 2; a
terminal cancellation remains an operation cancellation and exits 1. A shared
confirmation boundary applies this rule to uninstall, rollback, and account
recovery before any destructive action runs.
Cases: S-050.3–S-050.4, S-024.4, S-203.12.

### Required interactive input never uses a silent default

When a CLI or plugin asks for required input and its execution context has no
interactive responder, it fails with `KB_RUNTIME_INPUT_INVALID` instead of
accepting a prompt default. CLI prompts without a TTY exit 2 and give the exact
command for supplying input through a supported flag or stdin. Plugin prompts
in workflow, Studio, REST, MCP, and worker execution fail at the prompt
boundary; callers must pass the value as explicit workflow or request input.
Cases: S-041.6, S-215.1.

### Release compatibility versions

The first release stamps one lockstep version across platform packages, the SDK,
and release binaries. The `kb.release-compatibility/2` matrix is the only
compatibility gate: the release index records each artifact's actual version and
its exact relations, and the catalog accepts a candidate only when those
relations are present. Independent versions later are a release-flow data
change; the installer, catalog, and index preparer do not add a second equality
rule. Cases: S-214.8–S-214.9.

## 2026-10-09

### Per-root host lifecycle starts cleanly

V2 host process state belongs to its platform root. Existing host processes
tracked only by the former shared `~/.kb/launcher/host.pid` location are not
migrated into per-root state; users must stop and start those hosts with the
current launcher. No compatibility reader or migration shim is maintained.
Cases: PC-001.10, PC-001.12, PC-001.16.

## 2026-10-11

### Project registration belongs to the user after bootstrap

A first install registers its selected project through the Gateway as the first
administrator created by that install, without saving a CLI session. Local and
secured installs use the same host-owned project API. Later install/apply calls
may keep the recorded project selection or omit it; a different non-empty
selection is refused before apply so the user can authenticate and register it
explicitly. Duplicate registration of the same canonical path returns the
existing record unless a conflicting name was requested. Update never
registers projects. Cases: S-124.14, S-187.9–S-187.12, S-224.1.

## 2026-10-12

### Project identity is owned by the registry

The installer preserves the selected project path as an absolute lexical
spelling and sends it to the Gateway project registry. The registry owns the
project ID and canonical path; the receipt stores the selected spelling and
both registry values, and success output uses the registry identity. On a
later install/apply, a non-empty selection matches only when its absolute
lexical spelling equals the receipt's selected or canonical path. Other
spellings, including aliases that resolve to the same directory, are refused
before apply and can be settled through `kb project add` and `kb project show`.
Receipt schema v3 requires this identity for projects selected by the prior
install; older receipt schemas are unavailable and must be reinstalled with the
current launcher rather than guessed or migrated. Cases: S-187.10–S-187.12,
S-224.3.

## 2026-10-13

### Bootstrap credentials end with their first disclosure

The generated first-administrator password is a one-time secret. The result
writer records disclosure and erases both stored password names in one atomic
replacement of the shared secret file. A completed install may use the
credential only until that disclosure is recorded, which includes retrying
first-install project registration after a failed result. Recovery generates a
replacement and shows it without storing it. Later install/apply/update/rollback
operations never log in as the first administrator. Only the original install
invocation may use the credential to register its selected project. A receipt
with project identity confirms that install recorded registration; without
that identity, a later command succeeds with a notice and the exact commands
for the user to register under their own login. Cases: S-100.1, S-100.2,
S-222.11–S-222.12.

Only an installer-generated first-administrator password is serialized once
to disclose a credential the user cannot otherwise know. When the operator
supplies that password through a secret reference, the result reports
`firstAdmin.state="supplied"` and the administrator email without a password
field; the value and source environment-variable name never enter installer
output or persisted artifacts. The provenance is stored atomically with the
bootstrap password and survives retries until the successful result removes
the supplied value. Cases: S-100.1, S-181.3.

### S-203.26 verifies plugin failure correlation through the installed boundary

A plain error thrown by an installed plugin command is governed by S-203.3 and
returns `KB_PLUGIN_COMMAND_FAILED`, names the plugin and command, and carries a
correlation ID. S-203.26 therefore uses a packaged journey fixture plugin to
prove the second-process structured-log round trip for that contract. Uncatalogued
platform failures remain `KB_RUNTIME_UNEXPECTED` and are tested at the platform
error boundary. Cases: S-203.3, S-203.26.

## 2026-12-10

### Studio Marketplace opens on installed packages

Studio's Marketplace page opens on the selected project's installed plugins and
the platform's installed adapters. Project plugins can be enabled, disabled, or
removed from that view; platform adapters are read-only there. **Browse
available plugins** opens the existing Gateway plugin-registry projection and
its detail pages at `/marketplace/catalog`; this is not the public Registry
package catalog, which remains a separate capability. The legacy `/plugins`
route remains available for package-spec installation and error recovery even
when it is not shown as a separate sidebar item. Failed inventory requests
remain visible as unavailable states with retry. Cases: S-120.1, S-120.9,
S-182.1–S-182.8.

### Import only owner-proven legacy workflow history

Legacy unscoped workflow records are copied into project-scoped history only
when the daemon can prove the registered project root and the built-in
filesystem adapter's default project-private state path. Import validates each
record, preserves the source, and records a durable per-run decision so a
rollback does not restore a run that was later deleted. Explicit custom storage,
symlinks, malformed records, and conflicting scoped records are not imported.
This covers stored workflow history only; log and live event backends need
separate project-scoped isolation. Cases: S-198.9–S-198.10.

## 2026-12-11

### Marked platform checkouts use a separate project marketplace lock

A KB Labs source checkout marked by `.kb-platform-launch.json` may serve as a
project under another platform. Its canonical `.kb/marketplace.lock` remains
platform-owned, including adapter entries. Project-scoped Marketplace state
uses `.kb/marketplace.project.lock` and its matching manifest cache; the marker
selects the alternate location before any file is created. Ordinary projects
continue to use `.kb/marketplace.lock`, and same-root project operations retain
the established platform-owned behavior. `kb-create` continues to manage only
the canonical platform lock. Cases: S-179.36, S-179.50–S-179.51.

## 2026-12-15

### Resolve project context at the entry boundary

The target is one project identity and registry across Studio, CLI and MCP.
Studio uses its shared project selector, the CLI resolves the registered project
from its working directory, and an MCP connection identifies its project in the
project-scoped endpoint. The platform validates the identity and access and
passes project context to execution; services, plugins and asynchronous work
retain that context rather than independently choosing another project.
Platform-scoped operations do not require a project. A project-scoped operation
must fail clearly if the project cannot be resolved. This is a target contract;
existing paths still need migration and verification. The interaction diagram,
scope and migration notes are in [project context flow](../architecture/project-context-flow.md).
Cases: S-021, S-043, S-045, S-124, S-196, S-198, S-337.

The owner requires the project-context migration cases to gate the release,
including Studio workflows, Marketplace, CLI/MCP, background work, analytics
and Agents. Case implementation status and release evidence are tracked
separately; planned or failing behavior is not treated as verified.
Cases: S-021, S-045, S-182, S-196, S-198, S-201, S-337.

### Studio separates personal, project and installation scope (2026-12-15)

Settings belongs to the current user. A project maintainer sets project rules
and plugin overrides in the selected project's context. Developers use plugin
features in the workspace alongside dashboards, Activity, logs and metrics.
Administration owns platform configuration, including adapter bindings,
installation diagnostics and secured tenant user management. Use existing
permissions for each capability. These responsibilities introduce no new roles.

Local Studio offers platform diagnostics. Its local identity cannot manage
human accounts. Hide unsupported links and explain the limitation on direct
entry before fetching records. Preserve existing diagnostic URLs. Only expose
tools that are available. Project rule editors and platform configuration
forms have their own delivery schedules.

Platform overview, adapter bindings, configuration and the Gateway API
catalog require `platform-settings:read` in both Studio and the Gateway.
The installation supplies these read-only views. The selected project cannot
override their contents. The Gateway returns only approved display options
and withholds other values before sending the response. The catalog displays
documented methods and paths without running them.

Cases: S-106, S-108, S-120, S-183, S-196, S-362.

### Marketplace separates discovery from installation scope (2026-12-15)

Installed and Discover replace the separate browse entry points. Keep source
identity and trust checks when presenting one search across catalogs. Package
kind determines the target, available actions and detail fields. A plugin
belongs to the selected project. An adapter installs on the platform and
requires separate configuration. Unsupported kinds have no install action.
Add future kinds through the same model when their delivery contracts exist.
Preserve existing links and selection across detail navigation.

Cases: S-120.9, S-182, S-342. This supersedes the December 10 browse controls.

For the shared development root in S-179.36, the plugin inventory reads
the platform-owned lock and retains platform scope on every entry. This
read projection grants no mutation rights. Distinct project roots keep
their independent lock rules. Case: S-182.13.

### Studio uses a section rail and a contextual panel (2026-12-15)

The project switcher and global destinations stay on the rail when the
panel closes. The panel groups related destinations and plugin pages.
Selecting a section opens its last available destination for the current
user and project, or its first accessible page. The URL determines the active
section and panel, including after reload and browser navigation.

Home contains Dashboard, Activity and Projects. Workflows, Observability
and Analytics keep their own pages.
Only Apps groups the pages contributed by manifests. Saved custom categories
apply inside Apps. Marketplace keeps catalog destinations and recent packages
in its panel and type filters in the page.

Settings contains personal preferences. Platform configuration belongs to
Administration. Both use the same section navigation. Tabs within an object
can switch views of that object. Help lives in the panel. Studio has no global
status bar. Gateway issues remain visible in the health banner.

See S-362.1–9, S-120.1–4 and S-182.1.

### 2026-12-15 · Project reports and pinned apps

The Analytics plugin owns spend comparisons and presents the same report
through Studio, CLI, REST and MCP. Publishing telemetry grants no read
permission. A plugin can request bounded aggregates for declared event types.
The project plugin owns the Analytics pages and replaces the former Studio routes once their cases are covered. S-121.1–10.

Users can pin accessible manifest applications to the rail through Navigation
settings. Unpinned applications retain their saved sections in Apps.
A pin never grants access or creates a second destination. S-362.10.

### 2026-12-19 · Observability console surfaces fleet telemetry and correlated logs

Studio's `Observability → Metrics` page aggregates canonical `kb.observability/1`
snapshots (Gateway + Project REST), Gateway `/health` adapter/upstream topology
and warm project runtimes, interval traffic/error/latency history, accurate
cumulative-histogram bounds, real per-plugin and merged operation metrics with
drill-down links into filtered Logs, State Broker cache stats, and copyable
scrape endpoints. `Per-Tenant` metrics appear only when more than one tenant is
present.

`Observability → Logs` opens in `History` mode by default without starting an
idle Live SSE stream, syncs severity (including `fatal`), service, plugin,
correlation ID, `reasonCode`, search, and range filters with URL query params
and dismissible chips, and opens a structured right-hand Log Inspector drawer
with correlated related logs and one-click filter actions while preserving
keyboard row expansion (`S-270.7`). Cases: S-378.1–5, S-270.7.

### 2026-12-19 · Apps sections

Plugins declare one optional navigation section in `studio.navigation.section`
from the closed SDK constant `STUDIO_NAVIGATION_SECTIONS` (`work`, `delivery`,
`insights`, `knowledge`, `integrations`, `other`). Unknown or omitted values
resolve to `other`; plugins cannot invent new sections. Studio owns uniform
rendering inside Apps: fixed section order, alphabetical Apps inside each
section, empty sections omitted, an icon or letter monogram on every App row,
collapsible multi-page Apps with indented child pages, an automatic `Filter
apps` field when more than 8 Apps are shown, and a `Manage apps` link to
Marketplace.

Personal navigation settings stay in local storage and store only differences
from the default layout: `pinnedKeys`, `customSections`, `sectionOrder`,
`placement`, `hidden`, and `expanded`. Legacy saved `categories` migrate to
personal sections on load and import. This supersedes "Saved custom categories
apply inside Apps" above. Cases: S-362.10–12.

### 2026-12-15 · Analytics belongs to the project plugin

The Analytics plugin contributes Overview, Events, LLM and Embeddings to the project Apps navigation. Its pages use the selected project and shared Studio controls. The former /analytics routes are retired. Event type trends compare the last seven UTC days against the preceding seven days. Durable and volatile persistence notices retain their existing meaning. Cases: S-121.1–8, S-275.1.

### 2026-12-15 · Project thread tools

[ADR-0060](../adr/0060-agent-thread-tools.md) defines ordinary agent tools
for authorized session inspection, messaging and reviewed compaction. Studio
and the tools share a project-scoped context projection. Inspection never
starts work. The project-shared pilot uses platform project scope and existing tool policy
in all modes. Per-thread access control and multi-user ownership are outside
the pilot.
Cases: S-373.1–6, S-370.7.

### 2026-12-15 · Agent report completion

Ordinary agent reports complete without a separate model judgment of answer claims. Required reads, corrections and plans remain enforced deterministically. Studio shows working feedback during execution. Cases: S-364.22, S-364.24.

### 2026-12-15 · Sparse public agent updates

For complex tasks, agents may share up to two short, distinct public findings
and next directions in their existing model responses. Simple answers need no
update. Private reasoning stays hidden. Updates require no additional model
requests and the final answer remains available for copying.
Cases: S-364.27.

## KB Labs packages use the KB Labs npm registry

Platform releases and Marketplace-owned `@kb-labs/*` packages publish to and resolve from `https://npm.kblabs.ru`. Fresh installed defaults use that registry. External packages use its npmjs uplink. Never fall back to npmjs for @kb-labs/* packages. Explicit registry overrides and historical sealed URLs remain supported. Cases: S-300.1, S-375.1, S-375.6, S-285.14.

### 2026-12-21 · Test layer boundaries and legacy Python Journey freeze

Every new or updated test goes into exactly one layer according to the boundary table below:

| Layer | Where | What belongs here | What does NOT belong here |
|---|---|---|---|
| **Unit & In-Process Integration** | `<pkg>/__tests__`, Go `*_test.go`, `services/host/app/src/__tests__/secured-host-smoke.integration.test.ts` | Pure logic, parsers, schemas, security unit checks, single-service & in-process host perimeter smoke (<10s, runs on every PR). | Full browser UI flows, Docker compose stacks, `kb-create install` from tarball/registry. |
| **Domain E2E** | `e2e/<domain>/` (Playwright against pre-booted secured Docker platform) | Single-domain HTTP/WS/SSE/MCP/UI **contracts, edge cases, status codes (`400`/`401`/`403`/`404`/`409`/`429`), RBAC/permissions, multi-tenant isolation, CSRF/OAuth/cookies, Studio widget rendering**. | `kb-create` install/upgrade/rollback, fresh-machine bootstrap, cross-release compatibility. |
| **User Journeys (canonical)** | `tools/kb-journey/suites/**/*.journey.yaml` & Go suites | **End-to-end user lifecycle from a clean machine** (`S-###` release cases): `kb-create install` (local & secured), upgrade/rollback/doctor, `kb marketplace install/sync`, authoring/linking a local plugin, real CLI + Studio chains (`commit`, `workflow`, `mind`, `ops`) across Linux & macOS. | Exhaustive HTTP status-code matrices or low-level API edge cases (those live in Domain E2E or integration tests). |
| **Legacy Python Journey** | `e2e/journey/` | **FROZEN** — keep existing cases passing until Stage 3 Go `kb-journey` cutover deletes it. | **NO new tests, fixtures, or step modules ever.** |

New release-case claims go exclusively into `tools/kb-journey/suites/` (declarative YAML or binary-backed Go suites) or Studio E2E specs wired into the journey runner. Existing Domain E2E claims outside `tools/kb-journey` (for example `S-220.7`, `S-228.1–2`, `S-268.24`, `S-293.1–3/5`, `S-338.1–3/7–8`, `S-340.1`) stay in place until explicitly migrated without losing coverage. `e2e/journey/` accepts only maintenance fixes required to keep existing suites green until Stage 3 deletion. Affected cases: S-220.7, S-228, S-262, S-268, S-292, S-293, S-338, S-340, S-375.

## 2026-12-23

### Exclude `@kb-labs/viewer` from official Marketplace plugins and split Journey shards into `core` vs `plugin`

- **`@kb-labs/viewer` moves to internal/excluded plugins.** Official Marketplace product plugins are now **7**: `@kb-labs/commit` (default launcher canary), `@kb-labs/mind`, `@kb-labs/agents`, `@kb-labs/review`, `@kb-labs/release`, `@kb-labs/ops`, and `@kb-labs/analytics`. `@kb-labs/viewer` is listed under `marketplace.excludedPlugins` in `tools/kb-create/config/platform-release.jsonc` and rejected by official Marketplace release allowlists.
- **Core vs plugin Journey shard tiers.** `kb.journey-shards/v1` adds optional `tier` (`core` | `plugin`) and `plugin` (`@kb-labs/<name>`, allowed only when `tier: plugin`) metadata. Core shards verify the Platform Core, Launcher, and default canary plugin (`@kb-labs/commit`), while `tier: plugin` shards run isolated against CoW clones of the immutable core snapshot so plugin regressions are reported separately from platform core stability. The Release Readiness Scorecard will aggregate fail-closed `kb.qa-case-run/v3` evidence across tiers and OSes.

Affected cases: S-375.

## 2026-12-26

### Asynchronous event triggers, Platform App ingestion, Studio UX, and Marketplace TriggerTemplates (post-Release-1)

- **Workflow remains the sole execution engine.** No second automation engine, external message broker (Kafka), separate campaign engine, custom Turing-complete rule DSL, or platform-invented "autonomy tiers" are introduced. Users declare desired approvals (`builtin:approval`), permissions (`AutomationGrant`), and limits (`Subscription`) explicitly.
- **Standalone `Subscription` entity & operator-confirmed YAML import.** Consistent with `.kb/crons/*.yml`, `Subscription` is separate from `WorkflowSpec`. The runtime source of truth is an indexed Control-Plane DB collection (scale-to-zero lazy wake-up + mobile Studio PWA with `0` nodes online). `.kb/triggers/*.yaml` imports strictly via operator-confirmed preview with CAS revision checks (no silent Git-to-DB overwrite or auto-re-enable of paused triggers).
- **Zero-trust ingress boundaries.** Webhook `Connection`s (`POST /webhooks/v1/{connectionId}`, durable dual-secret rotation, header/body idempotency + optional timestamp/body-hash replay protection, provider source bindings) and `Platform App` tokens (`kbl_app_*` on `POST /api/v1/events/emit` reusing existing `PermissionSpec` **`events.publish`**) authenticate provenance only. Server assigns `source`, `tenantId`, and project scope; authoritative system namespaces (`marketplace.*`, `workflow.*`, `metering.*`, `system.*`) are hard-blocked for `Platform App` callers. No `x-kb-namespace` header is trusted from external callers.
- **Durable Inbox + `IEventBus` wake-up hint.** Atomic persistence and dedupe commit in Control-Plane DB *before* `202 Accepted`. Formal `Delivery` state machine: `pending → admitted | retry | dead_letter | suppressed | rejected | expired`, with atomic dispatcher claim/CAS, `maxAttempts`/exp backoff/`ttlMs`/`retentionDays`, periodic sweep fallback when `IEventBus` hints drop, and `browser-operator`-only audited `replay`. `lease-queue` remains strictly for `kb-node` execution leases.
- **`ExecutionAuthority`, `builtin:shell` containment & FinOps `admission.pause`.** Typed `ExecutionAuthority` (`interactive | automation`, `AutomationTriggerKind: 'cron' | 'webhook' | 'event'`) propagates across child workflows and long pauses. Autonomous `builtin:shell` is denied by default unless explicitly granted (`shell: { allow, runtime: 'sandbox' }`) isolated from Control Plane/Vault. FinOps guards use narrowly delegatable `admission.pause` (`admissionPausedBy: 'finops'`), acting as next-window circuit breakers without mutating `Subscription` config/grants. Anti-loop covers both `A → A` and `A → B → A` (`causationDepth`).
- **Marketplace `candidate → stable` CAS promotion & `TriggerTemplate`.** Registry emits `marketplace.package.published` via outbox on `candidate`; promotion uses atomic CAS (`expectedChannelRevision` + `integrity`) so stale reviews never downgrade `stable`. Marketplace workflow packages may ship portable `triggerTemplates` (zero secrets/connections/active grants); install never auto-enables a trigger, and upgrades adding permissions pause the trigger behind the Permission Diff Gate (`ADR-0064`).
- **Studio IA & UX.** Internal jargon stays hidden behind `Administration → Connections`, `Workflows → Triggers` (unified `Events` + `Schedules`, 1-click auto-derived permissions, `Send test event` dry-run, `Deliveries` tab + `Replay`), `kb_trigger_propose` (`operatorOnly` Proposal Card mirroring `ADR-0068`), and `Activity` Async Command Center (`Needs decision` Evidence Cards, RBAC-filtered `correlationId` rollups, `Resolved overnight`, `Attention`) with Desktop + Mobile PWA (`390×844`, `0` nodes) and EN/RU parity.
- **Scope.** Post-Release-1 cloud/async architecture (`ADR-0071`); Release 1 `local` mode remains unchanged.

Affected cases: S-440, S-441, S-442, S-443, S-444, S-445, S-446, S-447, S-448.

## Unified actor-attributed logs and durable audit trail in a single logs store

- **Single physical collection (`logs`) with two write modes:** All operational logs and mandatory audit events are stored in the single `logs` collection in `IDocumentDatabase`. Operational logs use buffered `ILogger`; mandatory security, IAM, MCP, and execution audit events use direct awaitable `append(record, { tx? })` supporting `IDocumentTransaction` (preserving ADR-0063 rollback and post-rollback denial semantics and D49 synchronous MCP audit confirmation). `SecurityAuditStore` and `PlatformAuditStore` become thin facades writing directly to `logs` with no legacy dual-read or migration layer.
- **Trustworthy provenance and actor/executor split:** Every record carries platform-owned `origin: 'platform' | 'plugin'` (never overridable by plugins). Context inheritance (`INHERITED_FIELDS`) locks `tenantId`, `projectId`, `actorId`, `actorType`, and `actorLabel` parent-first, while per-event fields (`event`, `outcome`, `targetType`, `targetId`, `targetLabel`, `executorType`, `executorId`, `credentialId`, `errorCode`) are never inherited across child loggers. Actor (`user | machine | automation | system | anonymous | local`) is always separated from executor (`plugin | service | worker`). RBAC mutations record compact `{ added, removed }` permission diffs with secret redaction (`INV-08`).
- **Signal-to-noise rule for plugins:** Platform audit records (`origin: 'platform'`) cover auth, RBAC/IAM/`AutomationGrant` mutations (`allow` and `deny`), `POST /api/v1/execute`, CLI command executions, `mcp.tool.call`, workflow start and terminal completion, mutating plugin REST calls (`POST`/`PUT`/`PATCH`/`DELETE`), and any `401`/`403` denials (including on `GET`). Successful read-only `GET` plugin routes remain in actor-enriched operational logs without flooding audit.
- **Declarative retention via per-record `expiresAt`:** `log-document` stays domain-agnostic. It resolves `retention.rules` (*first match wins* with sensible defaults, fully overridable in `kb.config.jsonc` under `adapterOptions.logPersistence.retention`) at write time and persists `expiresAt`. Cleanup deletes `{ expiresAt: { $lte: now } }` in batches under a single host/lease owner.
- **Deployment invariant:** Host/Gateway, project-runtimes (REST, Workflow, MCP), and Docker Compose services share a single persistent `documentDatabase` in secured and multi-project deployments. Missing persistent storage is surfaced honestly as degraded state in UI/diagnostics rather than silently pretending durability.
- **Permissions and scoped reading:** Introduce `audit:read` (org + project scope; granted to `org-admin` and `project-admin` built-ins) and `logs:read` (org + project scope; granted to `org-admin` and `project-admin`). All log read endpoints (Gateway `GET /api/v1/admin/logs`, `GET /api/v1/admin/logs/export`, and all 7 REST `/logs*` routes) route through a single `ScopedLogReader` backed directly by persistence (cursor pagination, no 2000-row `HybridLogReader` cap, mandatory `tenantId`/`projectId` scoping, and AI summarization excludes `origin: 'platform'` security events).
- **Studio and CLI UX:** Studio adds `/admin/audit` (EN/RU, Collection & Inspector archetype, 0 primary CTAs, URL-synced filters with `actorId` user picker and windowed search, server-side streaming `Export JSON` with explicit cap/truncation notice, honest 6 states including local mode banner, desktop/tablet/mobile parity without horizontal scroll on `390px`, and inspector link to correlated technical logs gated on `logs:read`) plus `Actions | All logs` mode in project `/observability/logs`. CLI extends `kb logs query` with `--actor-id`, `--event`, `--outcome`, `--target-id`, `--json` (routing through Gateway in secured mode).

Cases: S-479 (related: S-253, S-270, S-378, S-400, S-401, S-402, S-403). References: ADR-0049, ADR-0061, ADR-0062, ADR-0063, D49.

## 2026-12-29

### Users choose where the agent runs and keep control of activation

- [S-468](../qa/scenarios/S-468-agent-platform-outcomes.md) and [INV-16 through INV-18](invariants.md#inv-16--the-user-controls-the-executor-and-inference-account) define three independent entry points. Studio can use native inference or a supported local harness. An external client can call project MCP directly. Codex is one runner. Support for a client configuration does not imply support for executing that client in Studio.
- Vendor login stays with the runner under the executing OS account. Check the runner's capabilities and known sign-in state before starting. Never infer subscription coverage from executable presence or switch to the user's API key on failure. A runner that cannot request approval for writes must explain the restriction before execution.
- Preserve explicit outbound project MCP activation (S-374.9). Permission to draft an extension does not activate it, change an adapter binding, enable a trigger or publish externally. Show the scoped change and verification evidence before approval. After approval check the actual consumer.
- A missed live-owner reply is recoverable (S-365.4–6, S-468.11). A matching completion settles the run. A persisted marker alone cannot enable Stop or grant new privileges.

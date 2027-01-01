# ADR-0075: Agent Ecosystem Surfaces, Local CLI Harness Onboarding, and Clean Session Model

- **Status:** Proposed
- **Date:** 2026-12-31
- **Owners:** Platform Architecture, Agents, Studio UX, Security
- **Related:** [ADR-0049](0049-unified-error-envelope-and-catalog.md), [ADR-0050](0050-product-cases-are-the-specification.md), [ADR-0057](0057-studio-navigation-panels.md), [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0062](0062-studio-and-plugin-internationalization.md), [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](0064-distributed-execution-plane-and-project-nodes.md), [ADR-0065](0065-execution-scoped-plugin-settings-and-user-preferences.md), [ADR-0066](0066-staged-adapter-config-and-async-host-restart.md), [ADR-0067](0067-platform-owned-mcp-registry-and-external-connect.md), [ADR-0068](0068-governed-outbound-mcp-capabilities-and-proposals.md), [ADR-0071](0071-asynchronous-event-triggers-and-durable-workflow-delivery.md), [ADR-0072](0072-visual-workflow-studio.md)
- **Blueprint:** [2026-12-31-agents-platform-rethink.md](../plans/2026-12-31-agents-platform-rethink.md)
- **Cases:** [S-364](../qa/scenarios/S-364-studio-agent-chats.md), [S-365](../qa/scenarios/S-365-agent-controls-recovery.md), [S-368](../qa/scenarios/S-368-agent-model-routing.md), [S-374](../qa/scenarios/S-374-agent-project-settings.md), [S-413](../qa/scenarios/S-413-external-mcp-connect-and-cli-backends.md), [S-488](../qa/scenarios/S-488-agent-platform-outcomes.md), [S-492](../qa/scenarios/S-492-agent-harness-onboarding-and-cli-backends.md), [S-493](../qa/scenarios/S-493-agent-session-ownership-origin-and-deletion.md), [S-494](../qa/scenarios/S-494-agent-session-net-diff-and-worktree-handoff.md), [S-495](../qa/scenarios/S-495-studio-tool-ui-output-and-surface-slots.md), [S-496](../qa/scenarios/S-496-agent-workflow-draft-lifecycle-and-studio-handoff.md), [S-497](../qa/scenarios/S-497-agent-completed-turn-outcomes-and-plugin-activation.md), [S-498](../qa/scenarios/S-498-agent-logs-investigation-and-shell-route-handoff.md), [S-482](../qa/scenarios/S-482-agent-automation-origin-sessions-and-human-handoff.md), [S-483](../qa/scenarios/S-483-agent-rbac-principals-and-security-boundaries.md), [S-484](../qa/scenarios/S-484-agent-studio-redesign-and-craft.md), [S-485](../qa/scenarios/S-485-agent-cli-end-to-end-and-studio-continuity.md), [S-486](../qa/scenarios/S-486-agent-multitab-resilience-and-degraded-states.md), [S-487](../qa/scenarios/S-487-agent-i18n-accessibility-and-dense-data-parity.md)

## Context

The current `@kb-labs/agents` Studio experience feels like a generic chat client bolted onto four blocking modals (`PlanReview`, `RunActivity`, `ContextInspector`, and ad-hoc cards) with scattered launch flags. Meanwhile, developers expect familiar coding-agent ergonomics (Codex App / Claude Code / Cursor muscle memory) plus seamless integration with KB Labs' own ecosystem (local CLI harness subscriptions, Workflows, Plugins, Adapters, Logs, and Commit).

Critically, `@kb-labs/agents` is a **plugin** and must stay isolated from Studio internals and other domain plugins. Cross-plugin intent registries, DSL conditions (`when` clauses), and hard-coded domain UI imports would couple unrelated plugins together and create unmaintainable dependency cycles.

By explicit owner decision (2026-12-31), this rethink is a **clean no-legacy cutover**: pre-rethink sessions do not require migration or special `'unknown'` compatibility states, legacy `mcp_<server>_<hex8>_(search|call)` display fallbacks are removed, and dead UI paths (`SessionSelector.tsx` and blocking modals) are retired upon cutover. Security invariants (`S-413.3–6`, `S-488.12–14`) remain strictly enforced.

## Decision

### 1. Clean No-Legacy Session Model, Ownership, and Net Diff

- Every newly created agent session carries **required server-derived** provenance and ownership fields on `AgentSessionInfo`:
  - `ownerUserId: string`
  - `origin: { kind: 'studio' | 'cli' | 'workflow' | 'trigger' | 'subagent'; refId?: string; label?: string; destination?: StudioNavigationDestination }`
  - `waitingApproval?: boolean`
  - `workspace?: { mode: 'local' | 'worktree'; branch?: string; worktreeId?: string }`
  - `diffStats?: { files: number; added: number; removed: number }`
- Clients can never spoof `origin` or `ownerUserId`.
- **Session deletion (`DELETE /v1/plugins/agents/sessions/:id`):**
  - Requires either session ownership (`origin.kind === 'studio' | 'cli'`) or `plugins:write` paired with the valid Tier-2 capability slug **`plugin:@kb-labs/agents:sessions-delete`** (matching `PLUGIN_CAPABILITY_SLUG_PATTERN` in `core/contracts/src/permissions.ts:89`).
  - Workflow/trigger-originated sessions are protected as audit history and can only be deleted by `project-admin`+.
  - Active runs return `409` until stopped.
  - Deletion cleans up associated draft and out-of-checkout thread access profile state (`S-413.3`).
- **Session diff contracts:**
  - Preserve existing `GET /v1/plugins/agents/sessions/:id/changes` strictly as per-turn change history.
  - Add `GET /v1/plugins/agents/sessions/:id/net-diff` comparing each file's initial vs. final state (5 edits reverted to original content yield zero net changes; explicitly reports `reverted`, `deleted+recreated`, external-edit conflicts, binary files, and worktree apply status).

### 2. Local CLI Harness Discovery, Opt-In Verification, and `ADR-0065` Persistence

- Four distinct states: `discovery` (passive `PATH` check) → `readiness` (explicit opt-in `verify`) → `execution` (working turn) → `user preference` (persisted default runner).
- `GET /v1/plugins/agents/backends` remains strictly passive (`S-413.4`: never invokes `--version`, disabled and returns only `native` in `securedMode`).
- New `POST /v1/plugins/agents/backends/:id/verify`:
  - Allowed **only** in `local` mode for verified loopback `local-admin` (`decisions.md:127–131`) with existing same-origin/CSRF protections (`403` in `securedMode` and for non-human tokens).
  - Bounded timeout (`10s`); returns `ready | needs_login | unavailable | error` plus actionable login hint without reading or storing third-party OAuth tokens.
- Personal preferences use the standard revision-aware `ADR-0065` settings API (`GET/PATCH /api/v1/plugins/settings`, `expectedRevision`, `409 KB_CONFIG_CONFLICT`):
  - Add `settings: { schema, userOverridable: ['backends.defaultBackend', 'backends.onboardingDismissed'] }` to `plugins/agents/src/manifest.ts` (`configSection: 'agents'`) alongside its existing `studio.settings` custom page pointer (`ADR-0065 §8`).
  - Precedence: explicit per-chat choice → user default (`ADR-0065`) → project policy / `'native'`.
  - Automation principals never inherit user personal preferences (`ADR-0065:83–96`).
  - CLI parity via `kb agent backends list --json`, `kb agent backends verify <id> --json`, and `kb agent run --backend=<id>`.
- Phase/Wave rollout: `Codex CLI` first (Wave 1, leveraging existing `CodexCliRunner` and `codex-interactive.ts` Ask bridge); `ClaudeCodeCliRunner` in Wave 4. Unimplemented stubs are never exposed as clickable setup options.

### 3. Four-Principal Model and Linked Human Handoff

Aligning strictly with `ADR-0063:189–194` and `ADR-0071:85–91`:

- **Human operator** (`secured` login session or `local-admin` loopback): interactive chats (`origin: 'studio'`), `ToolApprovals`, Activity Center approvals, local trust grants, and `verify`.
- **PAT (`kbl_pat_*`):** delegated CLI/MCP calls and `origin: 'cli'` sessions within allowed scopes; never approves proposals, grants trust, or invokes `verify`.
- **Platform App (`kbl_app_*`):** authorized event ingress only.
- **`AutomationPrincipal`:** runs automations (`origin: 'workflow' | 'trigger'`) strictly within its `AutomationGrant`.
- **Human handoff from automation sessions:** clicking **Continue in chat** creates a **linked interactive conversation** (`parentSessionId`, `origin: 'studio'`) under human authority. The original automation run, `AutomationGrant`, execution identity, and audit trail remain immutable.

### 4. Zero-Coupling Ecosystem Presentation (No Cross-Plugin Intents or Cycles)

We explicitly reject cross-plugin `intents`, `accepts` registries, `agentChat` fields, and `useOpenInAgent()` hooks in core/SDK/domain plugins.

- **Default channel (90% of tool results):** standard `UIOutput[]` + validated domain-owned relative links (`/p/*`, `/observability/logs`, `/admin/*`, `/settings/*`) carried separately from model-facing text:
  - `services/mcp/app/src/mcp/request-handler.ts` emits `structuredContent` with `ui?: UIOutput[]`.
  - `core/platform/src/adapters/mcp.ts` carries opaque bounded `structuredContent` and `meta?: Record<string, unknown>` **with zero import of `@kb-labs/plugin-contracts`** (preventing dependency cycles, since `plugin-contracts` already depends on `core-platform`).
  - `core/runtime/src/adapters/mcp-client-adapter.ts` forwards the bounded opaque payload without stripping.
  - `plugins/agents/src/mcp/client/mcp-tool-pack.ts` extracts and validates `ui`, safe relative destinations, and opt-in `meta.kbSurface`, persisting them on `ToolUseStep` for render, history, and replay.
- **Opt-in rich surfaces (`StudioSurfaceDescriptor`, `schema: 'kb.studio-surface/1'`, agent-agnostic):**
  - Declared in `manifest.studio.surfaces` (`id`, `entry`, `placement`, mandatory `propsVersion`, `requiredPermissions`) and projected by `shared/http/src/plugin-registry-routes.ts` (`manifestToStudioRegistryEntry`).
  - Two provider kinds: `provider: 'host'` (built-in Host registry for `studio-core`) and `provider: 'plugin'` (MF remote via `SurfaceContainer`).
  - Producer identity is bound to **trusted tool registration and server-side dispatch metadata** (never a shared built-in `serverId`).
  - `SurfaceContainer` holds rendering during `auth.isProjectPermissionsLoading` (`S-403.4`), validates Trust Gate and live `auth.permissions` via `canOpenPluginSurface()`, renders a **data-free** `SurfaceFallbackCard` on denied/revoked access, and never presents React providers or `SurfaceHostBridge` as an independent security sandbox (`ADR-0061:30`).
  - `SurfaceHostBridge` actions are strictly draft-only in v1, plus an optional ephemeral, non-authoritative `onAttentionChange?: (state: StudioSurfaceAttention) => void` hint (`'idle' | 'needs_input' | 'needs_approval'`, semantic state only — no plugin-supplied label). Hosts own localized copy, mount-generation binding, deterministic priority (`needs_approval > needs_input > idle`), and cleanup on unmount, crash, close, or project/chat switch.
  - Persistent human-in-the-loop decisions across closed tabs/reloads use `ActivityInteraction.surface` (`S-355.7`): the producing plugin creates a child activity and opens the interaction with strict producer ownership (`ownerId === identity.pluginId`, machine actor only — no orchestrator exemption). `core/platform` validates the bounded descriptor envelope before idempotency hashing without importing `@kb-labs/plugin-contracts`, strips `surface` from listings/change streams, and returns it from `activity.read` only while `status === 'open'` and `interactionAction.enabled === true`. Studio Activity Inspector enforces both the Activity authorization gate and runtime descriptor validation before mounting `<UISurfaceSlot placement="inspector" />`.
- **Studio → Chat navigation:** zero code inside Workflows/Logs/Commit. An optional Studio Shell action (`⌘K` / quiet header shortcut when a chat route is present) opens a new draft seeded with **only the current relative URL**, preserving any existing unsent draft and never auto-running.

### 5. Authoritative Post-Turn Evidence, Workflow Lifecycle, and Split RBAC

- **Completed-turn evidence (`CompletedTurnEvidence`):** terminal-reconciled (`S-488.11`) evidence owned by Host/@kb-labs/agents with stable `outcomeId = hash(projectId, sessionId, turnId, evaluatorId, artifactPath, artifactDigest)`. Existing `LocalPluginOffer.tsx` + `built-plugin.ts` remain in place until replacement achieves behavioral parity on `S-488.12–14`.
- **Workflow draft lifecycle (`ADR-0072:152–158, 218–229`):**
  `Proposed (baseDocumentHash + finalDigest) → Reviewed draft → Explicit final-digest approval (invalidated on material edits) → Saved revision → Authorized manual run`.
  Trigger enablement and `AutomationGrant` changes remain separate. Run actions distinguish `Replay original`, `Run again`, and `Rerun from here`.
- **Split approval RBAC:**
  - **MCP server proposals / mutations (`ADR-0067:38`):** `platform` requires `platform-settings:write` + human operator + same-origin/CSRF + owner step-up; `project` requires `projects:read` + (`plugins:write` ∨ `platform-settings:write`) + human operator + same-origin/CSRF.
  - **Trigger proposals (`ADR-0071`):** `activity:answer` + `project:automations:manage` with atomic subscription + grant activation.
  - **Interactive tool confirmations (`ToolApprovals`):** `activity:answer` bound to the active `runId`/`sessionId`.
- **Actionable `StudioAttention`:** retains `{ label, localized }` in `core/plugin-contracts/src/studio.ts:95–101`; global indicator reflects actionable blockers (`waitingApproval`, `failed`, `interrupted`) with clear acknowledgment rules — excluding passive `running` and passive `unread`.

## Consequences

### Positive

- `@kb-labs/agents` remains a pure plugin with zero cross-plugin imports or coupling.
- `core-platform` ↔ `core/plugin-contracts` stays strictly acyclic.
- Familiar Codex/Claude daily coding ergonomics are delivered in Wave 1 before generalizing ecosystem abstractions in Wave 4.
- Legacy dead weight is dropped cleanly while keeping every security invariant intact.

### Negative

- Requires coordinated updates across `core/platform`, `core/runtime`, `core/plugin-contracts`, `shared/http`, `services/mcp`, `plugins/agents`, and `studio/*` across Waves 0–4.
- New CLI commands (`kb agent backends`, `kb agent sessions list|show|archive|restore|delete`, `kb agent diff --aggregate`) must be kept in parity with Studio REST endpoints (`kb agent history list` remains file-change history).

## Delivery Waves

1. **Wave 0 — Contracts:** `ADR-0075`, updated `S-365`, new `S-492`..`S-487` (leaving active `release: true` `S-364`/`S-374` unbroken until test claims land).
2. **Wave 1 — Daily Coding Loop:** `Codex CLI` onboarding (`verify` + `ADR-0065`), clean composer, draft recovery, RU i18n, P0/P1 UI fixes.
3. **Wave 2 — Review & Recovery:** `Right Inspector`, `GET /sessions/:id/net-diff`, reconnect reconciliation, actionable `Attention.ts`, `AgentGateCard`, session deletion (`sessions-delete`).
4. **Wave 3 — First Ecosystem Outcomes:** existing `LocalPluginOffer` (`S-488.12–14`), `UIOutput`/links for `WorkflowDraftCard` (`S-488.10`), `LogSummaryCard` (`/observability/logs`, `S-488.9`) + Shell URL handoff, `AdapterSetupCard` (`S-488.8`, `ADR-0066`).
5. **Wave 4 — Generalization:** `StudioSurfaceDescriptor` + `<UISurfaceSlot>` (`host` + `plugin`, SDK/DevKit/Test DX), automation-origin hub, `ClaudeCodeCliRunner`.

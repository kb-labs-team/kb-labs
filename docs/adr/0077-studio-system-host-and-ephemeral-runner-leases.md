# ADR-0077: Typed Studio System Host (`useStudioSystem`) and Ephemeral CLI Runner MCP Leases

- **Status:** Accepted
- **Date:** 2027-01-02
- **Related:** ADR-0061, ADR-0063, ADR-0075, `S-413.4`, `S-413.6`, `S-508`

## Context

1. **Plugin-to-system navigation & in-place drawers:**
   Plugins (starting with `@kb-labs/agents`) previously hardcoded raw Studio URLs such as `/account/connections?tab=connect&client=codex` and `/admin/platform/mcp`. Hardcoded strings drift when Studio reorganizes system routes, leak admin links to users who lack admin permissions, and force full-page navigations that unmount live plugin views when the user only needs to connect an MCP client. At the same time, Studio strictly forbids `Plugin ↔ Plugin` direct navigation (`ADR-0075`).

2. **External CLI runner auth without breaking `S-413.4`, `S-413.6`, or `ADR-0061`:**
   Under `S-413.4`, local CLI runner subprocesses (`agy`, `codex`, `claude`, `gemini`) spawn with a positive POSIX environment allowlist (`buildCliAllowedEnv`), blocking ambient `KB_*` and `GATEWAY_*` secrets. Under `ADR-0061` / `S-489`, plugin workers never hold `GATEWAY_INTERNAL_SECRET`. Under `S-413.6`, interactive Ask/Auto Codex bridges use host-mediated tool authorization and must not receive a general MCP credential. When a non-interactive external CLI runner executes against KB Labs MCP, it needs a short-lived, single-project credential brokered through Host IPC and scoped strictly to the calling user's live permissions.

## Decision

### 1. Typed `useStudioSystem()` and Host-Owned `StudioSystemHostProvider`

Introduce a closed discriminated union `StudioSystemTarget` in `@kb-labs/studio-hooks` (re-exported via `@kb-labs/studio-sdk` and `@kb-labs/sdk/studio`, shared as a Module Federation singleton):

- `account.connections` (`tab?: 'servers' | 'connect'`, `client?: 'claude' | 'codex' | 'gemini' | 'agy'`)
- `account.tokens`
- `account.quotas`
- `admin.mcp`
- `admin.quotas`
- `marketplace.package` (`packageId: string`)
- `settings.general`

Rules:
- **Closed target set:** `isValidStudioSystemTarget()` rejects arbitrary path strings, `/p/*` plugin routes, path traversal in `packageId`, and unknown kinds. `Plugin ↔ Plugin` navigation remains prohibited.
- **RBAC-aware checks:** `useStudioSystem().canOpen(target)` evaluates Studio's `getStudioAccess(auth)`. Denied targets return `{ opened: false, mode: 'denied' }` and never navigate. Plugins hide system links when `canOpen(target)` is `false`.
- **Host-owned in-place drawer:** `StudioSystemHostProvider` handles `{ kind: 'account.connections', tab: 'connect', client? }` with `presentation !== 'navigate'` by opening a host-owned `<UIDrawer>` hosting `ExternalMcpConnectPanel` without unmounting the plugin view, plus an **Open full page →** action that closes the drawer and navigates to `/account/connections`. The drawer automatically closes when the authenticated identity or required permission changes.
- **Safe fallback:** Calling `useStudioSystem()` outside `StudioSystemHostProvider` returns a safe no-op (`canOpen: () => false`, `open: () => ({ opened: false, mode: 'unavailable' })`).

### 2. Host-Brokered Ephemeral Scoped `kbl_pat_*` Leases for External CLI Runners

Plugin workers NEVER read `GATEWAY_INTERNAL_SECRET` or call Gateway internal routes directly. Lease lifecycle flows strictly through governed IPC:

`plugin worker (ctx.platform.mcp.acquireRunnerLease / revokeRunnerLease)` → `core/plugin-runtime` (`wrapMcpClient` requires `platform.mcp.discover` or `call`) → `services/project-runtime` (`x-kb-project-runtime-token` + `x-kb-mcp-plugin-id` + caller auth headers) → Host broker (`POST /api/v1/platform/mcp/runner-leases` & `/:leaseId/revoke`) → Gateway (`POST /internal/auth/runner-leases` & `/:leaseId/revoke`).

Gateway routes declare `config: { authScope: 'internal-service', ux: 'raw' }`. In local mode, `middleware.ts` preserves only a valid `x-internal-secret` on `/internal/*` while still stripping all forged `x-kb-auth-*` identity headers.

Security invariants:
- **Internal caller authentication:** Both Gateway routes compare SHA-256 digests of `x-internal-secret` and `GATEWAY_INTERNAL_SECRET` using `timingSafeEqual` (zero length leak); missing/empty/mismatched headers return `401 KB_AUTH_REQUIRED`. Gateway's global auth middleware invokes `onInternalAuthRejected` (`createRunnerLeaseInternalAuthRejectionAuditor`) so secured-mode rejections on `/internal/auth/runner-leases*` persist `auth.runner_lease.denied` (`reason: 'invalid_internal_secret'`, `secretState: 'missing' | 'invalid'`) before returning `401`.
- **Host broker authorization:** Both Host routes declare `config: { authScope: 'project' }`. On issue, unrecognized `executionScope` values are rejected with `400` (defaulting to `'all'` only when omitted). On BOTH issue and revoke, Host verifies `x-kb-project-runtime-token` and plugin manifest `platform.mcp` grant (`discover` or `call`), rejects delegated/machine callers, derives authoritative `(tenantId, userId, principalKind, sessionFamilyId, simulatedPermissions)` from Host/Gateway auth, and forwards with Host's own `x-internal-secret`. `projectExists(tenantId, projectId)` delegates to `verifyTenantProjectOwnership`: local mode binds strictly to `'local'`; single-tenant secured binds strictly to `bootstrapTenantId` and fails closed without `projectMemberships` (existing registry records without a per-project access doc are allowed once bound to `bootstrapTenantId` and not deleted); multi-tenant secured requires affirmative ownership (`projectAccess` non-null and not deleted, or matching explicit `project.tenantId` while not deleted).
- **Single-project scope & bounded TTL:** `projectId` is mandatory (validated with `isValidProjectId` and required `projectExists`); org-wide leases (`allowedProjectIds: null`) are rejected. `ttlMs` defaults to 15 minutes (`900_000`) and is clamped/enforced within `[60_000, 3_600_000]` (aligned with runner timeout + 60s buffer).
- **Allowlisted backends, principal kinds & session continuity:** `backendId` must be in `['agy', 'codex', 'claude', 'gemini']`. Delegated/machine principals (`pat`, `platform-app`, `host-runner`) are rejected (`403`). Secured mode requires an active `sessionFamilyId` verified via `sessions.hasActiveFamily(sessionFamilyId, userId)` (no synthetic session-family fallback). Local mode restricts leases to `tenantId: 'local'`, `userId: 'local-admin'`, `principalKind: 'local'` and preserves `simulatedPermissions`.
- **Live user & privilege ceiling (`all | dev | read-only`):** In secured mode, `users.getById(userId)` must exist with `status === 'active'` and matching `tenantId`. Wildcard `'*'` expands against `rbacPluginCatalog.projectScopedPermissionIds` (never empty), stripping `ORG_ONLY_PLATFORM_PERMISSIONS`, `account:read/write`, `project:members:manage`, `project:automations:manage`, and IAM/credential prefixes (`users:`, `roles:`, `invites:`, `tokens:`, `auth:`, `iam:`). `executionScope === 'dev'` strips `plugins:write`, `platform-settings:write`, and `:mcp-manage`. `executionScope === 'read-only'` applies a strict fail-closed allowlist of canonical read-only platform permissions plus plugin capabilities matching `(?::|-)(?:access|read|list|get|search|view)$` (supporting both colon and hyphen forms, e.g. `:sessions-read`). Empty effective permissions fail closed (`403`). Explicit requested permissions exceeding the ceiling return `403 KB_AUTH_PRIVILEGE_ESCALATION`.
- **Broker failure, retry & expiry semantics:** `project-runtime` returns `null` only when the broker is unconfigured or caller is ineligible (`!origin`, automation, or secured without auth headers); non-2xx responses throw bounded sanitized errors (HTTP status + allowlisted `KB_*` code matching `/^KB_[A-Z0-9_]{1,61}$/` only, never raw upstream bodies), and both `project-runtime` and `plugins/agents` strictly validate receipts (`leaseId`, `^kbl_pat_[A-Za-z0-9_-]{8,}$`, finite future `expiresAt`, allowlisted `KB_MCP_TOKEN*` env names without discarding invalid fields). On revocation, non-2xx HTTP responses and malformed confirmation payloads (missing `revoked: true`) throw so `acquireHostRunnerMcpLease` keeps `revoked = false` and permits retry. `run-handler.ts` logs `redactSecrets()`-sanitized acquisition/revocation warnings and revokes in both pre-handoff `catch` and execution `finally`. Long-running executions expire strictly at `expiresAt` (bounded `<= 60m`).
- **Immutable credential kind & atomic revocation:** `ApiTokensStore` persists `credentialKind: 'runner-lease'` and `leaseMeta` (`runId`, `projectId`, `backendId`). `listByUser` hides runner leases by default, and ordinary individual PAT revocation (`revokeByUser`) excludes `credentialKind === 'runner-lease'` so leases cannot bypass transactional revocation or provenance auditing. Dedicated `revokeRunnerLease()` requires matching `(tenantId, userId, projectId, realm)` (and `runId` when provided, rejecting malformed supplied `runId` with `400`), is idempotent (`{ status: 'revoked' | 'already_revoked' | 'not_found', leaseMeta }`), and never revokes ordinary user PATs even when `purpose === 'agent'`. Revocation, `policyRevisions.bumpRevision(tenantId, { tx, deferPublish: true })`, and `securityAudit.append(..., { tx })` commit inside one `runInDocumentTransaction` (`ADR-0063`), followed by `publishRevisionUpdate` only after commit. `securityAudit`, `policyRevisions`, and `docs` are required dependencies; issue, deny (including invalid internal secret), and revoke (with `projectId`, `runId`, and `backendId` provenance) append to `securityAudit` with zero raw token material, and audit write failures emit structured error logs.
- **Minimal ephemeral env injection (`S-413.4` & `S-413.6` preserved):** `buildCliAllowedEnv` remains strictly unchanged. `mergeCliEphemeralEnv(baseEnv, ephemeralEnv)` overlays ONLY keys matching `/^KB_MCP_TOKEN(?:_[A-Z0-9_]{1,40})?$/` (populating both `KB_MCP_TOKEN` and project-isolated `KB_MCP_TOKEN_<SHA256_8>`), rejecting arbitrary vars such as `NODE_OPTIONS`, `LD_PRELOAD`, or `GATEWAY_INTERNAL_SECRET`. Interactive Ask/Auto Codex runs skip lease acquisition completely (`S-413.6`).
- **Redaction & guaranteed cleanup:** `StreamingSecretRedactor` scrubs `kbl_pat_*` tokens across chunk boundaries and mode switches (`flushIfSafe()`). `acquireHostRunnerMcpLease` marks `revoked = true` only after revocation succeeds and reports errors via `onRevokeError`. `run-handler.ts` revokes the lease in both pre-handoff `catch` and execution `finally`.

## Consequences

- Zero hardcoded Studio system route strings in `@kb-labs/agents`.
- Non-admin users no longer see dead or unauthorized admin links in plugin settings, and open drawers close immediately on identity/permission change.
- Plugin workers stay completely isolated from `GATEWAY_INTERNAL_SECRET` (`ADR-0061`).
- External CLI runners receive least-privilege, single-project, TTL-bounded, auditable, immediately revocable `kbl_pat_*` leases with zero ambient secret leakage and no interference with ordinary user PATs.

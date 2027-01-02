---
id: S-508
title: Studio System Host Drawers and Ephemeral CLI Runner MCP Leases
persona: solo-developer
area: agents
priority: P0
status: active
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## Goal

Plugins can open typed Studio system destinations and host-owned in-place drawers without hardcoding URLs or crossing Plugin ↔ Plugin boundaries, and non-interactive external CLI runners receive single-project, TTL-bounded, host-brokered, immediately revocable `kbl_pat_*` leases without weakening `S-413.4`, `S-413.6`, or `ADR-0061`.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] Studio shell mounted with `StudioSystemHostProvider` inside the router layout.
- [ ] Gateway configured with `GATEWAY_INTERNAL_SECRET`, `ApiTokensStore`, `UsersStore`, `PolicyRevisionsStore`, `RbacPluginCatalogStore`, `SecurityAuditStore`, `UnifiedPolicyDecisionPoint`, and `projectExists`.
- [ ] Host configured with `getInternalSecret`, `verifyProjectRuntimeToken`, and `getPluginManifests` for `/api/v1/platform/mcp/runner-leases`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-508.1 | Inside `@kb-labs/agents` Runner settings (`?view=settings&section=runners`), click **Connect KB Labs MCP to `<Runner>` →** invoking `useStudioSystem().open({ kind: 'account.connections', tab: 'connect', client }, { presentation: 'drawer' })`, then click **Open full page →**. | Studio opens a host-owned in-place `UIDrawer` rendering `ExternalMcpConnectPanel` with `initialClient` set to the requested runner without leaving `/p/agent`. Clicking **Open full page →** closes the drawer and navigates to `/account/connections?tab=connect&client=<client>`. If auth identity or permissions change while open, the drawer closes automatically. |
| S-508.2 | As a non-admin user (`canViewAdmin === false`, `canViewMcp === false`), render Agents Runner settings and call `useStudioSystem().open({ kind: 'admin.mcp' })` and an unknown/plugin target. | `canOpen({ kind: 'admin.mcp' })` returns `false` and the **Platform MCP →** button is hidden. Calling `open()` on a denied target returns `{ opened: false, mode: 'denied' }`, and calling `open()` on an invalid/plugin target returns `{ opened: false, mode: 'unavailable' }`. Neither navigates. |
| S-508.3 | Call `useStudioSystem().open(target, { presentation: 'navigate' })` for each typed `StudioSystemTarget` kind (`account.connections`, `account.tokens`, `account.quotas`, `admin.mcp`, `admin.quotas`, `marketplace.package`, `settings.general`). | Studio navigates using its canonical route map (`/marketplace/package/@kb-labs/agents` via `packageDetailPath`) with zero hardcoded `/account/*` or `/admin/*` URL strings inside `plugins/agents`. |
| S-508.4 | Send `POST /internal/auth/runner-leases` with missing/wrong `x-internal-secret`, missing/org-wide/unknown `projectId`, out-of-range `ttlMs`, missing/revoked `sessionFamilyId`, `pending`/`disabled`/cross-tenant user, delegated `principalKind`, `executionScope: 'dev'`, `executionScope: 'read-only'`, privilege-escalating `permissions`, wildcard `*`, local `simulatedPermissions`, and a valid request (including a role granting `*`). | Missing or mismatched secret returns `401 KB_AUTH_REQUIRED` (audited). Missing/invalid/unknown `projectId` or out-of-range `ttlMs` (`< 60s` or `> 60m`) returns `400`. Missing/revoked `sessionFamilyId`, `pending`, `disabled`, cross-tenant, delegated, or empty-ceiling requests return `403 KB_AUTH_FORBIDDEN`. Escalating `permissions` or `*` returns `403 KB_AUTH_PRIVILEGE_ESCALATION`. Valid requests return `201` (raw payload) with a `kbl_pat_*` token, `envVarName: 'KB_MCP_TOKEN'`, `isolatedEnvVarName: 'KB_MCP_TOKEN_<SHA256_8>'`, `allowedProjectIds: [projectId]`, `purpose: 'agent'`, `credentialKind: 'runner-lease'`, wildcard expanded against `projectScopedPermissionIds` minus org-only/IAM perms, `'dev'` stripping `plugins:write`/`platform-settings:write`/`:mcp-manage`, `'read-only'` enforcing canonical read-only allowlist, local `simulatedPermissions` respected, and bounded `expiresAt`. `securityAudit` records issue/deny without raw tokens. |
| S-508.5 | Issue a lease via `POST /internal/auth/runner-leases` and an ordinary user PAT with `purpose: 'agent'`. Verify `listByUser` hides the lease by default, real HTTP auth succeeds with the lease token, calling `revokeRunnerLease` on the ordinary PAT or with mismatched `projectId`/`runId` returns `404`, revoking the lease returns `200`, bumps `policyRevisions`, records `securityAudit` with `{ projectId, runId, backendId }` provenance, and invalidates both revocation and TTL expiry immediately. | Ordinary PAT and mismatched-scope requests remain active and unaffected; runner lease returns `200` while active and `401` immediately after revoke or TTL expiry. |
| S-508.6 | Broker a lease via governed IPC (`wrapMcpClient` fails closed without `platform.mcp.discover`/`call`, Host `/api/v1/platform/mcp/runner-leases` and `/:leaseId/revoke` declare `config: { authScope: 'project' }` and enforce runtime token + plugin grant + non-delegated caller on BOTH issue and revoke). `project-runtime` throws on non-2xx/malformed broker responses (never silently resolves non-2xx revoke). Spawn a real subprocess via `BaseCliAgentRunner` with ambient `KB_MCP_TOKEN` and `GATEWAY_INTERNAL_SECRET` in `process.env` and `ephemeralEnv` containing both `KB_MCP_TOKEN` and `KB_MCP_TOKEN_<HASH8>` plus disallowed keys (`NODE_OPTIONS`, `LD_PRELOAD`, `KB_OTHER`). Interactive Ask/Auto Codex runs skip lease acquisition (`S-413.6`). | Ambient `KB_MCP_TOKEN` and `GATEWAY_INTERNAL_SECRET` are NOT inherited (`S-413.4`). Only `KB_MCP_TOKEN*` keys from `ephemeralEnv` reach the child process; disallowed keys are stripped. Any `kbl_pat_*` split across stdout/stderr chunks or mode switches is redacted before reaching `onEvent`. `acquireHostRunnerMcpLease` marks revoked only after `revokeRunnerLease` succeeds (non-2xx keeps `revoked = false` for retry) and passes `{ runId }`. |

## Execution tiers

Matches P0 security cases `S-400`–`S-403` and `S-413`:
- `S-508.1`, `S-508.3`: `studio-live-ui` (`tools/kb-journey/suites/studio/admin-and-settings-local.journey.yaml` → `live-studio-system-and-runner-leases.spec.ts`).
- `S-508.2`: `auth-secured` (`tools/kb-journey/suites/auth/admin-and-settings-secured.journey.yaml` → `live-studio-system-and-runner-leases.spec.ts`).
- `S-508.4`–`S-508.6`: `workspace-harnesses` (`tools/kb-journey/suites/auth/runner-leases.journey.yaml` executed by `TestLiveRunnerLeasesYAMLSpec` in `kb-journey-gate.yml` `go test -race -v ./suites/auth`).

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0077](../../adr/0077-studio-system-host-and-ephemeral-runner-leases.md)
- [S-413](./S-413-external-mcp-connect-and-cli-backends.md)

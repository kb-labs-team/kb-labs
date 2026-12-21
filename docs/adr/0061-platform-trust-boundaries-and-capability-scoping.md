# ADR-0061: Platform Trust Boundaries, Principals, and Transparent Capability Scoping

- **Status:** Accepted
- **Date:** 2026-12-21
- **Owners:** Platform Architecture & Security
- **Related:** [ADR-0050](0050-product-cases-are-the-specification.md), [ADR-0056](0056-activity-and-interactions.md), [ADR-0058](0058-agent-execution-policy.md), [Threat Model](../security/threat-model.md), [Product Invariants](../product/invariants.md)

## Context

KB Labs runs across two deployment shapes while remaining a public source repository (`kb-labs-workspace`):

1. **Local developer mode (`local`)** — single-developer desktop runtime on macOS or Linux.
2. **Secured / Cloud mode (`secured`)** — multi-user or multi-tenant services deployed behind Nginx via `kb-labs-infra` under a **100% white-box attacker model** (attackers can read every route, middleware, header check, and CI workflow in `kb-labs-workspace`).

Pre-release audits identified recurring structural gaps rather than isolated bugs:

- Ambiguous claims about what `in-process` and `worker-pool` execution modes protect against.
- Blurred principal boundaries across human browser sessions, personal API tokens, internal services/apps calling `/platform/v1/:adapter/:method`, and host runners calling `/hosts/register`.
- Inconsistent namespace prefixing: plugins or callers occasionally had to construct prefixes themselves, while `wrapCache` and `wrapStorage` left keys unprefixed and `documentDatabase`/`kvStore`/`vectorStore` omitted `tenantId`/`projectId`.
- Divergent npm supply-chain policies between the monorepo (`pnpm-workspace.yaml`), `kb-create`, and `extension-store`, plus unpinned base Docker images.

## Decision

### 1. Explicit Trust Matrix (Defended Threats vs. Explicit Non-Goals)

| Category | Defended by platform | Explicit non-goal |
|---|---|---|
| Network & Auth | Unauthenticated external callers denied by default across Gateway, REST, WebSocket, MCP, Workflow, State, and Marketplace (`INV-07`). | Local operator access on loopback in `local` mode defending against an already-compromised local OS account running as the same UID. |
| Tenant & Project Isolation | Cross-tenant and cross-project data isolation enforced transparently by platform adapters and Gateway/daemon auth context. | Preventing a hostile third-party plugin executed in `in-process` or `worker-pool` mode from attacking the host OS/UID. |
| Plugin Runtime Modes | `in-process` and `worker-pool` provide **cooperative capability governance** against accidental cross-plugin collisions and undeclared capability calls for user-trusted code. | Treating `in-process` or `worker-pool` as an OS/VM sandbox against intentionally malicious arbitrary JavaScript. Untrusted third-party code and multi-tenant SaaS workloads **must** run in `container` mode (`kb-sandbox-runner`). |
| Agents & MCP | Prompt-injection privilege escalation blocked by requiring human browser operator approval (`operatorOnly` / `canApprove`) and child-process env sanitization. | Guaranteeing LLM outputs are free of domain-level logic errors when the user explicitly approved a destructive command. |
| Supply Chain | 7-day release-age cooldown, strict dep builds, integrity verification, signed Registry artifacts, and audited Golden Docker base images. | Protecting against compromise of a pinned upstream package that has already aged past 7 days without a published advisory. |
| White-Box Cloud Edge | Edge Nginx header stripping, exact public route allowlists, body/query bounds, workflow input validation, and no secrets in logs/argv. | Security through obscurity in private URLs or undocumented internal headers. |

### 2. Four Distinct Principals and Token Boundaries

Every authenticated call maps to exactly one of four principals:

1. **Human Browser Session** (`HttpOnly; Secure; SameSite=Lax` cookie + `Origin`/CSRF verification)
   - Sole principal allowed to answer `operatorOnly` / `canApprove` decisions (e.g., MCP server approval, plan approval, destructive agent confirmations) and manage users, sessions, personal API tokens, and Platform Apps.
2. **Personal Access Token** (`kbl_pat_*`, `source: 'api-token'`)
   - Developer CLI/MCP automation scoped strictly to the owning user's RBAC permissions.
   - Denied on `/auth/tokens*`, `/auth/sessions*`, `/auth/password/change`, Platform App management, and `operatorOnly` approvals (`S-103`).
3. **Platform App** (`kbl_app_*`, `AppRegistration`)
   - Registered service or product client using the **same `PermissionSpec` manifest schema as plugins** (plus `validateDatabaseGrants`).
   - Authenticates requests to `POST /platform/v1/:adapter/:method` and `POST /telemetry/v1/ingest` strictly through `applyCapabilityGovernance`, replacing raw unnamespaced adapter access.
4. **Host Runner** (`kbl_host_*`)
   - Enrolled only via an authenticated or one-time bootstrap enrollment flow (`POST /hosts/register` is removed from unauthenticated `PUBLIC_ROUTES`).
   - Scoped strictly to its bound `(namespaceId, hostId)`.

### 3. Platform-Owned Transparent Capability Scoping (`ExecutionScope`)

Plugins and Platform Apps never construct, read, or strip namespace prefixes. The platform owns scoping via `ExecutionScope`:

```ts
export interface ExecutionScope {
  tenantId: string;
  projectId: string;
  userId: string;
  actorType: 'plugin' | 'app';
  principalId: string;
}
```

- **Local mode defaults** (aligned with `LOCAL_ADMIN_CONTEXT` in `services/gateway/app/src/auth/middleware.ts`):
  - `tenantId = 'local'`
  - `userId = 'local-admin'`
  - `projectId = <projectId> | '_platform'`
- **Secured mode defaults:**
  - `tenantId = auth.namespaceId` (**fail-closed** if empty)
  - `userId = auth.userId | '_system'` (for cron, webhooks, and `kbl_app_*` principals)
  - `projectId = <projectId> | '_platform'`
- **Canonical key coordinate:**
  - Default (**project scope**): `v1/t:<enc(tenantId)>/p:<enc(projectId)>/pl:<enc(principalId)>/<key>` so collaborators, webhooks, and scheduled runs share project state and indexes.
  - Opt-in (**user scope**, `{ scope: 'user' }`): adds `/u:<enc(userId)>` and fails closed when no verified user context is present.
- Platform wrappers transparently prepend prefixes on writes/queries and strip them on reads/`list`/`scan`/`search` results.
- System namespaces (`sys__*`, `auth:*`) are reserved for the platform and unreachable from plugin or app scopes.

### 4. Supply-Chain Cooldown & Golden Docker Base Images

- One canonical `pnpm` security policy applies across the monorepo (`pnpm-workspace.yaml`), `kb-create`, and `extension-store`:
  - `minimumReleaseAge: 10080` (7 days)
  - `minimumReleaseAgeStrict: true`
  - `strictDepBuilds: true`
  - `blockExoticSubdeps: true`
  - `trustPolicy: no-downgrade`
  - Shared CVE `overrides`
- Platform service images build on an audited digest-pinned `kb-runtime-base@sha256:...` base image with immutable `.kb/deploy/<service>` payloads copied in (`COPY`).
- Untrusted `container`-mode plugin and agent execution runs in an audited digest-pinned `kb-sandbox-runner@sha256:...` with read-only artifact mounts (`:ro`), `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, and isolated/disabled networking by default.

## Consequences

- Security documentation, CI rails, and product cases share one crisp boundary between cooperative governance (`in-process` / `worker-pool`) and hostile-code isolation (`container`).
- Implementation proceeds in six ordered, case-first waves (`S-380` through `S-386`) tracked in [2026-12-21-platform-security-hardening.md](../plans/2026-12-21-platform-security-hardening.md).
- Existing `local` mode Release 1 workflows remain unaffected in UX while gaining fail-closed edge/input guarantees and transparent `local` scoping coordinates.

# ADR-0063: Pluggable Authentication Adapters, Platform Account Resolution, and Project-Scoped RBAC

- **Status:** Accepted
- **Date:** 2026-12-22
- **Owners:** Platform Architecture & Security
- **Related:** [ADR-0020](0020-identity-and-authentication.md), [ADR-0045](0045-executables-roles-and-launcher-control-channel.md), [ADR-0049](0049-unified-error-envelope-and-catalog.md), [ADR-0050](0050-product-cases-are-the-specification.md), [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md), [Product Invariants](../product/invariants.md) (`INV-02`, `INV-07`, `INV-08`, `INV-14`, `INV-15`)
- **Amends / Supersedes:**
  - Supersedes the `email-password`-coupled `resetAdmin` credential-write mechanism in the [ADR-0020 Addendum](0020-identity-and-authentication.md#L248) with adapter-independent `0600`-file break-glass recovery (while preserving `ADR-0020`'s offline writer exclusivity, `CD-8` uniform authentication failure envelopes, `CD-9` explicit `expiresAt > now` checks, and `SameSite=Strict` session cookies).
  - Reconciles [ADR-0061 §2](0061-platform-trust-boundaries-and-capability-scoping.md#L37) with the [2026-12-20 product decision](../product/decisions.md#L115) (`S-103`) and `S-209`: browser session cookies retain `SameSite=Strict`; own-account PAT/session management allows verified human browser or interactive CLI sessions (`S-103`); IAM mutations and `operatorOnly` approvals require a verified browser operator; `authProvider` trust changes require step-up `owner-reauthenticated` assurance; and new `proxy-session` and `automation` principals have explicit bounded assurance rules.
  - Supersedes the `S-209` note's *"Email and password sign-in is always available"* statement specifically for SSO-only deployments where the root `Owner` explicitly disables `email-password` after activating an operational external `authProvider` (`email-password` remains the mandatory out-of-the-box default on every fresh installation).

## Context

[ADR-0020](0020-identity-and-authentication.md) established the split between **identification** ("who is calling") and **platform session ownership** (Gateway-minted cookies, CLI JWTs, session families, and `kbl_pat_*` tokens), while [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md) formalized principal boundaries and transparent data-plane `ExecutionScope`.

Auditing the implementation against enterprise self-hosted and multi-project requirements exposed four structural gaps:

1. **Auth adapters lack an installation-level trust boundary and protocol breadth:**
   - `provider-loader.ts` uses a bare `await import(type)` relative to `@kb-labs/gateway-auth` (failing under `pnpm` isolation for packages installed into `platformRoot`), lacks `Owner`-only supply-chain gates separating auth adapters from project plugins, hardcodes `providerId: 'email-password'` in Studio and CLI, breaks on cross-site `POST` callbacks (SAML 2.0 POST-binding) due to `SameSite=Lax` state cookies, and provides no CLI SSO or CLI PAT login flow.
2. **Incomplete bridge between external identification and platform accounts:**
   - `user-auth-service.ts` ignores `externalId` and `attributes`, matching only mutable `email` on already-`active` local users.
   - All user-provisioning and recovery paths (`ensureBootstrapAdmin`, `POST /auth/activate`, `resetAdmin`) hardcode `providerId: 'email-password'` and require a local password, blocking SSO-only onboarding and leaving the `Owner` unrecoverable if external SSO goes down while `email-password` is disabled.
3. **Hardcoded tenant-only `StubPDP`, unrepresentable project exclusion, and missing execution provenance:**
   - `StubPDP` freezes two hardcoded groups (`tenant-admin`, `tenant-member`) over 22 static permissions while MCP runs a permit-all policy stub (`allow: ["*"]`).
   - Execution planes (`/api/v1/execute`, `/clients/connect`, `/api/v1/plugins/*`, queued/interactive workflows, cron, webhooks) lack authoritative project scope or credential-preserving authority continuity, and PAT constraints are lost during permission enumeration.
4. **No platform-enforced plugin perimeter or IPC-safe plugin capability SDK:**
   - Plugins that ignore RBAC cannot be toggled `Enabled / Hidden` per role per project across Studio, REST/SSE/WS, CLI, and MCP.
   - Enterprise plugins lack a manifest capability catalog (`ManifestV3.rbac`), declarative surface gates, an IPC-serializable caller descriptor for `ctx.caller`, and a working project-aware `usePermissions()` hook in Studio (`PluginPageV2` passes static `page.permissions` instead of live caller permissions).

## Decision

### 0. Normative Fail-Closed Defaults & Orthogonality of the Three Axes

Across every plane in `secured` mode (`http`, `ws`, `sse`, `cli`, `mcp`, `workflow`):

> **Normative fail-closed rule:** Unknown principal, missing required `projectId` on a project resource, unresolved manifest surface, missing policy state, mismatched `providerNamespaceId`, unavailable authoritative authorization store, stale unverified `policyRevision`, unknown permission declaration, or unverified execution provenance **must** fail closed (`401` / `403`). A missing `projectId` is never treated as fallback permission to operate on project resources via organization scope.

Three independent decisions must **all** pass and never bypass one another:

| Axis | Decision | Question |
|---|---|---|
| **Axis B (Caller RBAC)** | `PolicyDecisionPoint` | May this `AuthenticatedPrincipal` invoke this action on this `(tenantId, projectId, pluginId, surfaceId)`? |
| **Axis A (Plugin Governance)** | `applyPluginGovernance` (`PermissionSpec`) | May this plugin process use the requested platform adapter/FS/network/shell capability? |
| **Axis C (Data Scoping)** | `ExecutionScope` (`ADR-0061`) | Which `(tenantId, projectId, userId, principalId)` storage prefix bounds adapter reads and writes? |

An `Owner`'s wildcard (`*`) satisfies **Axis B only**; it never disables plugin `PermissionSpec` governance (Axis A) or cross-tenant/cross-project `ExecutionScope` prefixing (Axis C), nor does caller identity ever overwrite the plugin's own `principalId` in `ExecutionScope` (`INV-14`).

### 1. Privileged Pluggable Auth Adapter Seam (`IAuthAdapter`)

1. **Installation-level trust boundary & full `INV-15` enforcement (`manifest.role = 'authProvider'`):**
   - Auth adapters execute inside the Gateway authentication perimeter and assert identity claims; they are **installation-wide privileged extensions**, never project-scoped plugins (`INV-02`, `INV-14`, `INV-15`).
   - Installing, upgrading, configuring, or activating an `authProvider` under `gateway.auth.providers` requires `owner-reauthenticated` authorization (never `plugins:write` or secondary admins), pinned package identity + version in platform lock, and immutable security audit logging.
   - Every authentication-adapter installation, upgrade, and dependency resolution path executes through the canonical `INV-15` installation pipeline — enforcing the 7-day `minimumReleaseAge: 10080` cooldown, strict dependency build allowlists, exotic subdependency blocking, and integrity/signature verification — **before** any adapter factory or package lifecycle code executes. Adapter implementations depend exclusively on the public adapter contract surface (`INV-02`) and load via catalog-resolved `pathToFileURL` from `platformRoot`. Failed activation preserves the last known valid provider registry operational.
2. **Immutable `providerNamespaceId`:**
   - Each configured provider entry persists in `auth_provider_instances` with an immutable generated `providerNamespaceId` bound to `(providerId, adapterPackageId, canonicalIssuerOrDirectoryId)`.
   - Gateway stamps `providerInstanceId` and `providerNamespaceId` itself (never trusting an adapter-returned `providerId`). Changing an upstream `issuer` or directory origin refuses silent inheritance of previous `externalId` links unless an explicit `Owner` migration command is executed.
3. **Three composable protocol-agnostic flows on one contract:**
   - **`credentials` flow:** Declares versioned `fields` metadata (`name`, `label`, `type: 'text' | 'email' | 'password' | 'otp'`, `maxLength`, `secret: boolean`). Studio renders fields dynamically from `GET /auth/providers` (retaining legacy `{ email, password }` compatibility when `providerId` is omitted and `'email-password'` is active) and posts `{ providerId, credentials }`; CLI `kb auth login --provider <id>` reads secret fields exclusively via prompt/stdin and redacts all `secret: true` fields across logs and errors (`INV-08`, `CD-8` constant-time failure shape).
   - **`redirect` flow (`GET` OIDC/OAuth2 + Cross-Site `POST` SAML 2.0 + RFC 8252/8628 CLI SSO):**
     - *Platform-owned `AuthTransaction` (`auth_transactions` in `IKVStore`, explicit `expiresAt > now` check per `CD-9`):* stores `{ txId, browserBindingHash, tenantId, providerNamespaceId, flowType: 'browser' | 'cli-loopback' | 'cli-device', expectedCallbackMethod: 'GET' | 'POST', redirectUri, returnTo, pkceChallenge?, cliState?, adapterSession, expiresAt }`, consumed atomically once.
     - *Cross-site `POST` callback correlation:* Session cookies (`kb_access`, `kb_refresh`, `kb_csrf`) remain `SameSite=Strict`. For `redirect` transactions expecting a cross-site form `POST` (`/api/auth/oauth/:id/callback`, `application/x-www-form-urlencoded` capped at 64 KiB, correlating OAuth `state` or SAML `RelayState` to `txId`), Gateway sets a short-lived (10m) transaction-binding cookie `kb_auth_tx_post` with `Path=/api/auth/oauth; HttpOnly; Secure; SameSite=None` over HTTPS (and `SameSite=Lax` `kb_auth_tx` for `GET`-only callbacks). Adapters verifying signed assertions enforce signature, issuer, audience, destination, clock-skew timestamps, `InResponseTo`/`nonce` transaction correlation, and one-time `assertionId`/`jti` replay rejection via `AssertionReplayGuard` (`IKVStore`).
     - *CLI Loopback SSO ([RFC 8252](https://www.rfc-editor.org/rfc/rfc8252)):* `kb auth login --sso [--provider <id>]` pre-binds `127.0.0.1:<ephemeral>/callback`, requires literal loopback host + exact port + PKCE `S256` + independent CLI `state`, renders an explicit browser consent screen naming the authenticated user and CLI session before redirecting a one-time exchange code (never access/refresh tokens), atomically exchanges the code, and closes the listener immediately on completion, denial, or timeout.
     - *Headless CLI Device Flow ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)):* `kb auth login --device [--provider <id>]` uses separate high-entropy `device_code` and human `user_code`, explicit browser confirmation at `/auth/device`, attempt budgets, and enforced polling intervals.
     - *First-class CLI PAT auth:* `kb auth login --token-stdin` and `KB_API_TOKEN` authenticate CLI operations via `kbl_pat_*` without placing secrets in `argv`.
   - **`request` (Trusted Proxy / Zero-Trust Header) flow:**
     - Provenance is verified strictly against `request.raw.socket.remoteAddress` (normalized IPv4/IPv6 CIDR match against `gateway.auth.trustedProxyCidrs`, independent of Fastify `trustProxy` / `X-Forwarded-For`) on both HTTP requests and WebSocket upgrades.
     - Untrusted edges strip declared proxy identity headers; duplicate/conflicting headers or expired/replayed proxy assertions fail closed (`401`).
     - Produces a per-request `proxy-session` principal (conflicting simultaneous cookie/Bearer identities fail closed with `401`). Browser state mutations require same-origin `Origin` + `kb_csrf` verification; `/api/auth/logout` clears local cookies and redirects to `upstreamLogoutUrl` (or renders an explicit proxy-managed session notice).
4. **Normalized `VerifiedIdentity` output:**
   `{ externalId: string; email?: string; emailVerified?: boolean; username?: string; usernameImmutable?: boolean; displayName?: string; groups?: readonly string[]; groupsComplete?: boolean; claims?: Record<string, unknown> }` (`externalId` is mandatory and non-empty).

### 2. Transactional Account Resolution (`AccountResolver` & `user_identities`)

1. **Immutable subject lookup & deterministic email-collision handling:**
   - `user_identities` enforces unique `(tenantId, providerNamespaceId, externalId) -> userId`.
   - When an existing subject logs in with a changed upstream `email`:
     - If unused in `tenantId` (and `emailVerified === true` or `trustDirectoryEmail: true`), `users.email` updates inside the login transaction.
     - If already owned by **another** `User` in `tenantId`, `AccountResolver` **never** merges accounts or overwrites `users.email`; the subject still logs into its existing `userId` with its existing local email intact, while `user_identities` records `externalEmail` + `conflictStatus: 'email_collision'` and emits a security audit event.
2. **Strict assurance & revalidated grants for passwordless invites, linking, and JIT (single DB transaction):**
   Within one `IDocumentDatabase` transaction (minting sessions only after commit):
   - **Passwordless invite activation:** Matches a pending, unexpired, unrevoked invite (`CD-9`) **only** when:
     1. Invite `allowedProviderNamespaces` (if specified) contains `providerNamespaceId`,
     2. Target roles exclude `system:owner`,
     3. Identity proves ownership via `email` with **`emailVerified === true`** (`undefined` is treated as `false`, unless `Owner` configured `assurance.trustDirectoryEmail: true` for that internal directory instance) — or via `username` when `assurance.immutableUsername: true` and `usernameImmutable === true`.
     - *Deferred-grant revalidation:* Invitation consumption revalidates target project/role existence, the invite's persisted `approvedPermissionsSnapshot` (failing closed if a target role's permissions expanded beyond the snapshot approved at issuance), the issuer's live ceiling (unless `durableInviteDelegation: true` was issued by an active `org-admin`/`Owner`), and applicable `project_memberships` exclusion policies before atomically setting `consumedAt`.
   - **Account linking to an existing active `User`:** Permitted interactively from a reauthenticated human browser session (`/account/identities/link`), or automatically **only** when `Owner` configured `allowVerifiedEmailLinking: true` on `providerNamespaceId` AND `emailVerified === true` AND target `User.isOwner === false`. Otherwise fails closed (`403 KB_AUTH_IDENTITY_CONFLICT`).
   - **JIT provisioning (`mode: 'jit'` vs `'invite-only'`):** Requires `emailVerified === true` (or `trustDirectoryIdentity: true`) and `allowedDomains` / `requiredGroups` match, never grants `system:owner` or `org-admin`, and atomically inserts `User` + `user_identities` + baseline org binding (`org-member` or `guest`).
3. **Bounded, source-provenanced IdP Group → Role synchronization:**
   - `idp_group_mappings` (`{ mappingId, tenantId, providerNamespaceId, externalGroupId, scopeType, projectId, roleId, requireFreshClaims: boolean, revision, enabled }`) is editable only by `browser-operator` principals holding `iam:idp-mappings:manage`, subject to the Privilege Ceiling, and never targets `system:owner`.
   - Synchronized `role_bindings` store `{ originType: 'idp-sync', originRef: mappingId }`. A synchronized grant is effective **only** while its source `mappingId`, `providerNamespaceId`, target `roleId`, and target `projectId` remain valid and enabled; disabling, deleting, or retargeting a mapping immediately invalidates its grants and advances `policyRevision`.
   - `user_identities` records `lastAuthoritativeGroupsAt`. When an authentication response omits `groups` (`undefined`) or marks them incomplete (`groupsComplete === false`), mappings with `requireFreshClaims: true` deny carry-over immediately on that login, while standard mappings preserve prior `idp-sync` grants only while `now < lastAuthoritativeGroupsAt + maxGroupClaimAgeMs` (default 24h), failing closed once expired. When an authentication response supplies an authoritative `groups: [...]` (`groupsComplete !== false`), `AccountResolver` reconciles `idp-sync` rows for `providerNamespaceId`, sets `lastAuthoritativeGroupsAt = now`, and bounds the resulting synchronized grant lifetime to `lastAuthoritativeGroupsAt + maxGroupClaimAgeMs` (for both standard and `requireFreshClaims: true` mappings).

### 3. Normative Human Assurance Matrix, `Owner` Protection, Full-Impact Privilege Ceiling, and `INV-08` Recovery

1. **Normative Assurance Matrix (reconciling `ADR-0061`, `S-103`, and `S-209`):**

   | Operation | Minimum Required Principal & Assurance |
   |---|---|
   | Ordinary permitted project/plugin operations | Any authenticated principal within PDP & credential bounds (`human`, `pat`, `proxy-session`, `automation`) |
   | Own PAT, session, and password management | Verified human browser session (`browser-operator`) OR interactive human CLI session (`cli-session`), preserving `S-103` |
   | IAM mutations (roles, memberships, invites, project visibility, `idp_group_mappings`, `AutomationGrant`, Platform Apps) | Verified human browser session (`browser-operator`: `SameSite=Strict` `HttpOnly` cookie + `Origin` + `X-CSRF-Token`) |
   | `operatorOnly` interactive agent/workflow approvals | Verified human browser session (`browser-operator`, excluding recovery-only tokens) |
   | `Owner` lifecycle mutations & `authProvider` trust/config changes | `owner-reauthenticated` (`Owner` browser session reauthenticated within 10m, `Owner` CLI step-up token for `S-209`, or scoped offline break-glass recovery session) |
   | Ambient `proxy-session` header identity | Ordinary operations only; IAM and `Owner` mutations require explicit step-up reauthentication |
   | Non-human principals (`pat`, `platform-app`, `host-runner`, `automation`) | Denied (`403 KB_AUTH_FORBIDDEN`) on all credential, IAM, `operatorOnly`, and provider-trust mutations |

2. **Complete `Owner` Lifecycle Protection & Single-Owner Invariant (`assertOwnerMutationAllowed`):**
   - Root `Owner` is uniquely bound per `(installationId, tenantId)` via `users.isOwner = true` (enforced by unique partial constraint; ownership transfer is an atomic single-transaction swap requiring `owner-reauthenticated`).
   - Secondary `org-admin`s are denied (`409 KB_AUTH_OWNER_PROTECTED`, audited) on **every** direct and indirect `Owner` mutation: disable, delete, `system:owner` modification/removal, `POST /auth/users/<ownerId>/password-reset-link`, password replacement, external identity link/unlink/replace, recovery settings, `authProvider` installation/configuration, and ownership transfer.
3. **Full-Impact Transactional Privilege Ceiling (`assertIamImpactAllowed`):**
   - Every IAM mutation executes inside a transaction optimistic-locked on `policyRevision`.
   - Every IAM mutation independently requires the canonical administrative action authorizing that mutation in its authoritative scope (`iam:roles:manage`, `iam:users:manage`, `iam:idp-mappings:manage`, `project:members:manage`, or `project:automations:manage`). Human assurance and Privilege Ceiling checks never substitute for this prerequisite (`403 KB_AUTH_FORBIDDEN` when missing).
   - For **every affected subject** and **every affected scope `S`** (evaluating organization scope and each affected project scope individually), the engine computes both `effectiveAdded = postEffective(subject, S) \ preEffective(subject, S)` and `effectiveRemoved = preEffective(subject, S) \ postEffective(subject, S)`, together with the full old and proposed permission sets of every directly created, modified, deleted, added, or removed role (including when a role currently has zero bindings):
     > **Normative ceiling rule:** `effectiveAdded`, `effectiveRemoved`, and every directly created, modified, deleted, added, or removed role's old and proposed permission sets in scope `S` **must** each be a subset (`⊆`) of the caller's pre-mutation effective authority in scope `S` (`403 KB_AUTH_PRIVILEGE_ESCALATION` on any violation, rolling back completely).
   - This uniformly governs direct role grants/removals, **excluding** an IdP-synced superior `project-admin`, **suppressing** superior inherited authority via explicit overrides, restoring inheritance, changing `project.visibility` or `defaultProjectRoleId`, editing/deleting shared role definitions across multiple projects, configuring `idp_group_mappings`, issuing invites, and creating `AutomationGrant`s.
4. **Offline Exclusive `INV-08` Break-Glass `Owner` Recovery (`kb-create doctor --recover`):**
   - Preserves `ADR-0020` offline exclusivity: acquires installer operation lock, verifies Host, Gateway, and any shared StateDaemon/DB writer are stopped (refusing execution if any active port or DB lock is held), and acquires exclusive maintenance DB ownership.
   - Targets `Owner` deterministically via `(installationId, tenantId, ownerUserId)` (requiring `--tenant <tenantId>` when multi-tenant is ambiguous; supports passwordless/email-less `Owner` accounts).
   - Within one atomic maintenance transaction: sets `Owner` `status = 'active'`, restores `system:owner`, revokes all `Owner` session families, revokes all `Owner` `kbl_pat_*` tokens, invalidates all previous `recovery_tokens`, advances `policyRevision`, and writes a 256-bit random recovery code's SHA-256 digest (`TTL = 15m`).
   - **Exclusive `0600` file delivery (`INV-08`):** The recovery code is delivered **exclusively** through `<platformRoot>/.kb/recovery/owner-recovery.code` (no TTY/stdout printing, no CLI JSON fields, no URLs, no logs, no telemetry, no reports). The utility verifies trusted directory ownership, creates `<platformRoot>/.kb/recovery` with `0700` owner-only permissions, rejects symlinks/hardlinks/unsafe targets, and atomically writes the `0600` file (`O_CREAT | O_EXCL` temp file + `fsync` + atomic rename); if protected file creation fails, the DB recovery token transaction rolls back before exiting non-zero. Local recovery files are unlinked automatically on token consumption, replacement, or expiry sweep.
   - After restarting the platform, exchanging the code via rate-limited `POST /api/auth/recover` (Studio `/recover` form or `kb auth recover --code-stdin`) atomically consumes the digest and establishes a bounded `owner-reauthenticated` repair session.

### 4. Unified Decision Engine, Deterministic Project Exclusion, Authority Continuity, and Revision Freshness

1. **Single `PolicyDecisionPoint` (`@kb-labs/policy-runtime`):**
   Evaluates `AuthorizationRequest { principal, resource, action, context }` across enumeration, discovery, execution, and delegation.
2. **Normative Project Resolution Algorithm (reconciling `ProjectMembershipPolicy` & `idp-sync`):**
   `project_memberships` persists `{ tenantId, projectId, userId, mode: 'inherit' | 'explicit', blockIdpSync: boolean, revision, updatedAt, updatedBy }`. For human user `U` on project `P`:
   ```ts
   const manual = activeManualProjectRoles(U, P);   // originType === 'manual'
   const synced = activeValidIdpProjectRoles(U, P); // valid enabled mapping & within maxGroupClaimAgeMs

   if (isGlobalProjectAdministrator(U)) {           // system:owner or org-admin (cannot be excluded at project scope)
     return globalProjectPermissions(U, P);
   }
   if (membership.mode === 'explicit') {
     if (manual.length === 0) {
       return []; // Explicit exclusion (writes blockIdpSync: true): ALWAYS zero permissions, overriding org default AND IdP sync
     }
     return permissionsOf(membership.blockIdpSync ? manual : union(manual, synced));
   }
   const inherited = (P.visibility === 'organization' && isOrgMember(U))
     ? [tenant.defaultProjectRoleId]
     : [];
   return permissionsOf(union(inherited, synced));
   ```
   - IdP login reconciliation **never** modifies `project_memberships.mode` or `blockIdpSync`; `idp-sync` rows may remain recorded for provenance while excluded, contributing zero authority until an authorized admin invokes **Restore inheritance** (`mode: 'inherit', blockIdpSync: false`).
3. **Credential-Discriminated Scoped PATs & Distinct Cache Keys:**
   - `AuthenticatedPrincipal` (`kind: 'pat'`) carries `{ tokenId, ownerUserId, tenantId, allowedProjectIds: readonly string[] | null, allowedPermissions: readonly string[] | null }`. `null` = unconstrained within owner's live authority; `[]` = zero authority. Project-constrained PATs receive zero org-admin authority, and `['workflows:read'] ∩ ['*'] = ['workflows:read']`.
   - **Permission-enumeration caches** key by `(tenantId, principalKind, principalId, credentialId, projectId, constraintFingerprint, policyRevision)`.
   - **Authorization-decision caches** additionally include `(action, resourceKind, pluginId, surfaceId, executionId, targetUserId, humanAssurance, catalogRevision)`. Dynamic-ownership and `owner-reauthenticated` checks are never cached.
   - **Time-bounded evidence deadline (`authorityValidUntil`):** Every cached enumeration or decision dependent on expiring evidence carries `authorityValidUntil` equal to the earliest applicable credential, synchronized-claim (`lastAuthoritativeGroupsAt + maxGroupClaimAgeMs`), lease, or delegation expiry. Cached entries are reusable **only** when both the authoritative `policyRevision` matches **and** `now < authorityValidUntil`; expiry takes effect independently of database mutations, `eventBus` delivery, or subsequent logins across HTTP, MCP, active WS/SSE streams, and asynchronous workflow steps.
4. **Authoritative Route Scope Classification & Execution Provenance:**
   - Every route declares `AuthorizationScope: 'public' | 'organization' | 'project' | 'execution' | 'self' | 'internal-service'` (enforced by static workspace check `check-route-auth-scope.mjs` under `INV-07` / `INV-12`).
   - Host `/api/v1/plugins/*` enforces `plugins:read` / `plugins:write` on the authoritative target `projectId`; State Daemon, `/platform/v1/:adapter/:method`, Marketplace, and Marketplace Registry enforce canonical scoped permissions.
   - Generic `/api/v1/execute` requires `projectId` + server-resolved manifest surface before dispatch and records `{ executionId, tenantId, projectId, pluginId, initiatorPrincipalRef, policyRevision }` enforced by `/api/v1/execute/:id/cancel` and `/clients/connect`.
5. **Asynchronous Workflow & Automation Authority Continuity:**
   - `_system` is strictly a storage namespace coordinate and **never** confers `*`.
   - **Interactive workflow runs (including queued steps, retry, resume, and child dispatch):** persist an immutable `InitiatingPrincipalRef` (`{ tenantId, projectId, principalKind, principalId, credentialId, initiatorUserId?, credentialConstraints, submittedExecutionCeiling }` — never raw bearer tokens and **never** reconstructing authority from `initiatorUserId` alone). Before every protected plugin step, retry, resume, or child workflow dispatch, the worker verifies the originating credential (`sessionFamilyId` or `tokenId`) remains active and computes:
     `effectiveStepAuthority = livePrincipalAuthority ∩ originalCredentialConstraints ∩ submittedExecutionCeiling ∩ workflowRestriction ∩ parentExecutionAuthority ∩ currentProjectPolicy`.
     Revoked or missing initiating credentials fail closed (`403 KB_AUTH_FORBIDDEN`).
   - **Persistent cron & webhook automations (`AutomationPrincipal`):** use **durable service delegation** via explicit project-bound `AutomationGrant` (`{ grantId, tenantId, projectId, automationId, trigger: 'cron' | 'webhook', allowedPluginIds, allowedPermissions }`), validated against the configuring `browser-operator`'s Privilege Ceiling at creation/edit time, audited in `security_audit_events`, independent of subsequent staff turnover of the configuring user, and immediately bounded by current project plugin enablement and `policyRevision` revocation of the grant itself.
6. **Authoritative `policyRevision` Freshness:**
   - Every mutation affecting effective authority (roles, bindings, `project_memberships`, project visibility, `defaultProjectRoleId`, `idp_group_mappings`, `automation_grants`, `authProvider` trust, credential/session revocation, `User.status`) atomically increments `policyRevision` in the same database transaction.
   - Once committed, every subsequent protected decision validates cached entries against the authoritative `policyRevision` (or fails closed if authoritative state is unreachable); `eventBus` notifications and KV mirrors only accelerate invalidation and never excuse stale post-commit reads. Active WS/SSE/MCP streams revalidate before every protected frame/call and terminate revoked connections within a bounded `<= 1s` sweep.

### 5. Two-Tier Plugin RBAC, IPC-Safe `PluginCallerDescriptor`, and Studio SDK

1. **Tier 1 — Platform-Enforced Binary Perimeter (`plugin:<pluginId>:access`):**
   - Synthesized for every installed plugin `<pluginId>`; initial `defaultGrantApplied` runs once on first sight so upgrades never re-grant revoked permissions.
   - Enforced across all Studio/plugin registries and authenticated `/plugins/*/widgets/*` bundles (`Cache-Control: private, no-store`), Studio navigation/routes (`<ForbiddenPage />`), REST/SSE (`200`)/WS (`101`) mounters (with live revocation stream close), `/commands/execute` + `/api/v1/execute`, and collision-free canonical MCP `tools/list` + `tools/call`.
2. **Tier 2 — Opt-In Granular Capabilities & IPC-Safe `ctx.caller`:**
   - `ManifestV3.rbac.permissions` registers `plugin:<pluginId>:<slug>`; `requiredPermissions` gates `cli.commands`, `rest.routes`, `sse.streams`, `ws.channels`, and `studio.{pages,menus,panel}` (requiring both `plugin:<pluginId>:access` and each listed capability).
   - `PluginContextDescriptor` carries JSON-serializable `caller: PluginCallerDescriptor` across `in-process`, `worker-pool`, and `container` IPC; `context-factory.ts` materializes frozen `ctx.caller` (`hasPermission`, `requirePermission`), stripping internal `x-kb-auth-*` headers from `hostContext.headers`. Both backend `ctx.caller` and Studio `usePermissions()` share `resolvePluginPermissionId(selfPluginId, id)` (resolving short slugs to `plugin:<selfPluginId>:<id>`, rejecting foreign `plugin:<other>:*` checks with `KB_RUNTIME_INPUT_INVALID`, and honoring `*` in `local` mode unless `policy.localSimulatePermissions` is active).

### 6. Safe Idempotent Upgrade Migration (No Timestamp-Based `Owner` Guessing)

Startup migration upgrades pre-ADR-0063 databases transactionally and idempotently:
1. Seeds built-in `roles` and `policyRevision = 1`, migrating `tenant-member` rows to `org-member` and backfilling `auth_provider_instances` + `user_identities` without breaking active sessions or `kbl_pat_*` hashes.
2. **Strict `Owner` promotion rule:** Promotes **only** a uniquely identified active `bootstrapManaged: true` administrator or the **sole** eligible active `tenant-admin` in the tenant to `isOwner = true` (`system:owner`). Where ownership is ambiguous (multiple active `tenant-admin`s without unique bootstrap provenance, disabled bootstrap admin, or zero eligible admins), migration preserves existing admins as `org-admin`, **refuses** automatic `Owner` guessing by creation timestamp, logs a prominent security audit diagnostic, and requires explicit offline operator selection (`kb-create doctor --recover --tenant <tenantId> --select-owner <userId>`).

## Consequences

- Closes all residual interactions between explicit project exclusion and IdP sync (`CR-01`), scoped PAT continuity across asynchronous workflows (`CR-02`), full-impact effective diff Privilege Ceiling & deferred invites (`CR-03`), authoritative `policyRevision` reads (`HR-01`), exclusive `0600` recovery file lifecycle (`HR-02`), cross-ADR assurance reconciliation (`HR-03`, `ADR-0020`, `ADR-0061`, `S-209`), deterministic `Owner` migration (`HR-04`), bounded IdP claim freshness (`HR-05`), full `INV-15` adapter installation policy (`HR-06`), and distinct decision cache keys (`HR-07`).
- Every step across `S-398` through `S-403` (76 atomic steps) has a strict 1-to-1 primary verification owner across declarative `kb-journey` YAML, binary-backed Go suites, and live unmocked Playwright E2E.

## Addendum (2026-12-25): Local Operator Assurance, Realm Isolation, and Principal-Based Enforcement

1. **One policy engine across modes:** `authEnabled` determines whether interactive login is required. Authorization, plugin catalog filtering, live revocation, and runtime identity propagation are determined solely by the authenticated principal (`LocalPrincipal`, `HumanPrincipal`, `PatPrincipal`, `PlatformAppPrincipal`, `MachinePrincipal`).
2. **Realm isolation (`local` vs `secured`):** Every persisted PAT carries `realm: 'local' | 'secured'` (missing legacy value treated as `'secured'`). Local startup seeds built-in roles, the synthetic `local-admin` owner (`tenantId: 'local'`, no password, no IdP link, no login session), and plugin catalog grants strictly under `'local'`, and never invokes secured owner migration/bootstrap. Secured startup never trusts or promotes `'local'` identities or tokens regardless of `Host` resolution.
3. **Local operator provenance & dedicated management guards:** `requireHumanSession()` remains strictly limited to secured human sessions. Local token and role management uses dedicated `requireTokenManager` / `requireRoleManager` guards requiring `principal.kind === 'local'` plus verified loopback same-origin (or non-browser loopback CLI) provenance; `pat` and foreign browser origins fail closed (`403`).
4. **Fail-closed credential precedence & simulation scope:** Any request carrying an `Authorization` header in `local` mode never falls back to `local-admin` on validation failure (`401`). `policy.localSimulatePermissions` applies exclusively to `LocalPrincipal` and never widens or alters `PatPrincipal`. Missing PAT records in `UnifiedPolicyDecisionPoint` fail closed with empty permissions.
5. **External MCP auth default:** `gateway.access.localMcpAuth` defaults to `'required'` (`'optional'` opt-in), preventing anonymous callers from inheriting `local-admin` on the external MCP interface.
6. **Delegated PAT scope model:** PAT issuance accepts only `'all'` (full owner delegation ceiling), server-resolved non-wildcard role snapshots (`role:<id>`), or explicit catalog permissions (`allowedPermissions`), avoiding heuristic presets whose safety cannot be guaranteed across arbitrary plugins.

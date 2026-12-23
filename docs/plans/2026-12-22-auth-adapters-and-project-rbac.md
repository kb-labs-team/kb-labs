# Pluggable Auth Adapters, Account Resolution, and Project-Scoped RBAC — Architecture & Verification Plan

- **Date:** 2026-12-22 (Rev 3 — final closure after Round 2 security review)
- **Architecture:** [ADR-0063](../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0020](../adr/0020-identity-and-authentication.md), [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- **Product Cases (76 atomic steps, 1-to-1 verification ownership):**
  - [S-398](../qa/scenarios/S-398-custom-auth-adapter-and-cli-sso.md) (`S-398.1`–`S-398.17`) — Privileged `INV-15`-verified auth adapters, `credentials`, cross-site `POST` SAML `AuthTransaction`, RFC 8252/8628 CLI SSO, socket-verified `request` proxy SSO, and PAT CLI login
  - [S-399](../qa/scenarios/S-399-external-identity-linking-jit-and-sso-invites.md) (`S-399.1`–`S-399.15`) — Immutable `(providerNamespaceId, externalId)` linking, revalidated invites/JIT, collision-safe email updates, freshness-bounded IdP group sync, and authoritative `policyRevision` revocation
  - [S-400](../qa/scenarios/S-400-owner-protection-delegated-iam-and-break-glass-recovery.md) (`S-400.1`–`S-400.17`) — Complete `Owner` lifecycle protection, full-impact effective-diff Privilege Ceiling, assurance matrix, non-guessing `Owner` migration, and exclusive `0600`-file Break-Glass recovery
  - [S-401](../qa/scenarios/S-401-organization-and-project-scoped-rbac.md) (`S-401.1`–`S-401.10`) — Custom roles, authoritative `ProjectMembershipPolicy` exclusion overriding IdP sync, private projects, distinct enumeration/decision PAT caches, and full service route scoping
  - [S-402](../qa/scenarios/S-402-platform-enforced-plugin-visibility-and-perimeter-rbac.md) (`S-402.1`–`S-402.9`) — Zero-code `plugin:<id>:access` across Studio registries/widgets, REST/SSE/WS (`101`), `/commands/execute` + `/api/v1/execute`, `/clients/connect`, MCP, and workflows/cron/webhooks
  - [S-403](../qa/scenarios/S-403-granular-plugin-rbac-surfaces-and-sdk.md) (`S-403.1`–`S-403.8`) — `ManifestV3.rbac` capability catalog, granular REST/SSE/WS/CLI/MCP gates, IPC-serializable `PluginCallerDescriptor`, PAT-preserving async workflows, and race-free Studio `usePermissions()`

---

## 1. End-to-End Architecture & Persistent Schema

```mermaid
flowchart TD
  subgraph Ingress["1. Authentication & Transaction Seam"]
    BrowserCLI["Studio /login, /recover + CLI (--provider, --sso, --device, --token-stdin)"]
    Adapter["Owner-Approved INV-15 IAuthAdapter (providerNamespaceId)"]
    AuthTx["AuthTransaction + AssertionReplayGuard (IKVStore, CD-9)"]
    BreakGlass["Offline Exclusive kb-create doctor --recover (0700 dir / 0600 file only)"]
    BrowserCLI --> AuthTx
    AuthTx --> Adapter
    Adapter -->|"VerifiedIdentity {externalId, email?, emailVerified?, groups?, groupsComplete?}"| Resolver
    BreakGlass -->|"POST /api/auth/recover (256-bit single-use digest)"| SessionMint
  end

  subgraph Account["2. Transactional Account Layer (IDocumentDatabase)"]
    Resolver["AccountResolver (single DB tx: user_identities + revalidated invites + JIT + idp_group_mappings)"]
    Users["users (unique isOwner per tenant, status) + sessions + user_api_tokens (scoped kbl_pat_*)"]
    Resolver --> Users
    Users --> SessionMint["AuthenticatedPrincipal (human | pat | proxy-session | platform-app | host-runner | automation)"]
  end

  subgraph Authz["3. Unified Decision Engine (@kb-labs/policy-runtime)"]
    PolicyStores["roles + project_memberships (inherit | explicit + blockIdpSync) + role_bindings (originRef) + automation_grants"]
    Catalog["rbac_plugin_catalog (Platform PERMISSIONS + plugin:<id>:access + ManifestV3.rbac)"]
    Rev["Authoritative policyRevision (atomic DB tx validation + bounded <=1s stream close)"]
    PDP["PolicyDecisionPoint (Axis B) + Effective-Diff Privilege Ceiling"]
    PolicyStores --> PDP
    Catalog --> PDP
    Rev --> PDP
  end

  subgraph Planes["4. All Execution & Discovery Planes (Orthogonal to Axis A & Axis C)"]
    P1["Studio & Plugin Registries + Authenticated Widgets + usePermissions()"]
    P2["Plugin HTTP / SSE (200) / WS (101) + Granular Stream Revocation"]
    P3["Project CLI (/commands/execute & project-bound /api/v1/execute + /clients/connect)"]
    P4["MCP Daemon (collision-safe canonical tool-builder + tools/list & tools/call)"]
    P5["Host, State, Marketplace/Registry & Credential-Preserving InitiatingPrincipalRef / AutomationGrant Workflows"]
  end

  SessionMint --> PDP
  PDP --> P1
  PDP --> P2
  PDP --> P3
  PDP --> P4
  PDP --> P5
```

### Persistent Collections & KV Stores

1. **`auth_provider_instances`**: `{ providerNamespaceId, tenantId, providerId, adapterPackageId, adapterVersion, adapterIntegrity, issuerOrDirectoryId, assurancePolicy, status, updatedByOwnerAt }`.
2. **`auth_transactions` & `auth_assertion_replay`** (`IKVStore`, explicit `expiresAt > now` `CD-9`): one-shot browser/CLI auth transactions + SAML/JWT assertion replay digests.
3. **`users`**: `{ userId, tenantId, email?, username?, displayName?, status: 'pending' | 'active' | 'disabled', isOwner: boolean, createdAt, updatedAt }` (unique partial index ensuring at most one `isOwner: true` per `(installationId, tenantId)`).
4. **`user_identities`**: `{ identityId, tenantId, userId, providerNamespaceId, providerId, externalId, externalEmail?, externalUsername?, lastAuthoritativeGroupsAt?: number, conflictStatus?: 'none' | 'email_collision', createdAt, lastLoginAt }` (unique `(tenantId, providerNamespaceId, externalId)`).
5. **`invites`**: `{ inviteId, tenantId, email?, username?, allowedProviderNamespaces?: string[], requireVerifiedEmail: boolean, orgRoleIds: string[], projectPolicies?: Array<{ projectId: string; roleIds: string[] }>, approvedPermissionsSnapshot: Record<string, string[]>, durableInviteDelegation: boolean, authMode: 'any' | 'sso-only' | 'password', tokenHash, expiresAt, consumedAt?, revokedAt?, createdBy }`.
6. **`recovery_tokens`**: `{ recoveryId, installationId, tenantId, ownerUserId, tokenHash, expiresAt, consumedAt?, createdAt }`. Raw 256-bit code is written **exclusively** via atomic `O_CREAT | O_EXCL` (`0600`) inside owner-verified `0700` `<platformRoot>/.kb/recovery/owner-recovery.code` (never TTY/stdout, JSON, URLs, logs, or telemetry per `INV-08`; DB tx rolls back if file delivery fails; file unlinked on consume/replace/expiry).
7. **`roles`**: `{ roleId, tenantId, slug, title, description?, scope: 'organization' | 'project', permissions: string[], builtIn: boolean, immutablePermissions: boolean, revision, createdAt, updatedAt }`.
8. **`project_memberships`**: `{ tenantId, projectId, userId, mode: 'inherit' | 'explicit', blockIdpSync: boolean, revision, updatedAt, updatedBy }` (unique `(tenantId, projectId, userId)`). **When `mode === 'explicit'` and there are zero active manual (`originType: 'manual'`) project bindings, effective project permissions are `[]` regardless of organization inheritance, existing `idp-sync` bindings, or subsequent IdP group assertions** (`blockIdpSync: true` is persisted on exclusion and untouched by IdP login reconciliation).
9. **`role_bindings`**: `{ bindingId, tenantId, scopeType: 'organization' | 'project', projectId: string | '_org', userId, roleId, originType: 'system' | 'manual' | 'idp-sync', originRef: string, grantedBy, createdAt }` (unique `(tenantId, scopeType, projectId, userId, roleId, originType, originRef)`).
10. **`idp_group_mappings`**: `{ mappingId, tenantId, providerNamespaceId, externalGroupId, scopeType: 'organization' | 'project', projectId: string | '_org', roleId, requireFreshClaims: boolean, maxGroupClaimAgeMs: number, enabled: boolean, revision, updatedBy, updatedAt }`. Disabling, deleting, or retargeting a mapping immediately invalidates its grants and increments `policyRevision`.
11. **`automation_grants`**: `{ grantId, tenantId, projectId, automationId, trigger: 'cron' | 'webhook', allowedPluginIds: string[], allowedPermissions: string[], configuredByUserId, revision, updatedAt }` (durable service delegation bounded by configuring operator's Privilege Ceiling at creation/edit).
12. **`rbac_plugin_catalog` & `policy_revisions`**: `rbac_plugin_catalog` tracks `defaultGrantApplied` per permission; `policy_revisions` stores the authoritative monotonic `{ tenantId, policyRevision }` validated before any cached decision reuse.
13. **`security_audit_events`**: immutable audit log for provider trust, `Owner` blocks, Privilege Ceiling denials, email collisions, IdP sync, migrations, and break-glass lifecycle.

---

## 2. Dependency-Ordered Implementation Waves

### Wave 0 — Principal Model, Route Scope Inventory, Assurance Matrix, and Safe Migration Contract
- Define `AuthenticatedPrincipal` (`human`, `pat`, `proxy-session`, `platform-app`, `host-runner`, `automation`, `local`), `InitiatingPrincipalRef`, `HumanAssurance`, `AuthorizationScope`, and `AuthorizationRequest` / `AuthorizationDecision` in `@kb-labs/core-contracts`.
- Add mechanical check `scripts/checks/check-route-auth-scope.mjs` (`INV-07` / `INV-12`) failing on any unclassified route across Gateway, Host, REST, Workflow, State, Marketplace, and Registry.
- Implement idempotent startup migration with **strict non-guessing `Owner` selection** (promoting only unique active `bootstrapManaged: true` or sole active `tenant-admin`; refusing timestamp-based `Owner` guessing when multiple admins exist and requiring offline `--select-owner <userId>`).

### Wave 1 — Extension Contracts, IPC Caller Descriptor, and `INV-15` Auth Adapter Loader (`core/contracts`, `core/plugin-contracts`, `core/runtime`)
- Evolve `identity-provider.ts` into `IAuthAdapter` (`credentials`, `redirect` `GET`+`POST` with `AssertionReplayGuard`, `request` socket-CIDR proxy headers) + `ProviderPublicDescriptor`.
- Wire `authProvider` installation and loading through the full `INV-15` pipeline (7-day release-age cooldown, build allowlists, exotic subdep blocking, integrity/signature verification) and `INV-02` public contract check **before** executing any adapter factory or package code, gated by `owner-reauthenticated`.
- Extend `ManifestV3` with `rbac.permissions`, normalized `requiredPermissions` across CLI, REST, SSE, WS, and Studio pages/menus/panels, and JSON-serializable `PluginCallerDescriptor` materialized into frozen `ctx.caller` inside `context-factory.ts`.

### Wave 2 — Unified Project-Scoped PDP, Authoritative Exclusion, Effective-Diff Ceiling, and Scoped PAT Caches (`core/policy-runtime`, `services/gateway`)
- Implement `@kb-labs/policy-runtime` with the normative `ProjectMembershipPolicy` resolution algorithm (`explicit` empty manual set + `blockIdpSync: true` overriding org defaults and IdP sync), authoritative `policyRevision` + `authorityValidUntil` time-bounded cache freshness validation, and distinct enumeration vs decision cache keys.
- Implement `assertOwnerMutationAllowed` (Single-Owner invariant + full indirect-takeover protection) and transactional `assertIamImpactAllowed` requiring the independent administrative action (`iam:roles:manage`, `iam:users:manage`, `iam:idp-mappings:manage`, `project:members:manage`, `project:automations:manage`) **and** verifying `effectiveAdded`, `effectiveRemoved`, and complete old/proposed role permission sets (including unbound roles) across every affected subject and project/org scope.
- Enforce the Normative Assurance Matrix across browser sessions, CLI sessions (`S-103`, `S-209` with Owner step-up), `proxy-session`, scoped `kbl_pat_*`, and recovery sessions.

### Wave 3 — `AuthTransaction`, `AccountResolver`, CLI RFC 8252/8628 SSO, Proxy Auth, and Exclusive-File `INV-08` Recovery (`services/gateway`, `sdk`, `cli`, `tools/kb-create`)
- Implement `AuthTransaction` (`kb_auth_tx` `SameSite=Lax` for `GET`; `kb_auth_tx_post` `Path=/api/auth/oauth; HttpOnly; Secure; SameSite=None` for cross-site HTTPS `POST`; 64 KiB cap; `AssertionReplayGuard`).
- Implement single-transaction `AccountResolver`: `(tenantId, providerNamespaceId, externalId)` lookup, non-merging email-collision audit, `emailVerified === true` + deferred-ceiling-revalidated invite activation, `Owner`-excluded verified linking, `jit` vs `invite-only`, and `maxGroupClaimAgeMs`-bounded IdP group sync.
- Implement CLI `kb auth login --provider`, RFC 8252 `--sso`, RFC 8628 `--device`, and `--token-stdin` / `KB_API_TOKEN`; implement `request.raw.socket.remoteAddress` CIDR-verified `request` header auth with CSRF and explicit logout handling.
- Upgrade offline exclusive `kb-create doctor --recover` (`--select-owner` support, session + Owner PAT + prior token revocation, atomic `0700` dir / `0600` file delivery to `<platformRoot>/.kb/recovery/owner-recovery.code` with rollback on write failure and automatic unlink, rate-limited `POST /api/auth/recover`).

### Wave 4 — Complete Multi-Plane Enforcement, Granular Stream Revocation, and Credential-Preserving Workflows (`services/*`, `core/plugin-execution`)
- Enforce `AuthorizationScope` across Host `/api/v1/projects*`, Host `/api/v1/plugins/*`, project-bound `/api/v1/execute` + `/cancel`, `/clients/connect`, State, `/platform/v1/:adapter/:method`, Marketplace, and Registry.
- Persist `InitiatingPrincipalRef` (preserving originating `kbl_pat_*` constraints and checking live credential validity before every step, retry, resume, and child workflow) and durable ceiling-bounded `AutomationGrant` for cron and webhook runs in Workflow Daemon/Worker.
- Enforce `plugin:<id>:access` + `requiredPermissions` across all Studio/plugin registries, authenticated `no-store` widget assets, REST/SSE (`200`)/WS (`101`) mounters (with `<= 1s` active stream termination on capability or plugin revocation), `/commands/execute`, and collision-checked canonical MCP `tools/list` + `tools/call`.

### Wave 5 — Studio Dynamic Login, `/recover`, Role Matrix, Project Access, and Race-Free `usePermissions()` (`studio/*`)
- `/login` dynamic `credentials` fields & `redirect` buttons, `/recover` one-time code form, race-free `AbortController` project-permission switching in `AuthProvider` / `PluginPageV2` / `PluginContextPanel`, `/admin/roles`, `/admin/users`, and Project Access (`Exclude from project` vs `Restore inheritance`).

---

## 3. Strict 1-to-1 Journey & E2E Verification Matrix (76 Steps, Zero Duplicate Claims)

Every single step in `S-398`–`S-403` has **exactly one** primary claiming suite (`76/76`, zero duplicate claims). Because `kb-journey audit` alone does not gate `release: false` cases across Go and Playwright layers simultaneously, Wave 0 adds a dedicated cross-layer evidence aggregation check verifying that all 76 step IDs across Declarative YAML, Binary-Backed Go `kb-journey`, and Live Playwright E2E report `PASS` with zero duplicate primary claims before promoting `S-398`–`S-403` to `status: active`:

| Suite / File | Layer & Shard | Primary Claimed Steps (Exact 1-to-1 Ownership) |
|---|---|---|
| `tools/kb-journey/suites/auth/adapter-and-identity.journey.yaml` | Declarative YAML (`auth-secured`) | `S-398.1`, `S-398.10`, `S-398.16`, `S-399.1`, `S-399.2`, `S-399.7`–`S-399.9`, `S-399.12`–`S-399.14` *(11 steps)*: Catalog discovery (`GET /auth/providers` zero-secret check), non-Owner & `INV-15` policy rejection on `authProvider` (`S-398.10`), credential schema bounds/legacy login/redaction (`S-398.16`), strict `emailVerified === true` + deferred-ceiling-revalidated invite activation (`S-399.1`, `S-399.7`), `providerNamespaceId` issuer-swap block (`S-399.8`), email-rename & collision isolation (`S-399.2`, `S-399.9`), and IdP mapping provenance, mapping disable/delete invalidation, & `maxGroupClaimAgeMs` expiry (`S-399.12`–`S-399.14`). |
| `tools/kb-journey/suites/auth/delegated-iam-and-project-rbac.journey.yaml` | Declarative YAML (`auth-secured`) | `S-400.1`–`S-400.4`, `S-400.8`–`S-400.11`, `S-401.1`–`S-401.4`, `S-401.6`–`S-401.10` *(17 steps)*: Direct & indirect `Owner` takeover block (`S-400.1`, `S-400.8`), full-impact effective-diff Privilege Ceiling across direct grants, IdP-synced admin exclusion, inherited-role suppression, shared-role edits, and deferred invites (`S-400.2`–`S-400.3`, `S-400.9`–`S-400.11`), assurance matrix (`S-400.4`), explicit exclusion overriding active IdP `project-admin` mapping across re-logins (`S-401.7`), real `POST .../workflow/workflows/wf-smoke/runs` check (`S-401.4`), enumeration vs decision dual-PAT cache isolation (`S-401.6`, `S-401.8`), and Host `/api/v1/plugins/*`, State, & Registry scoping (`S-401.9`, `S-401.10`). |
| `tools/kb-journey/suites/auth/plugin-perimeter-and-capabilities.journey.yaml` | Declarative YAML (`auth-secured`) | `S-402.1`, `S-402.4`–`S-402.6`, `S-402.9`, `S-403.1`–`S-403.3`, `S-403.8` *(9 steps)*: `plugin:@kb-labs/demo-plain:access` and `@acme/release-pro` catalog & registry checks, anonymous/`HEAD`/project-less/revoked widget `.js` `no-store` fetches (`S-402.9`), CLI `/commands/execute` + project-bound `/api/v1/execute` (`S-402.4`, `S-402.6`), canonical MCP `kb-labs-demo-plain__hello` and `acme-release-pro__approve` checks (`S-402.5`, `S-403.2`), `ctx.caller` `--force` & foreign-namespace rejection (`S-403.3`), and upgrade non-restoration + MCP collision rejection (`S-403.8`). |
| `tools/kb-journey/suites/auth/real_cli_sso_and_proxy_test.go` | Binary-Backed Go (`kb-journey`) | `S-398.4`–`S-398.6`, `S-398.11`–`S-398.13`, `S-398.17` *(7 steps)*: CLI stdin `--provider corp-ldap` (`S-398.17`) & `--token-stdin` / `KB_API_TOKEN` (`S-398.5`), RFC 8252 loopback listener + consent + negative tests (`S-398.4`, `S-398.11`), RFC 8628 `--device` throttling (`S-398.12`), and dual-listener TCP proxy testing `request.raw.socket.remoteAddress` vs spoofed `X-Forwarded-For` and malformed proxy headers (`S-398.6`, `S-398.13`). |
| `tools/kb-journey/suites/auth/real_transactions_recovery_and_streams_test.go` | Binary-Backed Go (`kb-journey`) | `S-399.4`, `S-399.6`, `S-399.10`–`S-399.11`, `S-399.15`, `S-400.5`, `S-400.7`, `S-400.12`–`S-400.17`, `S-402.3`, `S-402.7`–`S-402.8`, `S-403.6`–`S-403.7` *(18 steps)*: Concurrent JIT/invite tx & rollback (`S-399.4`, `S-399.10`–`S-399.11`), post-commit `policyRevision` enforcement with both `eventBus` and KV mirror interrupted (`S-399.6`, `S-399.15`), concurrent demotion vs IAM grant race (`S-400.12`), offline `kb-create doctor --recover` active-service refusal, multi-tenant/passwordless Owner targeting, `0700`/`0600` symlink/write-failure rollback & `INV-08` zero-leak verification, CLI `kb auth recover --code-stdin` (`S-400.17`), concurrent exchange throttling (`S-400.5`, `S-400.7`, `S-400.13`–`S-400.15`), non-guessing multi-admin DB migration (`S-400.16`), binary & capability-gated SSE (`200`) / WS (`101`) + `/clients/connect` live revocation + IPC/Axis-A parity (`S-402.3`, `S-402.8`, `S-403.6`), and `InitiatingPrincipalRef` constrained-PAT continuity + `AutomationGrant` workflows (`S-402.7`, `S-403.7`). |
| `e2e/auth/*.spec.ts` & `e2e/studio/*.spec.ts` | Live Unmocked Playwright (`studio-live` & perimeter PR Docker E2E + local Studio run) | `@S-398.2`, `@S-398.3`, `@S-398.7`–`@S-398.9`, `@S-398.14`–`@S-398.15`, `@S-399.3`, `@S-399.5`, `@S-400.6`, `@S-401.5`, `@S-402.2`, `@S-403.4`, `@S-403.5` *(14 steps)*: Studio dynamic `corp-ldap` form (`@S-398.2`), OIDC `GET` & genuinely cross-site (`idp.example.test` → `acme.kblabs.test`) HTTPS form `POST` SAML callback + authenticated destination API calls (`@S-398.3`, `@S-398.7`–`@S-398.9`), header-SSO CSRF, dual-principal conflict & logout UX (`@S-398.14`–`@S-398.15`), unverified email linking refusal (`@S-399.3`), IdP group sync UI (`@S-399.5`), Studio `/recover` one-time code login (`@S-400.6`), Project Access instant refresh (`@S-401.5`), `project-alpha` vs `project-beta` sidebar/palette/`<ForbiddenPage />` (`@S-402.2`), race-free federated `usePermissions()` (`@S-403.4`), and real `local`-mode browser + backend wildcard `*` vs `localSimulatePermissions` (`@S-403.5`). |

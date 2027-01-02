# Release Auth Experience — Architecture & UX Plan v7 (`S-506`)

- **Date:** 2027-01-02
- **Revision:** v7 (**No Legacy Compatibility** + closes final 3 P1, 3 P2 & 2 Wave 0 notes from `gpt-6.3-astra` v6 review)
- **Status:** Draft v7 (ready for Wave 0 implementation; optional static v7 verification)
- **Worktree:** `.worktrees/auth-experience` (branch `codex/auth-experience` from `origin/master` @ `dbc93b5bb`)
- **Related:** [ADR-0020](../adr/0020-identity-and-authentication.md), [ADR-0049](../adr/0049-unified-error-envelope-and-catalog.md), [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0062](../adr/0062-studio-and-plugin-internationalization.md), [ADR-0063](../adr/0063-pluggable-auth-adapters-and-project-rbac.md), `S-042`, `S-104`, `S-105`, `S-109`, `S-222`, `S-362`, `S-398`, `S-399`, `S-400`

### Revision Summary (v6 → v7)
- **P1-1 — 3-State Tenant Classification Before `ensureBuiltInRoles`:** Classified each tenant inside one transaction **before** writing built-in roles (`roles-store.ts:329–355`) into: *(1) fresh*, *(2) demonstrably pre-ADR-0063* (preserving `S-400.16` `iam-guards-migration-and-recovery.test.ts:834` & `tx_recovery_streams_harness.mjs:726`), or *(3) initialized with missing revision* (fail closed before `server.listen()` with zero reseed).
- **P1-2 — Unified Per-Tenant Bootstrap Completion Gate:** Tracked completion across **both** password bootstrap (`bootstrap.ts:515–533`) AND passwordless `ownerIdentity` bootstrap (`bootstrap.ts:535–613`, setting `bootstrapFailed = true` inside its catch block too), gated per tenant, with interrupted passwordless → restart regression.
- **P1-3 — Strict Authoritative Revision Reads in All Secured PDP Decisions:** Migrated `policy-pdp.ts:1038`, `:1098`, `:1106`, and `:1256` to strict `getAuthoritativeRevision` (removing silent fallback `1` at `policy-revisions-store.ts:123–136`, preserving `S-399.15`) + warm Workflow Daemon PDP missing-revision regression.
- **P2 & Wave 0 Notes:** Propagated `KB_AUTH_CONFIG_SYNC_FAILED` through inner catches (`gateway-ws.ts:266–270`, `user-auth-middleware.ts:430–435`); separated startup rejection before `server.listen()` (`bootstrap.ts:1222`) from runtime HTTP/WS `503`; included `rbac-stores-and-catalog.test.ts:65–68`; explicitly required **both** `authProviderInstances` and `userIdentities` in all 15 test PDP constructors (7 lacked `userIdentities`), HTTP invite payload tests (`wave-r5-2-auth-remediation.test.ts:1221–1243`), and retaining the denial-audit assertion on wrong-provider Journey (`adapter-and-identity.journey.yaml:699–727`).

### Retained from v4 (Owner Decision — No Legacy Compatibility)
- **Deleted** legacy bulk `PUT /api/v1/admin/auth/providers` (`rbac-admin-routes.ts:2173`). All provider mutations use `POST /api/v1/admin/auth/providers` (create), `PUT / DELETE /api/v1/admin/auth/providers/:id` (update/delete), and `PUT /api/v1/admin/auth/provisioning` via `AuthConfigurationService`.
- **Deleted** `?inviteToken=` URL query fallback on `GET /auth/oauth/:id/start`.
- **Deleted** legacy `authMode === undefined` normalization (`authMode: 'password' | 'sso-only' | 'any'` is mandatory everywhere).

---

## 1. Product Discovery, JTBD & Deployment Mode Matrix

### Goal & Target Audience
Enable self-hosted teams running KB Labs in `secured` mode to inspect, configure, test, persist, and operate **OIDC** authentication directly from **Studio UI** — including internal corporate IdPs with custom Root CA, split-horizon backchannel URLs, and group claims — without hand-editing config files or restarting Gateway. Give end users predictable Web/CLI sign-in, passwordless SSO invite activation, and self-service linked-identity management. Preserve the privileged `IAuthAdapter` extension seam (`ADR-0063`).

### Release 1 Target Topologies vs Deferred Work
- **Release 1 Targets:**
  1. **Local solo** (`authEnabled: false`) — unchanged zero-auth workflow, honest UI separation (`S-362`), zero auth requests.
  2. **Secured self-hosted single-installation** (`authEnabled: true`, single active `bootstrapTenantId`) — full Studio Auth Admin + hardened Generic OIDC + Account Identities + SSO invites + smart CLI discovery.
- **Schema readiness:** New collections remain keyed by `tenantId` for future multi-tenant cloud; SaaS self-serve multi-tenancy is deferred.
- **Explicitly Deferred (Post-Release):**
  - Built-in **SAML 2.0**, **LDAP / Active Directory**, and **Trusted Reverse Proxy** adapters (`IAuthAdapter` contracts stay intact).
  - **In-place `issuer` namespace migration UI** (create a separate provider with a new `providerId` in Release 1; existing Owner migration method in `auth-provider-instances-store.ts` stays intact).
  - Extended vendor presets (Release 1 ships **Generic OIDC**, **Keycloak**, and **Google** only).
  - **RP-Initiated Logout** (`end_session_endpoint`) and arbitrary `extraAuthParams`.
  - Interactive **Dry-run Login Popup** returning raw upstream claims.
  - UI-driven Marketplace installation of npm `authProvider` packages (config + `INV-15` lockfile remains authoritative).
  - **SCIM 2.0** background directory sync.

### Jobs-To-Be-Done (JTBD)

| ID | Persona | Situation | Motivation | Expected Outcome |
| --- | --- | --- | --- | --- |
| **JTBD-A1** | `system:owner` | Deploying KB Labs behind an internal corporate OIDC IdP (internal Root CA, split-horizon backchannel, group claims) | Configure OIDC in Studio, copy Gateway Callback URL, set Custom CA / Internal backchannel URL / `claims.groups`, and verify connectivity before saving | Provider passes `Test Connection`, persists transactionally in `IDocumentDatabase`, survives Gateway restart, and appears immediately on `/login` |
| **JTBD-A2** | `system:owner` | Organization mandates SSO-only sign-in | Disable `email-password` without risking self-lockout or losing access during an IdP outage | Disabling password login is blocked until an external provider is live-`operational` **and** the current `Owner` has a namespace-matched linked identity; break-glass `/recover` works if the IdP later goes offline |
| **JTBD-A3** | `system:owner` / `org-admin` | Onboarding engineers with roles managed in IdP groups | Configure tenant `provisioning` (`invite-only` vs `JIT`), per-provider verified-email linking, and map IdP groups to Org/Project roles in UI | New users receive roles on login; disabling/deleting a provider or mapping revokes access immediately across **both** Gateway and Workflow Daemon PDPs |
| **JTBD-A4** | `system:owner` | Some providers are declared via Helm/Compose (`kb.config.jsonc`) or custom `IAuthAdapter` packages | Inspect every provider's source, conflicts, and live health in one screen | Config-managed providers show `Managed by config (read-only)`; namespace collisions are quarantined; UI-managed providers are editable |
| **JTBD-U1** | End User | Corporate SSO login fails — or succeeds with an `email_collision` warning | Understand what happened and what to do next | Safe localized message on `/login` for failures (`CD-8` intact for password login); non-blocking authenticated banner via `GET /auth/me` for `email_collision` (`S-399.9`) |
| **JTBD-U2** | Invited User | Receives an `/activate/:token` invite link (`password`, `sso-only`, or `any`) | Accept the invite cleanly according to its explicit `authMode` | Shows password form, `Continue with [Corp SSO]`, or both; invite token never leaks via OAuth URL or `Referer` header |
| **JTBD-U3** | End User / `Owner` | Wants to link corporate SSO or remove a secondary sign-in method | Manage personal sign-in methods in Account settings | `/account/identities` lists linked identities, links via `isLink` proof flow, and blocks unlinking the last usable sign-in method |
| **JTBD-U4** | Developer (CLI) | Works in a terminal against a `secured` deployment | Run bare `kb auth login` without memorizing `--sso` / `--device` flags | Resolves Gateway, checks `/auth/providers`, and follows the descriptor-driven CLI decision table |

### Deployment Mode Capability Matrix

| Dimension | `local` (`authEnabled: false`) | `secured` (self-hosted single-installation) | `team / cloud` (future SaaS) |
| --- | --- | --- | --- |
| **Identity & Access** | **Omitted / Informational**: `Authentication` omitted from Administration sidebar (`S-362.13`); direct `/admin/authentication` shows secured-mode explanation with zero auth requests (`S-362.3`). `/account/identities` hidden (`S-362.1`). | **Supported**: real users, `Owner` step-up, `email-password`, Generic OIDC (+ Keycloak/Google presets), custom `IAuthAdapter`, `AccountResolver`, `idp_group_mappings`, CLI SSO. | **Planned (schema ready)**. |
| **UI & Gateway Location** | Browser, Host, and Gateway on loopback. | Local or remote browser; Gateway behind reverse proxy (`publicUrl`, `cookieSecure`). Callback URL uses `resolveAuthBaseOrigin(request, cookieOpts.cookieSecure, publicUrl)`. | Deferred. |
| **Secrets & CA Files** | Not applicable. | **Supported**: `clientSecret` as `env:<ALLOWED_PREFIX_*>` or AES-256-GCM encrypted in `IDocumentDatabase`. UI accepts only inline PEM CA (`caCertPem`); `caCertFile` / `caCertEnv` are config-only. | Deferred. |
| **Dependency Failures** | Not applicable. | In-memory `documentDatabase` warns `Non-persistent storage: changes won't survive restart`. Unavailable IdP marks provider `Degraded`, blocks disabling `email-password`, keeps `/recover` working. Revision lookup or sync failure fails closed (`503 KB_AUTH_CONFIG_SYNC_FAILED`). Missing vault key fails closed (`KB_AUTH_VAULT_KEY_MISSING`) for inline secrets while `env:` works. | Deferred. |

---

## 2. Role & Permission Model (RBAC & Principal Audit)

Grounded in `core/contracts/src/permissions.ts`, `services/gateway/auth/src/roles-store.ts`, `services/gateway/auth/src/rbac-migration.ts`, and `services/gateway/auth/src/iam-guards.ts`.

### Permissions & Built-In Role Sync
- **Reused:** `AUTH_PROVIDERS_MANAGE` (`system:owner` only), `IAM_IDP_MAPPINGS_MANAGE` (`system:owner`, `org-admin`), `USERS_READ` / `USERS_WRITE`, `ACCOUNT_READ` / `ACCOUNT_WRITE`.
- **Added:** `PERMISSIONS.AUTH_PROVIDERS_READ` (`auth:providers:read`) — automatically included in `ORG_ADMIN_DEFAULT_PERMISSIONS` (`roles-store.ts:39–40`) and implied by `*` for `system:owner`.
- **Idempotent sync (`services/gateway/auth/src/rbac-migration.ts`):** `ensureBuiltInRoles` skips already-persisted built-in role docs, so startup migration idempotently appends `auth:providers:read` to existing built-in `org-admin` role docs (never touching custom roles) and bumps `policyRevision` once if changed.

### Role & Principal Matrix

| Action / Endpoint | `system:owner` | `org-admin` | Other roles | Required Principal / Assurance |
| --- | --- | --- | --- | --- |
| `GET /api/v1/admin/auth/providers` (masked config + health + `configRevision`) | **Allow** | **Allow** (read-only) | Deny (`403`) | `human`; PAT/App: Deny (`403`) |
| `POST /api/v1/admin/auth/providers` (create) & `PUT / DELETE /api/v1/admin/auth/providers/:id` (update/delete) | **Allow** | Deny (`409 KB_AUTH_OWNER_PROTECTED`) | Deny (`403`/`409`) | `human` + **CSRF** + **`owner-reauthenticated`** + `expectedRevision` |
| `POST /api/v1/admin/auth/providers/test` | **Allow** | Deny (`409 KB_AUTH_OWNER_PROTECTED`) | Deny (`403`/`409`) | `human` + **CSRF** + **`owner-reauthenticated`** + rate limit (`10/min`) |
| `GET /api/v1/admin/auth/provisioning` (+ `configRevision`) | **Allow** | **Allow** (read-only) | Deny (`403`) | `human` (`auth:providers:read`) |
| `PUT /api/v1/admin/auth/provisioning` | **Allow** | Deny (`409 KB_AUTH_OWNER_PROTECTED`) | Deny (`403`/`409`) | `human` + **CSRF** + **`owner-reauthenticated`** + `expectedRevision` |
| `GET / POST / PUT / DELETE /auth/idp-mappings*` | **Allow** | **Allow** | Deny (`403`) | `human` + **CSRF** + `browser-operator` (`iam:idp-mappings:manage`); never targets `system:owner` |
| `GET /auth/users/:id/identities` | Self + Any | Self + Any | Self only (`403` others) | `human` (or `users:read` for others) |
| `POST /auth/users/:id/identities` (`linkProofToken`) | **Self only** + **`owner-reauthenticated`** | **Self only** | **Self only** | `human` + **CSRF** + `browser-operator` (+ `owner-reauthenticated` for `Owner`) |
| `DELETE /auth/users/:id/identities/:identityId` | Self (+ step-up) + Any | Self + non-Owner | **Self only** | `human` + **CSRF** + `browser-operator` (+ `owner-reauthenticated` for `Owner`) + **Transactional Last-Method Lockout Guard** |
| `POST /auth/invites/inspect` | Public (rate-limited) | Public | Public | `public` (`PUBLIC_ROUTES` in `middleware.ts`; token in body; `422 KB_AUTH_INVALID_INVITE`) |
| `POST /auth/invites/start-sso` | Public (rate-limited) | Public | Public | `public` (`PUBLIC_ROUTES` in `middleware.ts`; one-time KV `kb_invite_tx` cookie; JSON `{ redirectUrl }`) |
| `GET /auth/me` (extended) | Self | Self | Self | Authenticated; adds `isOwner`, `ownerStepUpUntil`, `hasPassword`, `accountWarnings?`, `capabilities.{viewAuthProviders, manageAuthProviders, manageIdpMappings}` |

> **Note:** Legacy bulk `PUT /api/v1/admin/auth/providers` is **removed** (no legacy compatibility shim). `PUT /api/v1/admin/auth/provisioning` requires `system:owner` + `owner-reauthenticated`; `allowVerifiedEmailLinking` stays **per-provider** (`ProviderAssurancePolicy`).

---

## 3. Product Cases (`docs/qa/scenarios/`)

Next free scenario ID after `S-498` is **`S-506`** (`release: true`, P0 user-facing).

### New Scenario: `docs/qa/scenarios/S-506-admin-auth-ui-hardened-oidc-and-user-sso-ux.md` (15 atomic steps)
- `S-506.1`: **Read-only inventory, conflicts & health** — `Owner` and `org-admin` open `/admin/authentication`, see `email-password`, config-managed providers (`Managed by config`, read-only), quarantined namespace conflicts, and live operational status; `org-admin` gets `409`/`403` on writes.
- `S-506.2`: **Create & persist Generic OIDC** — `Owner` with step-up creates an OIDC provider (`Generic OIDC` / `Keycloak` / `Google`), copies Gateway Callback URL, passes `Test Connection`, saves transactionally; provider survives Gateway restart and appears immediately on `/login`.
- `S-506.3`: **Internal corporate OIDC** — custom CA PEM, split-horizon `internalBackchannelUrl`, `client_secret_basic` / public PKCE `none`, `claims.groups` via `userinfo_endpoint` (and nested `realm_access.roles`), `auth_time`, stable `sub` authenticates a user and syncs groups to project roles.
- `S-506.4`: **Secrets & config validation** — encrypted secret in DB (never echoed or logged) vs allowlisted `env:KB_AUTH_SECRET_*`; disallowed `env:GATEWAY_JWT_SECRET` or UI `caCertFile` rejected with `400 KB_RUNTIME_INPUT_INVALID`.
- `S-506.5`: **Test Connection diagnostics & two-layer SSRF guard** — blocks literal IPv4/IPv6/IPv4-mapped metadata (`169.254.169.254`, `::ffff:169.254.169.254`, `fe80::/10`, `fd00:ec2::254`, `metadata.google.internal`), DNS-rebinding hostnames, invalid CA PEM, and plain HTTP public issuers across every outbound request (`discovery`, `token`, `jwks`, `userinfo`).
- `S-506.6`: **Config ownership, namespace quarantine & failed-activation audit** — declarative provider returns `409 KB_AUTH_CONFIG_MANAGED` on CRUD mutation; colliding `providerId` with mismatched `issuerOrDirectoryId` or `adapterPackageId` is quarantined (`conflict: 'issuer_or_adapter_mismatch'`, excluded from active registry, audited, never inherits namespace); deleted UI provider recreation with matching `(adapterPackageId, issuer)` reuses namespace while mismatch fails `403 KB_AUTH_IDENTITY_CONFLICT`; same issuer with different `adapterPackageId` fails `403 KB_AUTH_IDENTITY_CONFLICT`; any candidate activation failure appends `auth.provider.activation_failed` (`S-398.10`).
- `S-506.7`: **Immutable `issuer` invariant** — editing an existing DB-owned provider's `issuer` fails with **`403 KB_AUTH_IDENTITY_CONFLICT`** and `Issuer URL` is read-only in UI edit mode (`ADR-0063 §1.2`, `S-399.8`).
- `S-506.8`: **Serialized anti-lockout & explicit `email-password` state** — SSO-only config omitting `email-password` keeps password login disabled; disabling `email-password` or deleting/disabling external providers probes live `forceRefresh: true` **before** the SQLite `BEGIN IMMEDIATE` write lock, re-verifies revision inside the tx, and returns `409 KB_AUTH_OWNER_LOCKOUT_PREVENTED` when the `Owner` lacks ≥1 live-operational namespace-matched method; adapters failing to return fresh `checkedAt` are treated as `indeterminate`; concurrent disable vs unlink loses CAS with `409 KB_AUTH_CONFIG_CONFLICT`.
- `S-506.9`: **Concurrency, atomic rollback, replica freshness & public fail-closed** — stale `expectedRevision` returns `409 KB_AUTH_CONFIG_CONFLICT`; interrupted tx rolls back config, `auth_provider_instances`, audit, and `policyRevision`; disconnected replica detects authoritative revision drift on **every protected and public auth route**, reads one consistent snapshot tx, swaps monotonically, and fails closed (`503 KB_AUTH_CONFIG_SYNC_FAILED`) on initial lookup OR rebuild failure.
- `S-506.10`: **Provisioning & per-provider assurance replacement** — tenant `provisioning` (`invite-only` ↔ `jit`, `allowedDomains`, `requiredGroups`, `defaultOrgRoleId`, `autoRedirectSso`) and per-provider `allowVerifiedEmailLinking` (including clearing back to `false` via `replaceAssurancePolicy: true`) persist across restart and apply dynamically across all consumers (`oauth-routes.ts`, `user-routes.ts`, `gateway-ws.ts`, `user-auth-middleware.ts`, `account-resolver.ts`).
- `S-506.11`: **IdP Group Mappings UI & cross-service PDP revocation** — `/admin/authentication?tab=mappings` supports CRUD (immutable coordinates read-only on `PUT`), displays `requireFreshClaims` / `maxGroupClaimAgeMs`, and **disabling or deleting a provider immediately revokes `idp-sync` grants in BOTH Gateway PDP and Workflow Daemon PDP (`workflow/daemon/src/rbac-deps.ts` + `worker.ts:789`)**.
- `S-506.12`: **SSO failure UX & `S-399.9` collision warning delivery** — failed post-IdP logins display safe localized messages on `/login?error=oauth&reason=...`; returning `ext-100` `email_collision` **succeeds** and surfaces a non-blocking warning from `GET /auth/me` (`accountWarnings`) in the authenticated Studio shell and `/account/identities`; unknown-subject collision remains rejected; password login preserves `CD-8`.
- `S-506.13`: **Passwordless invite activation & referrer protection** — `/activate/:token` handles explicit `authMode` (`password`, `sso-only`, `any`), re-checks shared eligibility at both inspection and consumption (even if config changes in between), rejects invalid/expired invites (`422 KB_AUTH_INVALID_INVITE`), handles unavailable SSO provider and cancellation/retry cleanly, uses one-time provider-bound `kb_invite_tx` (zero `?inviteToken=` URL param), and serves HTTP header **`Referrer-Policy: no-referrer`** verified by Playwright asserting zero `Referer` on same-origin requests.
- `S-506.14`: **Self-service `/account/identities` & Owner step-up modal** — link SSO (`link=1` → `#linkProof` → `POST /auth/users/:id/identities`), unlink secondary method, transactional block on unlinking last usable sign-in method (`409 KB_AUTH_LAST_METHOD_LOCKOUT`); SSO-only Owner step-up preserves non-secret draft in `sessionStorage` (TTL 10m), refreshes `configRevision`, and requires explicit Save click (never auto-replays stale submit).
- `S-506.15`: **Descriptor-driven CLI `kb auth login`** — follows the complete descriptor-driven CLI decision table against live Gateway `/auth/providers`.

### Existing Scenarios & Journeys Updated in Wave 0
1. **`S-400` (`S-400.5`):** `Owner` links `corp-sso` and disables `email-password` **while `corp-sso` is live-operational**, then takes `corp-sso` offline and executes offline recovery (`S-400.6`, `S-400.17` preserved).
2. **`S-362` (`S-362.1`, `S-362.3`, `S-362.13`, `S-362.14`):** `Authentication` in secured `Team & Access` (omitted in `local`; direct visit explains secured mode with zero auth requests), `Sign-in methods` in secured `Account` (omitted in `local`), project switcher hidden on both global pages.
3. **`S-222` (`S-222.9`):** Explicitly preserved as bootstrap-only pre-first-login readiness (`isBootstrapAdminUsable`), distinct from post-link anti-lockout (`evaluateUserSignInMethods`).
4. **`S-398.10`, `S-399.8`, `S-399.9` & `tools/kb-journey/suites/auth/adapter-and-identity.journey.yaml`:**
   - Remove calls to deleted bulk `PUT /api/v1/admin/auth/providers` and deleted `?inviteToken=` query param (`:475`); use per-provider CRUD and `POST /auth/invites/start-sso` + `kb_invite_tx`.
   - Split `S-399.8` (`:775–803`): assert `403 KB_AUTH_IDENTITY_CONFLICT` when changing `issuer` on a **DB-owned** provider, and separately assert `409 KB_AUTH_CONFIG_MANAGED` on a **config-owned** provider (`yaml_live_harness.mjs:1284`).
   - Fix `S-399.9` (`yaml_live_harness.mjs:337`, `adapter-and-identity.journey.yaml:757`): test returning `ext-100` collision (login **succeeds** + `GET /auth/me` exposes `accountWarnings`), keeping a separate negative test for unknown-subject rejection.
5. **`S-109`:** Cross-reference `S-506`.

---

## 4. UI/UX & Information Architecture (Studio)

Follows `kb-labs-studio-visual` (3-second scan test, 4-tier hierarchy pyramid, accent budget) and `kb-labs-product-ux-review` (7 lenses).

### 4.1. Navigation & Routes
1. **Admin Sidebar** (`studio/app/src/modules/admin/admin-navigation.tsx`, group **Team & Access**): `Audit` (`/admin/audit`), `People` (`/admin/users`), `Roles & permissions` (`/admin/roles`), **`Authentication`** (`/admin/authentication`, icon `shield`, visible when `!access.isLocalOperator && (access.canViewAuthProviders || access.canManageIdpMappings)`; omitted in `local`; direct visit explains secured mode with zero auth requests), `Platform apps` (`/admin/apps`). Update `getStudioAccess` (`canAdminister`) and Command Palette (`nav-authentication`, `account-identities`). Project switcher hidden on both global pages (`S-362.14`).
2. **Account Settings Sidebar** (`studio/app/src/modules/settings/settings-navigation.tsx`, group **Account**, `secured` human only): `API tokens` (`/account/tokens`), `Personal MCP servers` (`/account/connections`), **`Sign-in methods`** (`/account/identities`, icon `key-round`), `Sessions` (`/account/sessions`), `Password` (`/account/password`, honest notice when `email-password` is disabled and user has no password).
3. **Authenticated Shell Warning (`S-399.9`):** Non-blocking dismissible banner when `GET /auth/me` returns `accountWarnings` with `code: 'email_collision'`, linking to `/account/identities`.
4. **Public / Auth Pages:** `/login` (SSO-first, optional auto-redirect with `?noAutoSso=1`, safe localized `?error=oauth&reason=...` banners) and `/activate/:token` (`password` / `sso-only` / `any` via `POST /api/auth/invites/inspect`, zero query token).

### 4.2. `/admin/authentication` Composition & 4-Tier Hierarchy
Archetype: **Configuration Workspace + Inspector Drawer** (cool graphite shell, L1 inset hairline containers, zero card-in-card nesting).
- **Tier 1:** `UIPageHeader` — `Authentication`, scope badge `Organization`, compact Owner step-up status (`DEFAULT_OWNER_STEP_UP_TTL_MS = 600_000`, e.g. `Verified · 9m left` or subtle `Verify identity`; muted `View only · Owner required` for `org-admin`).
- **Tier 2:** URL-synced `UITabs` (`?tab=providers|provisioning|mappings`) + one-line `tabular-nums` summary strip highlighting anomalies only (`IdP degraded`, `Namespace conflict`, `In-memory DB: changes won't persist`, `Sync failed`).
- **Tier 3 (max 1 solid inverse primary CTA per decision region):**
  - **`Providers` tab:** Primary CTA `Add OIDC provider` (Owner only). Single L1 inset list with `1px` hairline dividers: **Email & Password** (`UISwitch` guarded by `evaluateUserSignInMethods`) + external providers (icon, Display Name, truncated issuer host, badge `UI` / `Config` / `Conflict`, status dot + text `Operational` / `Degraded` / `Indeterminate` / `Disabled`). Clicking opens `UIDrawer`.
  - **OIDC Provider `UIDrawer` (600px desktop, `100vw` mobile):**
    1. Preset chips on create: **`Generic OIDC`**, **`Keycloak`**, **`Google`** (canonical `claims.groups`).
    2. Readonly **Gateway Callback URL** box with `Copy` button (`resolveAuthBaseOrigin`; CLI loopback info kept in CLI help/docs).
    3. Core fields: Display Name (`label`), Provider ID (immutable after create), Issuer URL (`https://...`, **immutable after create**), Client ID, Client Secret (`Encrypted in platform` | `Env variable`; edit shows `Configured` + `Replace secret`, never echoed).
    4. Per-provider Assurance toggle: `Allow verified-email auto-linking (non-Owner accounts only)` (`replaceAssurancePolicy: true`).
    5. **Tier 4 `UIAccordion` ("Internal network & claims"):** `Internal backchannel URL`, `Allow plain HTTP on internal backchannel`, `Custom CA certificate (PEM)`, `Token auth method` (`client_secret_basic` | `client_secret_post` | `none` + `pkce: true`), `PKCE S256`, `Clock tolerance (sec)`, `scopes`, `claims.{email, emailVerified, groups, username, displayName}`, `fetchUserInfo` (`auto` | `always` | `never`), `allowUnverifiedEmail`.
    6. Inline **Test connection** checklist (`TLS & CA`, `Discovery`, `Issuer match`, `JWKS keys`, `UserInfo`) with safe detail, timestamp, and `correlationId`.
    7. Footer: secondary `Test connection`, destructive `Delete` (`UIConfirmModal` noting dependent mappings will be disabled and namespace retained), and 1 primary CTA `Save & activate`.
  - **`Provisioning` tab:** Tenant-wide `mode` (`Invite-only` / `JIT`), `allowedDomains`, `requiredGroups`, `defaultOrgRoleId` (`org-member` / `guest`), `autoRedirectSso` (requires password login off and exactly 1 `operational` redirect provider; shows `?noAutoSso=1`). 1 primary CTA `Save policy` (Owner only).
  - **`Group mappings` tab:** Writable by `system:owner` and `org-admin`. `UITable` (desktop/tablet) / inset list (`390px` mobile): Provider, External group, Scope, Role, Freshness (`requireFreshClaims` + formatted `maxGroupClaimAgeMs`), Enabled (`UISwitch`), Actions (`Edit`, `Delete`). Immutable coordinates read-only on `Edit`. 1 primary CTA `Add mapping`.

### 4.3. Reusable `OwnerStepUpModal`
Triggered when `ownerStepUpUntil <= Date.now()` or server returns `409 KB_AUTH_OWNER_PROTECTED` with `details.reason === 'step_up_required'`:
- **Password available:** prompt password → `POST /api/auth/reauthenticate` → `{ elevatedUntil }` (10m TTL) → user clicks Save / confirms retry if `configRevision` unchanged.
- **SSO-only / SSO chosen:** save **non-secret** draft in `sessionStorage` (`kb.auth.pendingDraft`, TTL 10m; **never** stores `clientSecret`) → navigate to `/api/auth/oauth/:id/start?stepUp=1&returnTo=/admin/authentication?...` → restore draft, re-fetch authoritative `configRevision`, show conflict notice if changed, require explicit Save click (never auto-replay stale submit). On cancel/failure: keep non-secret draft and show retry.

### 4.4. Mandatory 6 UI States & Viewport Parity
Desktop (`1440×900`), Tablet (`834–1024px`), Mobile (`390×844`), Light/Dark, EN/RU: `populated`, `loading` (`UISkeletonList`/`UISkeletonTable`), `empty`, `partial failure`, `unconfigured/blocked`, `error` (localized `UIAlert` + `Retry` + `correlationId`; `409 KB_AUTH_CONFIG_CONFLICT` reload-latest banner).

---

## 5. Architecture & Technical Design

Dependency direction: `core/contracts` → `services/gateway/contracts` → `services/gateway/auth` → `services/gateway/app` → `cli/commands` & `studio/app`.

### 5.1. Unified Transactional Configuration Authority (`AuthConfigurationService`)

Single writer and authoritative reader (`services/gateway/auth/src/auth-configuration-service.ts`). No legacy bulk writer exists.

**5-Phase Mutation Lifecycle (SQLite `BEGIN IMMEDIATE`-safe):**
1. **Consistent Read Snapshot:** Open a short read `runInDocumentTransaction` returning `{ configs, instances, settings, snapshotRevision }` together so candidate configuration and CAS `snapshotRevision` can **never** straddle a concurrent commit. Reject stale caller `expectedRevision !== snapshotRevision` immediately with **`409 KB_AUTH_CONFIG_CONFLICT`** (`{ expectedRevision, currentRevision: snapshotRevision }`).
2. **Pure Candidate Build & Pre-Tx Live Probing (Zero DB Write Lock):**
   - `buildCandidateProviderRegistry(effectiveConfig, deps)` validates schemas, `INV-15` package policy, secret encryption/`env:` allowlist, and immutable `(adapterPackageId, canonicalIssuerOrDirectoryId)` with zero writes to `auth_provider_instances` or `policyRevisions`. On failure, emit standalone `SecurityAuditStore.append({ action: 'auth.provider.activation_failed', outcome: 'deny', code, details: { reason, preservedFallback: true } })` (`S-398.10`) and abort.
   - For any sign-in-method-reducing mutation (`disable email-password`, `disable/delete external provider`, `DELETE /auth/users/:id/identities/:identityId`), execute live `getOperationalState({ forceRefresh: true })` probes **before** opening the write transaction (zero network I/O under SQLite `BEGIN IMMEDIATE`!), binding results to `(snapshotRevision, providerConfigDigest)`.
3. **Single Atomic Write Transaction (`runInDocumentTransaction`):**
   - Re-verify `policyRevisions.getAuthoritativeRevision(tenantId, tx) === snapshotRevision` (else abort `409 KB_AUTH_CONFIG_CONFLICT` if drifted, or `503 KB_AUTH_CONFIG_SYNC_FAILED` if `null`/regressed).
   - Write/delete `auth_provider_configs` and/or write `auth_tenant_settings`.
   - Sync `auth_provider_instances` and `idp_group_mappings` passing **`{ tx, bumpRevision: false }`** on **every** nested writer (`auth-provider-instances-store.ts:246–250,307–311`, `idp-group-mappings-store.ts:290–295`) so the outer CAS `expectedRevision` is never prematurely invalidated. On mismatch inside `auth-provider-instances-store.ts:261` when `tx` is active, **never** perform an independent non-tx DB audit write inside the active SQLite transaction — throw `GatewayAuthError` to roll back cleanly and emit the standalone denial audit **after** rollback in `AuthConfigurationService`.
   - `auth_provider_instances` enforces immutable `(adapterPackageId, canonicalIssuerOrDirectoryId)` with `replaceAssurancePolicy: true`. On UI provider delete: delete config row, set `auth_provider_instances.status = 'disabled'` (`{ tx, bumpRevision: false }`), disable dependent `idp_group_mappings` (`{ tx, bumpRevision: false }`), leave historical `user_identities` inert/auditable.
   - Evaluate post-mutation anti-lockout invariant (`evaluateUserSignInMethods`) against **tx-scoped** `credentials`, `user_identities`, candidate `effectiveProviders`, and the bound pre-tx live probes (any unprobed or stale provider counts as `indeterminate`). Throw `409 KB_AUTH_OWNER_LOCKOUT_PREVENTED` (or `409 KB_AUTH_LAST_METHOD_LOCKOUT` on non-Owner self-unlink) and roll back atomically.
   - Append `SecurityAuditStore.append(..., { tx })`.
   - Execute **exactly one** CAS `policyRevisions.bumpRevision(tenantId, { tx, expectedRevision: snapshotRevision, deferPublish: true })` (CAS failure maps to `409 KB_AUTH_CONFIG_CONFLICT` and rolls back).
4. **Post-Commit Publish & Monotonic Swap:** Execute **exactly one** `policyRevisions.publishRevisionUpdate(tenantId, nextRevision)`, swap snapshot in `RuntimeAuthConfigManager` only if `nextRevision > localRevision`, and call `pdp.clearCaches()`.
5. **Authoritative Freshness Before First Registry Access (HTTP + WebSocket, Fail-Closed):**
   - `RuntimeAuthConfigManager.ensureFresh(tenantId)` runs **before** the first provider registry read in **both** HTTP (`middleware.ts:473`, preceding claimed-header stripping AND `:486–493` public early-return — covering all protected and public auth routes) **and** WebSocket upgrade authentication (`gateway-ws.ts:129–151`).
   - **Strict revision lifecycle (no silent reseed, 3-state classification!):**
     - `policyRevisions.getAuthoritativeRevision(tenantId, tx?): Promise<number | null>` distinguishes a missing doc (`null`) from `1` (removing the silent `return 1` fallback at `policy-revisions-store.ts:123–136`).
     - Inside Step A's transaction (`bootstrap.ts`, **before** `ensureBuiltInRoles` inserts rows at `roles-store.ts:329–355`), classify each tenant into one of **3 states**:
       1. **Fresh tenant** (zero `roles`, zero `users`, zero `memberships`, zero `auth_provider_instances`, zero `auth_provider_configs`, and `getAuthoritativeRevision === null`) → seed `policyRevision = 1` via `initializeForNewTenant(tenantId, tx)`, then run `ensureBuiltInRoles` + built-in namespace init.
       2. **Demonstrably pre-ADR-0063 tenant** (existing `users`/`memberships` with zero `roles`, zero `auth_provider_instances`, zero `auth_provider_configs`, and `getAuthoritativeRevision === null` — preserving `S-400.16`, `iam-guards-migration-and-recovery.test.ts:834`, and `tx_recovery_streams_harness.mjs:726`) → allow `runRbacStartupMigration` to initialize `policyRevision = 1`, roles, and Owner transactionally.
       3. **Initialized tenant with missing revision** (existing `roles`, `auth_provider_instances`, or `auth_provider_configs`, yet `getAuthoritativeRevision === null`) → **fail closed immediately** (reject startup **before** `server.listen()` at `bootstrap.ts:1222`, with zero reseed!).
     - At runtime on any initialized tenant, `bumpRevision` (`policy-revisions-store.ts:151`), `rbac-migration.ts:138`, `account-resolver.ts:531`, and `ensureFresh` **must not** call silent `ensureRevision` reseed (`policy-revisions-store.ts:94–102`) — a missing revision doc (`null`) or revision regression (`authoritativeRevision < localRevision`) fails closed immediately with **`503 KB_AUTH_CONFIG_SYNC_FAILED`**.
   - On `authoritativeRevision > localRevision`, `reconcileFromStore(tenantId, triggeredAuthoritativeRevision)` reads `{ configs, instances, settings, snapshotRevision }` inside one consistent `runInDocumentTransaction` snapshot and **verifies `snapshotRevision >= triggeredAuthoritativeRevision`** (failing closed `503 KB_AUTH_CONFIG_SYNC_FAILED` if `null` or regressed) before rebuilding and swapping monotonically.
   - **WebSocket & HTTP inner 503 propagation:** All three outer WebSocket upgrade catch handlers (`services/gateway/app/src/ws/gateway-ws.ts:585`, `:672`, `:872`) **AND** the inner catch handlers at **`gateway-ws.ts:266–270`** and **`services/gateway/app/src/auth/user-auth-middleware.ts:430–435`** explicitly propagate `KB_AUTH_CONFIG_SYNC_FAILED` as HTTP **`503`** (never translating sync failures into `401` or `500`).
   - **Fail-closed:** if **either** the initial `getAuthoritativeRevision` lookup **or** the snapshot read / candidate rebuild fails, `ensureFresh` throws **`503 KB_AUTH_CONFIG_SYNC_FAILED`** and logs a diagnostic/audit event (never serving stale/revoked state).

#### Configuration Ownership, Namespace Identity & Startup Order

| Case | Release 1 Behavior |
| --- | --- |
| Startup ordering (`bootstrap.ts`) | **3-step split (avoids sticky `no-active-admin` at `rbac-migration.ts:268–277`):** **(A)** Before provider loading (`:353`) and **before** `ensureBuiltInRoles` (`roles-store.ts:329–355`): run the **3-state tenant classification** transaction above (fresh → `initializeForNewTenant` + roles + built-in namespace; pre-ADR-0063 → defer init to Step C; initialized + missing revision → abort startup before `server.listen()` at `:1222` with zero reseed!). **(B)** (`:515–613`): run **both** password bootstrap (`:515–533`) AND passwordless `ownerIdentity` bootstrap (`:535–613` — setting `bootstrapFailed = true` in its catch block too!) with a unified per-tenant completion flag. **(C)** (`:616`): **gate** Owner promotion and ownership-ambiguity persistence (`rbac-migration.ts:268–299,343–367`) per tenant on both bootstrap paths completing cleanly (preserving genuine legacy ambiguity under `S-400.16`). Fail fast on namespace errors (remove non-fatal swallow at `:628–634`). Verify fresh-install + restart, password failed-bootstrap → restart (`S-222.5`, `S-222.8`), and interrupted passwordless → restart regressions! |
| Built-in `email-password` namespace | `provider-loader.ts`, `AuthConfigurationService`, and `rbac-migration.ts:143–159` all use deterministic `ns_builtin_email_password_${tenantId}` / `local:email-password:${tenantId}`. If an existing matching `(adapterPackageId: 'builtin:email-password', issuerOrDirectoryId: 'local:email-password:<tenantId>')` row already exists with a generated `ns_*` ID, `registerOrVerifyInstance` preserves that existing `providerNamespaceId` rather than creating a conflict. |
| Built-in `email-password` effective state | (1) DB override `auth_provider_configs['email-password']` if present; (2) else declarative `enabled` if declared; (3) else `true` iff declarative `config.auth?.providers` is absent/empty, `false` if non-empty declarative map omits `email-password`. |
| Declarative external provider (`kb.config.jsonc`) | `source: 'config'`, read-only (`409 KB_AUTH_CONFIG_MANAGED`). |
| Persisted UI provider (`auth_provider_configs`) | `source: 'ui'`, DB-owned, editable (except `providerId` and `issuer`). |
| Immutable `(adapterPackageId, canonicalIssuerOrDirectoryId)` | Enforced in `auth-provider-instances-store.ts:255–292` (stop overwriting `adapterPackageId` at `:292`!) across **every** writer. Same issuer + different adapter fails **`403 KB_AUTH_IDENTITY_CONFLICT`**. |
| Declarative vs existing instance mismatch | **Quarantined — never inherits namespace.** Excluded from active `ProviderRegistry`, audited (`auth.provider.namespace_conflict`), surfaced with `conflict: 'issuer_or_adapter_mismatch'`. |
| Declarative vs DB `providerId` collision (matching identity) | Declarative wins deterministically; shadowed DB row surfaced with `conflict: 'shadowed_by_config'` + audit warning. |
| Recreating a deleted UI `providerId` | Allowed only when `(adapterPackageId, canonicalIssuerOrDirectoryId)` matches the disabled `auth_provider_instances` row (reactivates same `providerNamespaceId`). Mismatch fails **`403 KB_AUTH_IDENTITY_CONFLICT`**. |
| Deleting a UI provider | Deletes config row, marks instance `status: 'disabled'`, disables dependent `idp_group_mappings`, keeps historical `user_identities` inert/auditable, bumps `policyRevision` — atomically. |

#### Complete 10-Consumer Inventory (`RuntimeAuthConfigManager` & Dynamic Provisioning)
1. `services/gateway/app/src/bootstrap.ts` (`:344–367`)
2. `services/gateway/app/src/server.ts` (`:194–196`)
3. `services/gateway/app/src/auth/middleware.ts` (`:473`, plus `ensureFresh` before `:486–493`)
4. `services/gateway/app/src/auth/user-routes.ts` (`:809–815`, `:1003–1009`)
5. `services/gateway/app/src/auth/oauth-routes.ts` (`:294`)
6. `services/gateway/app/src/auth/cli-and-recovery-routes.ts` (`:534`)
7. `services/gateway/app/src/auth/user-auth-middleware.ts` (`:272`)
8. `services/gateway/app/src/ws/gateway-ws.ts` (`:151`, `:225`)
9. `services/gateway/auth/src/user-auth-service.ts` (`:201`)
10. `services/gateway/app/src/auth/rbac-admin-routes.ts` (removes deleted bulk `PUT`; uses transactional `DELETE /identities` via `AuthConfigurationService`)

Plus `services/gateway/auth/src/account-resolver.ts` receives dynamic `getProvisioning(tenantId)` and `authProviderInstances`.

#### Cross-Service PDP Enforcement (Gateway + Workflow Daemon!)
- **`services/gateway/auth/src/policy-pdp.ts:488–549`, `:1038`, `:1098`, `:1106`, `:1256`:** Require `authProviderInstances` (and `userIdentities`) whenever `idpGroupMappings` is provided to `createPolicyPDP` / `UnifiedPolicyDecisionPoint`. Inside `isIdpBindingValid`, require tenant-matched `providerInstance?.status === 'active'` (passing `tx` when present). Migrate **all secured PDP revision reads (`:1038`, `:1098`, `:1106`, `:1256`)** to strict `getAuthoritativeRevision` so a missing revision doc on an initialized tenant fails closed immediately (never falling back to `1`, preserving `S-399.15`) even inside an independent Workflow Daemon with a warm cache.
- **Both production constructors wired:**
  1. `services/gateway/app/src/bootstrap.ts`
  2. **`services/workflow/daemon/src/rbac-deps.ts:76–88`** (exercised during workflow step authorization at `services/workflow/daemon/src/worker.ts:789`!)
- Disabling a provider immediately suppresses `idp-sync` grants in both services while keeping mapping rows intact; deleting a provider permanently disables dependent mappings so re-creation never silently reactivates stale grants.

### 5.2. Persistence Schemas & Secret Encryption (`services/gateway/auth`)

1. **`auth-secret-cipher.ts`** (AES-256-GCM; dedicated pre-merge crypto/security review required):
   - Random 96-bit IV per write, versioned `keyId`, canonical AAD `{ v: 1, tenantId, providerId, providerNamespaceId, field }`.
   - Keyring: `GATEWAY_AUTH_SECRET_KEY`, `GATEWAY_AUTH_SECRET_KEY_PREVIOUS`, optional HKDF-SHA256 fallback from `GATEWAY_INTERNAL_SECRET` (≥ 32 chars, domain `'kb-labs:auth-provider-secrets:v1'`, `keyId: 'hkdf-internal-v1'`). Fails closed (`KB_AUTH_VAULT_KEY_MISSING`) for inline encrypted secrets; `env:` mode continues working.
   - UI `clientSecretEnv` allowlist: `^[A-Z][A-Z0-9_]{1,127}$`, prefix in `gateway.auth.allowedSecretEnvPrefixes` (default `['KB_AUTH_SECRET_', 'KB_OIDC_SECRET_', 'OIDC_']`), denylist (`GATEWAY_*`, `KB_MCP_*`, `AWS_*`, `DATABASE_*`, `REDIS_*`, `MONGO_*`).
2. **`auth-provider-configs-store.ts`** (`auth_provider_configs`, unique `['tenantId', 'providerId']`): `{ tenantId, providerId, type, displayName, preset?, enabled, order, config, assurance?, secretSource?, secretEnvVar?, encryptedSecret?, updatedBy, createdAt, updatedAt }`. `encryptedSecret` never leaves storage in API responses.
3. **`auth-settings-store.ts`** (`auth_tenant_settings`, unique `['tenantId']`): `{ tenantId, provisioning: { mode, allowedDomains, requiredGroups, defaultOrgRoleId }, autoRedirectSso, updatedBy, updatedAt }`.

### 5.3. Operational Health, Public Descriptor & Dual Predicates

- **Adapter interface:** `getOperationalState(options?: { readonly forceRefresh?: boolean }): Promise<IdentityProviderOperationalState>`. Forward `options` through **all** `NormalizedAuthAdapter` wrappers in `provider-registry.ts` and `provider-loader.ts`. Built-in `oidc.ts` bypasses its 60s cache when `forceRefresh: true`. Adapters returning stale `checkedAt < probeStartedAt` or omitting `checkedAt` are classified **`indeterminate`** (never counted as proven-operational for anti-lockout).
- **`ProviderPublicDescriptor` (`core/contracts/src/identity-provider.ts` & `provider-registry.ts:564–585`):** add optional `operationalState?: 'operational' | 'unavailable' | 'indeterminate'` (populated by `GET /auth/providers` via `operationalList()`), `label?: string` (from `displayName`), and `preset?: string`.
- **Two cleanly separated predicates in `usable-admin.ts`:**
  1. `isBootstrapAdminUsable` (used by **`bootstrap-admin.ts:97`** and `auth-readiness.ts:71–90`): preserves `S-222.9` and `auth-readiness.test.ts:79` (an operational redirect provider suffices for pre-first-login bootstrap readiness before the admin's first SSO sign-in).
  2. `evaluateUserSignInMethods` (used by anti-lockout disabling/deleting providers and transactional `DELETE /identities`): **strictly requires** a `providerNamespaceId`-matched `user_identities` row bound to a live-`operational` external provider, or a password credential bound to enabled `email-password`.

### 5.4. Hardened Built-in OIDC (`providers/oidc.ts` + `providers/oidc-http.ts`)

| Option | Allowed Values / Bounds | UI Editable? | Notes |
| --- | --- | --- | --- |
| `preset` | `'generic' \| 'keycloak' \| 'google'` | Create only | Pre-fills `scopes`, `claims.groups`, `pkce`, `tokenAuthMethod` |
| `label` | Non-empty string | Yes | Mapped from `displayName` → `ProviderPublicDescriptor.label` |
| `issuer` | `https://...` URL | Create only (immutable) | `ADR-0063 §1.2`; exact match against discovery `issuer` |
| `clientId` | Non-empty string | Yes | Required |
| `scopes` | `string[]` | Yes | **Intentional change from `['openid', 'email']` (`oidc.ts:155`)** to `['openid', 'email', 'profile']` for `displayName`/`username` (always unions `'openid'`; update `oidc.test.ts`) |
| `tokenAuthMethod` | `'client_secret_basic' \| 'client_secret_post' \| 'none'` | Yes | Default `'client_secret_post'`; `'none'` requires `pkce: true` |
| `pkce` | `boolean` | Yes | Default `true` (`S256`) |
| `algorithms` | Subset of `['RS256','RS384','RS512','ES256','ES384','PS256']` | Config-only (default all 6) | `none` and `HS*` hard-blocked |
| `clockToleranceSec` | `0..120` | Yes | Default `5` |
| `caCertPem` | X.509 PEM, max 64 KiB | Yes | Inline PEM for internal Root CA |
| `caCertFile` / `caCertEnv` | Path / env var | Config-only | Rejected from UI (`400 KB_RUNTIME_INPUT_INVALID`) |
| `internalBackchannelUrl` | `https://` (or `http://` iff `allowInsecureInternalHttp: true`) | Yes | Used for discovery/token/jwks/userinfo; browser `authorization_endpoint` stays `https://` |
| `allowInsecureInternalHttp` | `boolean` | Yes | Default `false`; backchannel only |
| `claims` | `{ email?, emailVerified?, groups?, username?, displayName? }` | Yes | Canonical dot-path keys (no `groupsClaim` alias); rejects `__proto__`/`constructor`/`prototype` |
| `fetchUserInfo` | `'auto' \| 'always' \| 'never'` | Yes | Default `'auto'`; enforces **`userinfo.sub === idToken.sub`** |
| `allowUnverifiedEmail` | `boolean` | Yes | Default `false`; UI shows takeover-risk warning |

- **Two-Layer Outbound SSRF Guard (`providers/oidc-http.ts`, explicit `"undici"` in `services/gateway/auth/package.json`):**
  1. Pre-fetch literal-IP validation (`assertSafeOutboundUrl` via `net.isIP`, closing Node 24 DNS-lookup bypass for IP literals including `::ffff:169.254.169.254`, `169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `0.0.0.0/8`, `::/128`, `metadata.google.internal`) on `discovery`, `token`, `jwks`, `userinfo`.
  2. DNS-pinned `undici.Agent({ connect: { lookup: safeDnsLookup, ca } })` for hostnames (RFC 1918 & Docker DNS allowed), `redirect: 'error'`, timeout `5_000 ms`, response cap `256 KiB`.
- **Group completeness:** `groupsComplete: false` on `_claim_names?.groups` or `hasgroups === true` without array `groups`.
- **`testOidcProviderConnection(config, deps)`:** returns `{ ok, checkedAt, checks[], discovered? }` without secrets or raw bodies.

### 5.5. HTTP API, Invites, Referrer Protection, Step-Up & Error Catalog

| Method & Route | Auth / Assurance | Contract |
| --- | --- | --- |
| `GET /api/v1/admin/auth/providers` | `auth:providers:read` | `{ configRevision, persistenceWarning?, canDisablePassword, disablePasswordBlockReason?, providers: AdminAuthProviderView[] }`. |
| `POST /api/v1/admin/auth/providers` | `Owner` + CSRF + `owner-reauthenticated` | Requires `expectedRevision`. Creates UI provider via `AuthConfigurationService`. |
| `PUT /api/v1/admin/auth/providers/:id` | `Owner` + CSRF + `owner-reauthenticated` | Requires `expectedRevision`. Immutable `issuer` / `adapterPackageId` → **`403 KB_AUTH_IDENTITY_CONFLICT`**. Config-managed → **`409 KB_AUTH_CONFIG_MANAGED`**. Disabling runs pre-tx probe + transactional anti-lockout (`409 KB_AUTH_OWNER_LOCKOUT_PREVENTED`). |
| `DELETE /api/v1/admin/auth/providers/:id` | `Owner` + CSRF + `owner-reauthenticated` | Requires `expectedRevision`. Pre-tx probe + transactional anti-lockout, instance disable, dependent `idp_group_mappings` disable. |
| `POST /api/v1/admin/auth/providers/test` | `Owner` + CSRF + `owner-reauthenticated` + `10/min` | Tests draft OIDC config (`existingProviderId?` reuses stored secret). |
| `GET /api/v1/admin/auth/provisioning` | `auth:providers:read` | `{ configRevision, settings }`. |
| `PUT /api/v1/admin/auth/provisioning` | `Owner` + CSRF + `owner-reauthenticated` | Requires `expectedRevision`. Persists `auth_tenant_settings` via `AuthConfigurationService`. |
| `POST /auth/invites/inspect` | `public` (`middleware.ts`) + rate limit | Body `{ token }` → `200 { valid: true, authMode: 'password' \| 'sso-only' \| 'any', emailHint, allowedProviders, allowPassword }` OR **`422 KB_AUTH_INVALID_INVITE`**. |
| `POST /auth/invites/start-sso` | `public` (`middleware.ts`) + rate limit | Body `{ token, providerId }`. Runs shared `assertInviteEligibleForMode`; stores single-use KV `auth:invite_tx:<cookieId>` (`{ tenantId, inviteToken, providerId, expiresAt }`), sets HttpOnly `kb_invite_tx=<cookieId>` (`Path=/api/auth/oauth; SameSite=Lax; Secure=cookieSecure; Max-Age=600`), returns **`200 { redirectUrl: '/api/auth/oauth/:providerId/start' }`**. `GET /auth/oauth/:id/start` atomically consumes & deletes KV entry (verifying `providerId` & `tenantId`), clears cookie, embeds `inviteToken` into `AuthTransaction` (zero `?inviteToken=` query param!). |
| `GET /auth/providers` | `public` | Populates `operationalState`, `label`, `preset`, `flows`, `fields`, `supportsCliLoopback`, `supportsCliDevice`, and top-level `autoRedirectProviderId?`. |
| `GET /auth/me` | `self` | Adds `isOwner`, `ownerStepUpUntil`, `hasPassword`, `accountWarnings?` (`email_collision`), `capabilities.{viewAuthProviders, manageAuthProviders, manageIdpMappings}`. |
| `DELETE /auth/users/:id/identities/:identityId` | existing + transactional guard | Pre-tx live probe + `runInDocumentTransaction` + CAS `bumpRevision` + `evaluateUserSignInMethods` (`409 KB_AUTH_LAST_METHOD_LOCKOUT` / `409 KB_AUTH_OWNER_LOCKOUT_PREVENTED`). |

- **Invite Contract (zero legacy):** `invites-store.ts` requires explicit `authMode: 'password' | 'sso-only' | 'any'`; `admin-invites-page.tsx:84–87` always sends `authMode` explicitly; shared `assertInviteEligibleForMode(invite, requestedMode, effectiveAuthState)` runs at **both** `POST /auth/invites/inspect` AND transactional consumption (`user-auth-service.ts:308–315,393–395` + `account-resolver.ts`). During transactional consumption, verify `policyRevisions.getAuthoritativeRevision(tenantId, tx) === effectiveSnapshot.revision` (or read effective provider state inside `tx`), aborting cleanly if provider config changed between inspect and submit.
- **Activation Page Referrer Protection:** `services/gateway/app/src/studio/static.ts:318` sets HTTP header **`Referrer-Policy: no-referrer`** for `/activate/*` responses (overriding `strict-origin-when-cross-origin` on same-origin requests) alongside `<meta name="referrer" content="no-referrer">` in `activate-page.tsx`, verified by Playwright checking outgoing same-origin requests carry zero `Referer`.
- **Owner Step-Up Contract:** `errors.catalog.json` + regenerated `error-codes.generated.ts` allow `{ operation?: string, reason?: string }` on `KB_AUTH_OWNER_PROTECTED`; `iam-guards.ts:167–198` passes typed `reason` (`'step_up_required' | 'not_owner' | 'immutable_role' | 'self_lockout' | 'cross_tenant' | 'non_human'`); `session-assurance.ts:315–331` serializes `{ operation, reason }`. Single timestamp vocabulary: `elevatedUntil` (`10m` = `600_000 ms`) / `ownerStepUpUntil`.
- **Error Catalog (`errors.catalog.json`, `error-codes.generated.ts`, `rbac-errors.ts`, `session-assurance.ts`, EN/RU translations):**
  - `KB_AUTH_CONFIG_CONFLICT` (`409`, `{ expectedRevision, currentRevision }`)
  - `KB_AUTH_CONFIG_SYNC_FAILED` (`503`)
  - `KB_AUTH_CONFIG_MANAGED` (`409`)
  - `KB_AUTH_OWNER_LOCKOUT_PREVENTED` (`409`)
  - `KB_AUTH_LAST_METHOD_LOCKOUT` (`409`)
  - `KB_AUTH_VAULT_KEY_MISSING` (`500`)
  - Preserved: `KB_AUTH_IDENTITY_CONFLICT` (**`403`**), `KB_AUTH_INVALID_INVITE` (**`422`**), `KB_AUTH_OWNER_PROTECTED` (`409` with `{ operation, reason }`). Unrelated `KB_UPDATE_CONFLICT` stays untouched.

#### Complete Descriptor-Driven CLI `kb auth login` Decision Table (`cli/commands/src/commands/system/auth/auth-login.ts`)
Update `resolveLoginGatewayUrl` (`:205`) so bare `kb auth login` resolves the active Gateway. Defaults for omitted descriptor flags: `supportsCliLoopback ?? true`, `supportsCliDevice ?? true`. Any individual adapter `getOperationalState()` throw or timeout during `GET /auth/providers` becomes `operationalState: 'indeterminate'`. Composable adapters (`provider-registry.ts:301–336` supporting both `redirect` and `credentials`) expose each eligible flow deterministically (preferring `redirect` on desktop / `--device` on headless when supported, else `credentials` dynamic `fields`).

| # | Condition | Behavior |
| --- | --- | --- |
| 1 | Any explicit flag (`--client-id`, `--client-secret`, `--email`, `--password`, `--password-stdin`, `--provider`, `--username`, `--otp`, `--field`, `--sso`, `--device`, `--token-stdin`, `--step-up`) | Preserve exact existing behavior. |
| 2 | Non-interactive (`!stdin.isTTY` or `--json`) with no explicit flags | Deterministic non-prompting error listing valid flags. |
| 3 | Gateway URL unresolvable | Actionable error suggesting `--gateway-url`. |
| 4 | Fetch `GET /auth/providers`; filter strictly to `operationalState === 'operational'` | Track `indeterminate` providers separately for diagnostics. |
| 5 | Zero `operational` providers | If any `indeterminate` provider exists, emit warning naming it; else degraded/unavailable error; recommend `--token-stdin` / retry. |
| 6 | Derive CLI-eligible flows from `ProviderPublicDescriptor` (`flows`, `fields`, `supportsCliLoopback`, `supportsCliDevice`) | Request-only (`flows: ['request']`) excluded from interactive CLI login. If zero CLI-compatible providers remain → actionable error recommending browser sign-in + `--token-stdin`. |
| 7 | Remote/headless TTY (`SSH_CONNECTION` or Linux without `DISPLAY`/`WAYLAND_DISPLAY`) | Collect device-capable redirects (`supportsCliDevice !== false`) first, then eligible credentials providers. If 1 → run it (`--device` or dynamic `fields` prompt masking `secret: true`); if ≥2 → numbered interactive picker (device-capable redirects first, then credentials); if 0 → error recommending `--token-stdin`. |
| 8 | Desktop TTY, exactly 1 eligible provider | Redirect with `supportsCliLoopback !== false` → `--sso` (else if `supportsCliDevice !== false` → `--device`, else composable `credentials` fallback if present, else `--token-stdin`); `email-password` → email + hidden password prompt; custom credentials → dynamic `descriptor.fields` prompt (`secret: true` masked). |
| 9 | Desktop TTY, ≥2 eligible providers (mixed SSO + password, multiple SSO, or multiple credentials) | Numbered interactive picker (SSO first, then credentials), then execute the selected provider's exact flow from row 8. |

### 5.6. Complete Planned File Inventory
- **Contracts & Error Catalog:** `core/contracts/src/permissions.ts`, `core/contracts/src/identity-provider.ts`, `core/platform/src/error-envelope/errors.catalog.json`, `core/platform/src/error-envelope/error-codes.generated.ts`, `services/gateway/contracts/src/config.ts`, `services/gateway/auth/package.json` *(add `"undici"`)*.
- **Gateway Auth (`services/gateway/auth/src/`):** `rbac-errors.ts`, `roles-store.ts`, `rbac-migration.ts`, `policy-revisions-store.ts` *(add `getAuthoritativeRevision`)*, `iam-guards.ts`, `usable-admin.ts`, `auth-readiness.ts`, `bootstrap-admin.ts`, `auth-provider-instances-store.ts`, `idp-group-mappings-store.ts` *(suppress nested revision)*, `invites-store.ts`, `auth-secret-cipher.ts` *(new)*, `auth-provider-configs-store.ts` *(new)*, `auth-settings-store.ts` *(new)*, `auth-configuration-service.ts` *(new)*, `providers/oidc-http.ts` *(new)*, `providers/oidc.ts`, `provider-loader.ts`, `provider-registry.ts`, `account-resolver.ts`, `policy-pdp.ts`, `user-auth-service.ts`.
- **Gateway App (`services/gateway/app/src/`):** `bootstrap.ts`, `server.ts`, `studio/static.ts`, `ws/gateway-ws.ts`, `auth/middleware.ts`, `auth/session-assurance.ts`, `auth/user-auth-middleware.ts`, `auth/auth-providers-admin-routes.ts` *(new)*, `auth/oauth-routes.ts`, `auth/user-routes.ts`, `auth/cli-and-recovery-routes.ts`, `auth/rbac-admin-routes.ts`, plus Gateway integration tests in `services/gateway/app/src/__tests__/*` using the removed `?inviteToken=` query param or bulk `PUT`.
- **Workflow Daemon:** `services/workflow/daemon/src/rbac-deps.ts` *(wire `authProviderInstances` & `userIdentities`)*, `services/workflow/daemon/src/worker.ts` *(verification)*.
- **CLI:** `cli/commands/src/commands/system/auth/auth-login.ts`.
- **Studio (`studio/app/src/`):** `auth/studio-access.ts`, `auth/auth-provider.tsx`, `auth/auth-admin-client.ts` *(new)*, `auth/use-auth-queries.ts`, `components/auth/owner-step-up-modal.tsx` *(new)*, `components/auth/oidc-provider-drawer.tsx` *(new)*, `components/auth/provisioning-tab.tsx` *(new)*, `components/auth/idp-mappings-tab.tsx` *(new)*, `pages/admin-authentication-page.tsx` + `.module.css` *(new)*, `pages/account-identities-page.tsx` *(new)*, `pages/login-page.tsx`, `pages/activate-page.tsx`, `pages/admin-invites-page.tsx`, `modules/admin/admin-navigation.tsx`, `modules/settings/settings-navigation.tsx`, `router.tsx`, `utils/commands.ts`, `i18n/locales/{en,ru}/{admin,auth,common}.json`.
- **Zero-Mock Test IdP (`e2e/oidc-idp/src/`):** `idp-server.ts` and `bin.ts` (`auth_time`, stable `sub`, configurable `groups` + `realm_access.roles`, `name`/`preferred_username`, `email_verified`, `userinfo_endpoint`, `client_secret_basic` / `client_secret_post` / PKCE `none`, split-horizon HTTPS with custom CA).
- **Scenarios, Journeys & Repository-Wide Migration Sweep:** `docs/qa/scenarios/S-506-admin-auth-ui-hardened-oidc-and-user-sso-ux.md` *(new)*, `S-042` (`S-042.1`), `S-104` (`S-104.2`), `S-105` (`S-105.1`), `S-400`, `S-362`, `S-222` (`S-222.5`, `S-222.8`, `S-222.9`), `S-109`, `S-398`, `S-399`, `docs/product/decisions.md`, `tools/kb-journey/internal/host/journey_fixtures.go` (`:463, :557, :568`), `tools/kb-journey/suites/auth/access-and-invites.journey.yaml` (`:215–223`), `tools/kb-journey/suites/mcp/project_mcp_suite.go` (`:520–523`), `tools/kb-journey/suites/auth/adapter-and-identity.journey.yaml` (bulk `PUT`, all three `?inviteToken=` lines `:475, :630, :705`, and wrong-provider test `:699–727` updated to assert rejection at **`POST /auth/invites/start-sso`** while retaining the **denial-audit**, unconsumed-invite, and zero-mutation assertions), `tools/kb-journey/suites/auth/testdata/yaml_live_harness.mjs` (`:337, :1284`), `tools/kb-journey/suites/auth/testdata/tx_recovery_streams_harness.mjs` (`:472, :508` explicit `authMode` + `:311–326` PDP `authProviderInstances`/`userIdentities` wiring), `tools/kb-journey/suites/auth/real_transactions_recovery_and_streams_suite.go`, `e2e/auth/fixtures/auth.ts` (`:163`), `e2e/auth/specs-oauth/08-oauth.spec.ts` (`:47–48`), `e2e/marketplace-registry/fixtures/identity.ts` (`:64–69`), `services/gateway/app/src/__tests__/wave-r2-remediation.integration.test.ts` (`:557`), `services/gateway/app/src/__tests__/wave-r7-host-and-invites.test.ts` (`:636`), `services/gateway/auth/src/__tests__/rbac-stores-and-catalog.test.ts` (`:65–68` implicit first-bump fixture), **all 35 direct `createInvite` test calls omitting `authMode` + HTTP invite payload tests** (incl. `services/host/app/src/__tests__/projects.integration.test.ts:1051`, `services/gateway/app/src/__tests__/s381-cookie-and-public-url.test.ts:295,607`, `services/gateway/app/src/auth/__tests__/user-routes.test.ts:1329`, `services/gateway/app/src/auth/__tests__/wave-r5-2-auth-remediation.test.ts:556` and HTTP payloads `:1221–1243`, `services/gateway/auth/src/__tests__/invites-store.test.ts:40`, `services/gateway/auth/src/__tests__/user-auth-service.test.ts:396`, plus every remaining grep match) + dedicated negative test asserting omitted `authMode` returns `400 KB_RUNTIME_INPUT_INVALID`, **all 15 test PDP constructors** supplying `idpGroupMappings` wired with **both** `authProviderInstances` **and** `userIdentities` (7 currently lack `userIdentities`; incl. `services/gateway/auth/src/__tests__/account-resolver.test.ts:57`, `services/host/app/src/__tests__/adr0062-projects-and-plugins-rbac.test.ts:112`, plus every remaining grep match), `e2e/auth/specs/*`, shard registrations.

---

## 6. Vertical Implementation Waves & Mandatory Acceptance Gates

### 6 Vertical Waves (Case-First TDD)
- **Wave 0 — Decisions, Scenarios, Repo-Wide Caller Migrations & Failing Specs:** Record decision in `docs/product/decisions.md`; author `S-506` (`release: true`); update `S-042.1`, `S-104.2`, `S-105.1`, `S-400.5`, `S-362.1/3/13/14`, `S-222.5/8/9`, `S-109`, `S-398.10`, `S-399.8`, `S-399.9`; execute repo-wide sweep updating all 35 direct `createInvite` calls + HTTP invite payloads (`wave-r5-2-auth-remediation.test.ts:1221–1243`) to explicit `authMode` (+ dedicated negative test for omitted `authMode`), all 15 test PDP constructors to include **both** `authProviderInstances` and `userIdentities`, implicit first-bump revision fixtures (`rbac-stores-and-catalog.test.ts:65–68`), all five `?inviteToken=` occurrences (`adapter-and-identity.journey.yaml:475,630,705`, `wave-r2-remediation.integration.test.ts:557`, `wave-r7-host-and-invites.test.ts:636`), and wrong-provider Journey `:699–727` expecting rejection at `POST /auth/invites/start-sso` (retaining denial-audit, unconsumed-invite, and zero-mutation assertions); validate with **`node scripts/ci/qa-case-validation.mjs`** (0 diagnostics).
- **Wave 1 — Read-Only Inventory, Error Catalog, 3-Step Startup & Runtime Manager:** `permissions.ts`, `roles-store.ts`, `policy-revisions-store.ts` (`initializeForNewTenant` + `getAuthoritativeRevision`, removing silent reseed on initialized tenants across `bumpRevision/:151`, `rbac-migration.ts:138`, `account-resolver.ts:531`), 3-step startup split in `bootstrap.ts` (Step A 3-state tenant classification tx before `ensureBuiltInRoles` → Step B password + passwordless bootstrap completion tracking → Step C per-tenant gated `runRbacStartupMigration`), error catalog + generated codes, `RuntimeAuthConfigManager` (all 10 consumers + `ensureFresh` before `middleware.ts:473` & `gateway-ws.ts:129–151` + HTTP `503` propagation at `gateway-ws.ts:266–270,585,672,872` and `user-auth-middleware.ts:430–435`), `GET /api/v1/admin/auth/providers`, read-only `/admin/authentication`, `S-362` nav updates.
- **Wave 2 — Persistent Generic OIDC & Transactional Activation:** `undici` dep, `auth-secret-cipher.ts`, `auth-provider-configs-store.ts`, `auth-provider-instances-store.ts` (immutable `(adapterPackageId, canonicalIssuerOrDirectoryId)`, `{ tx, bumpRevision: false }`, no non-tx audit inside active tx), `idp-group-mappings-store.ts` (`{ tx, bumpRevision: false }`), `auth-configuration-service.ts` (remove legacy bulk `PUT`), `oidc-http.ts` (two-layer SSRF), `oidc.ts` (incl. `scopes` default test update), `e2e/oidc-idp` upgrade, CRUD (`POST /providers`, `PUT/DELETE /providers/:id`) + `Test Connection`, OIDC Drawer (`Generic OIDC`, `Keycloak`, `Google`).
- **Wave 3 — Dual Predicates, Step-Up, Serialized Anti-Lockout & Recovery:** `isBootstrapAdminUsable` (`bootstrap-admin.ts`, `auth-readiness.ts`) vs `evaluateUserSignInMethods`, `provider-registry.ts` `forceRefresh` forwarding, `iam-guards.ts` + `session-assurance.ts` step-up contract, `OwnerStepUpModal`, `/account/identities`, transactional `DELETE /identities` (pre-tx probe + CAS), updated `S-400.5` recovery sequence + fresh-install/restart, password failed-bootstrap → restart (`S-222.5`, `S-222.8`), and interrupted passwordless → restart Owner regressions.
- **Wave 4 — Invitations, Provisioning, Group Mappings & Cross-Service PDP Revocation:** `auth-settings-store.ts`, dynamic provisioning across all consumers, **Gateway + Workflow Daemon (`rbac-deps.ts` + `worker.ts:789`)** PDP `authProviderInstances` & `userIdentities` wiring + strict `getAuthoritativeRevision` across `policy-pdp.ts:1038,1098,1106,1256`, explicit `authMode` + tx-checked `assertInviteEligibleForMode`, `POST /auth/invites/inspect` & `start-sso` (`PUBLIC_ROUTES`, `422`, KV `kb_invite_tx`), `studio/static.ts` HTTP `Referrer-Policy: no-referrer` on `/activate/*`, `/activate/:token`, `Provisioning` & `Group mappings` tabs.
- **Wave 5 — Login UX, Collision Warnings, Smart CLI & i18n:** `/login?error=oauth&reason=...`, `/auth/me` `accountWarnings` shell banner (`S-399.9`), 9-row descriptor-driven `kb auth login`, complete EN/RU copy.

### Concrete Acceptance Fixture Responsibilities
- **`tools/kb-journey/suites/auth/real_transactions_recovery_and_streams_suite.go`:**
  1. Two-process Gateway replica reconciliation over shared persistent DB (mutation on Gateway A visible on Gateway B across HTTP protected/public routes and WebSocket upgrades).
  2. **Separate startup vs runtime revision failure assertions:** (a) initialized tenant missing revision doc on **startup** exits non-zero **before** `server.listen()` (`bootstrap.ts:1222`) with zero reseed; (b) **runtime** sync error, missing revision doc, or reconciliation regression (`snapshotRevision < triggeredAuthoritativeRevision`) returns HTTP **`503 KB_AUTH_CONFIG_SYNC_FAILED`** across HTTP routes, inner catches (`user-auth-middleware.ts:430–435`, `gateway-ws.ts:266–270`), and outer WS catches (`gateway-ws.ts:585,672,872`).
  3. **Warm Workflow Daemon PDP missing-revision regression:** after warming the daemon cache, deleting the revision doc causes the next secured Workflow step authorization (`worker.ts:789`) to fail closed (never falling back to `1`).
  4. Concurrent anti-lockout race (parallel `PUT /providers/email-password { enabled: false }` vs `DELETE /auth/users/<owner>/identities/<id>` — at most one succeeds, other gets `409 KB_AUTH_CONFIG_CONFLICT` or `409 KB_AUTH_OWNER_LOCKOUT_PREVENTED`).
  5. Fresh password-based install + restart, **password failed-bootstrap → successful-restart** (`S-222.5`, `S-222.8`), **interrupted passwordless `ownerIdentity` → successful-restart**, and **pre-ADR-0063 tenant migration (`S-400.16`)** all verifying clean Owner promotion / preserved genuine ambiguity without sticky false ambiguity.
  4. Revised `S-400.5` → `S-400.6` / `S-400.17` full recovery across **both browser (`/recover`) and CLI (`kb auth recover --code-stdin`)**.
  5. Same-origin `Referer` check on `/activate/:token` via Playwright (zero `Referer` header emitted).
  6. Workflow Daemon step authorization (`worker.ts:789`) verifying immediate revocation when provider is disabled/deleted and clean behavior on re-enable.
- **`kb-testservices` integration (`netproxy`, `tools/kb-testservices/cmd/kb-testservices/main.go:34–41`):** since the pool has no OIDC factory, use **`netproxy`** for backchannel availability/interruption and split-horizon network failure tests alongside the upgraded external HTTPS `e2e/oidc-idp` server (custom CA, `userinfo_endpoint`, `auth_time`).

### Mandatory 4+1 Acceptance Gates
1. **Product & RBAC Gate:** All 15 steps of `S-506`, updated `S-400.5`, `S-362`, `S-222.9`, `S-398.10`, `S-399.8`, `S-399.9`.
2. **Visual UI/UX Gate:** Real screenshots via `kb-labs-dev-stand` across `1440×900`, `834px`, `390×844`, Light/Dark, EN/RU, and all 6 states.
3. **Unmocked Full-Path E2E / Journey & `kb-testservices` Gate:** `node scripts/ci/qa-case-validation.mjs`, `kb-journey audit`, and `kb.qa-case-run/v3` evidence.
4. **Dedicated Security Sign-Off Gate (separate from architecture review):** Focused pre-merge security verification of AES-256-GCM/HKDF/AAD/rotation, `env:` allowlist & denylist, two-layer SSRF guard, and secret/token hygiene across API, logs, URLs, Referer, and `sessionStorage`.
5. **Independent Final Diff Review:** Adversarial read-only review against the implemented diff until explicit `APPROVE`.

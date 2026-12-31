# ADR-0073: Studio & Native Desktop Platform Updates

**Date:** 2026-12-29  
**Status:** Accepted  
**Deciders:** KB Labs Team  
**Tags:** platform, updates, release-train, supervisor, studio, tauri, marketplace, security

## Context

KB Labs releases platform binaries, container images, and the Tauri macOS native
Studio client together through the Unified Release Train (`kb.release-train/1`,
[S-396](../qa/scenarios/S-396-unified-release-train-and-plugin-ux.md)), while
plugins and adapters evolve independently through the KB Labs Marketplace
Registry ([S-375](../qa/scenarios/S-375-platform-and-marketplace-release-boundaries.md)).

Operators and team members currently have no way in Studio or the Tauri client
to discover new releases, review breaking changes and plugin compatibility,
run safe two-phase local upgrades, or update the desktop shell. Designing this
surface safely requires reconciling five constraints:

1. **Circular lifecycle dependency:** `rest-api` must never spawn
   `kb-create update` or `kb-create restart` directly because restarting the
   host terminates `rest-api` itself. [ADR-0066](0066-staged-adapter-config-and-async-host-restart.md)
   already establishes the supervisor-owned async host restart protocol.
2. **Rollback honesty:** Under [S-023.15](../qa/scenarios/S-023-platform-update.md),
   an unhealthy `N+1` restart automatically rolls back to `N` and `/api/ready`
   becomes green again. Polling `/api/ready` alone would falsely announce
   success.
3. **Human-operator authorization:** [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md)
   and [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md) forbid
   delegated API tokens (`kbl_pat_*`), app tokens, host runners, CLI tokens, and
   recovery sessions from performing installation-wide mutations.
4. **Native WebView privilege isolation:** `studio/native/src-tauri/capabilities/default.json`
   grants capabilities to arbitrary `https://*/*` Studio origins. Exposing
   `tauri-plugin-updater` or `tauri-plugin-process` directly to that capability
   would allow any remote server to trigger native installation or relaunch.
5. **Major updates and plugin compatibility:** Upgrading `N → N+1` across a
   breaking boundary creates a chicken-and-egg hazard if plugins cannot move
   with the platform or fail silently after restart.

## Decision

### 1. Reuse ADR-0066's Supervisor-Owned Async Lifecycle

Do not create a parallel update engine or spawn `kb-create` from Node. All
local-managed mutations flow through one boundary:

```text
Studio → Gateway (Auth / PDP / CSRF) → Host (`services/host/app`, discovery & sanitized proxy)
       → Go Launcher Control Channel (ADR-0045) → Go Supervisor (ADR-0066) → kb-create
```

- Extend `tools/kb-create/v2/control/` and `tools/kb-create/v2/supervisor/` with
  asynchronous `POST /v1/update/apply` and `GET /v1/update/operations/{id}`.
- Reuse ADR-0066's existing `POST /v1/host/restart/prepare`,
  `POST /v1/host/restart/commit`, and `GET /v1/host/restart/{id}` for phase 2,
  extending `VerifyHost` to verify **both** `bootId !== priorBootId` **and**
  `runningVersion === targetVersion`.
- Execution runs on the supervisor's detached `lifecycleCtx`, independent of
  HTTP `r.Context()`, so closing the browser or replacing the host never cancels
  an accepted operation.
- Concurrent CLI (`kb-create update`) and Studio (`POST /v1/update/apply`)
  operations serialize on the existing installer operation lock; the loser
  receives a typed conflict diagnostic.

### 2. Durable Operation Bookkeeping & Version-Verified Completion

- Mutating endpoints return `202 Accepted` with `{ operationId, phase,
  targetVersion, installedVersion, runningVersion }` and accept an idempotency
  key.
- Durable operation records persist across process replacement under
  `<install-root>/state/installer/host/operations/<id>.json` (`0600`).
- **Reconciliation with S-023.12:** Application and mutable state under `state/`
  *outside* `state/installer/host/` remains byte-for-byte unchanged during
  activation. Installer/supervisor operation bookkeeping explicitly resides
  under `state/installer/host/`.
- Operation phases distinguish: `staging`, `pendingRestart`, `blocked`,
  `restarting`, `verifying`, `succeeded`, `rolledBack`, and `failed`.
- Studio reports **Updated** if and only if the durable operation reports
  `succeeded` **and** the running host reports `runningVersion === targetVersion`.
- If `N+1` fails health checks and auto-rolls back to `N`, the supervisor
  records `rolledBack` (restoring the prior Marketplace lock for coordinated
  major updates) so Studio surfaces recovery diagnostics instead of false
  success.
- Active-work protection reuses `KB_RESTART_WORK_IN_FLIGHT` with exact
  `{ kind, id, owningService }` items; `interrupt: true` is bound to the
  observed `operationId` and target version.

### 3. Deployment-Mode Honesty

Separate auth mode (`local` / `secured`) from deployment topology
(`local-managed` / `container` / `dev`):

| Mode | `canSelfUpdate` | Top banner | `/admin/updates` |
| --- | --- | --- | --- |
| `local-managed` (`kb-create`) | `true` | Available / Pending restart / Rolled back | 2-phase Apply + Restart |
| `container` (Docker / VPS) | `false` | Available (admin only) | Changelog, compatibility, copyable operator command; mutate returns `409 KB_UPDATE_SELF_UPDATE_UNSUPPORTED` |
| `dev` (source checkout) | `false` | Suppressed | Honest dev-mode notice |

Note: Suppressing the quiet *update available* banner during `HealthBanner`
(`down`/`degraded`) reduces noise, **but** `pendingRestart`, `rolledBack`, and
failed-update recovery notices are never suppressed or dismissed.

### 4. Gateway Policy PDP Authorization

- **Discovery (`GET /api/v1/admin/platform/updates`, `POST /api/v1/admin/platform/updates/check`)**
  requires `platform-settings:read`.
- **Mutations (`POST /api/v1/admin/platform/updates/apply`, `POST /api/v1/admin/platform/restart`, interrupt)** require a dedicated
  **`platform-updates:manage`** permission enforced in
  `services/gateway/auth/src/policy-pdp.ts` with:
  - `operatorOnly: true` and minimum assurance `browser-operator`;
  - recovery-session exclusion;
  - rejection of PAT (`kbl_pat_*`), CLI sessions, platform apps (`kbl_app_*`),
    host runners (`kbl_host_*`), automation principals, and tenant-only admins
    lacking installation-wide authority;
  - validated `Origin` and CSRF token.
- In `local` mode, the existing same-origin `localOperator` semantics apply
  consistently with ADR-0066.

### 5. Tauri Native Updater Privilege Isolation

- Keep `studio/native/src-tauri/capabilities/default.json` strictly `"local": true`
  with only `opener:allow-open-url`; **never** grant `updater` or `process`
  permissions to remote `https://*/*` or loopback origins.
- `tauri-plugin-updater` and `tauri-plugin-process` execute strictly inside
  Rust behind a native-owned confirmation dialog.
- `window.__KB_HOST__` exposes only read-only `appVersion`, sanitized
  `getAppUpdateStatus()`, and `requestAppUpdate()` (which asks Rust to show its
  own confirmation UI). Remote content never passes artifact URLs, signatures,
  channels, or process commands.
- The updater endpoint, Ed25519 public key, channel, and download policy remain
  pinned inside native code/config. Release notes and metadata from static
  `latest.json` (where signatures cover the artifact binary, not arbitrary JSON
  fields) are sanitized and link-origin checked before rendering.
- Read-only macOS bundles (e.g., launched from `.dmg`) and iOS fall back to
  explaining the restriction and opening the pinned release download URL.

### 6. Release Discovery vs. Installation Authority & Major Update Compatibility

- `kb.release-train/1` supplies release notes and optional
  `compatibilityMatrix` metadata; `kb.create.release-index/v2` and the
  `kb-create` resolver remain authoritative for installation planning and
  compatibility. Absence of `compatibilityMatrix` never implies compatibility.
- `POST /api/v1/admin/platform/updates/apply` binds to `(targetVersion, channel,
  catalogDigest)` and rejects stale plans if the catalog changed between preview
  and apply.
- Outbound catalog fetches enforce SSRF protection: HTTPS only (or explicitly
  allowlisted private mirror), resolved-IP checks blocking link-local/metadata
  and unapproved private addresses, redirects disabled, strict timeout and
  response-size caps. Release-note Markdown is sanitized before rendering.
- `updates.checkEnabled: false` disables both periodic and manual remote
  platform catalog fetches (zero outbound requests from `rest-api`). The Tauri
  client honors its own device-local setting/policy.
- **Major/Breaking Update Compatibility (3-bucket preflight):**
  1. **Compatible** extensions collapse to one quiet summary row by default.
  2. **Auto-updatable** plugins (compatible version available in Marketplace)
     are pre-staged and Ed25519/SHA-256 verified *before* switching `current`,
     activated atomically with `N+1`, and rolled back to the prior Marketplace
     lock if `N+1` fails health checks.
  3. **Incompatible with no update:**
     - Optional **plugins** are intentionally paused (`disabled: incompatible`)
       with data, config, and secrets preserved. Intentionally paused plugins
       are reported as `healthy` (no permanent `HealthBanner: degraded` noise)
       and show a recovery badge in Marketplace.
     - Required **adapters** fail closed and hard-block the update until a
       compatible adapter is available or another provider is selected.
- **Runtime Quarantine Guard:** If an installation is upgraded out-of-band
  (e.g., manual `docker compose pull && up`) with an unpaused incompatible
  plugin, discovery isolates the plugin into runtime quarantine without crashing
  the platform and surfaces `HealthBanner: degraded` with a Marketplace link.

## Consequences

### Positive

- Reuses ADR-0066's battle-tested async supervisor restart and lock semantics.
- Eliminates false-positive success after automatic rollback.
- Keeps remote WebViews strictly unprivileged in the Tauri desktop shell.
- Handles breaking major updates smoothly without losing plugin data or
  causing permanent banner fatigue after conscious operator decisions.

### Negative / Trade-offs

- Adds one new permission (`platform-updates:manage`) and one durable operation
  directory under `state/installer/host/operations/`.
- Requires coordinated pre-staging of Marketplace tarballs when a major update
  also upgrades plugins.
- Requires signing pipeline work in `.github/workflows/publish-studio-native-macos.yml`
  for Tauri updater bundles (`.app.tar.gz` + `.sig`).

## Related

- [ADR-0045](0045-launcher-control-channel.md) — Local control channel
- [ADR-0049](0049-error-envelope.md) — Typed error envelope
- [ADR-0061](0061-platform-trust-boundaries-and-capability-scoping.md) — Trust boundaries
- [ADR-0063](0063-pluggable-auth-adapters-and-project-rbac.md) — Policy PDP & assurance
- [ADR-0066](0066-staged-adapter-config-and-async-host-restart.md) — Async host restart
- [S-023](../qa/scenarios/S-023-platform-update.md) — Platform CLI update guarantees
- [S-375](../qa/scenarios/S-375-platform-and-marketplace-release-boundaries.md) — Marketplace boundary
- [S-396](../qa/scenarios/S-396-unified-release-train-and-plugin-ux.md) — Unified Release Train
- [S-474](../qa/scenarios/S-474-studio-and-native-platform-updates.md) — Product specification

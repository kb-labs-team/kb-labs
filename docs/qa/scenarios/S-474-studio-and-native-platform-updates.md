---
id: S-474
title: Studio & Native Desktop — platform and app updates with compatibility preflight
persona: team-admin
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli, native]
---

## Goal

Operators and team members discover new platform and Tauri desktop releases,
inspect sanitized changelogs and plugin/adapter compatibility before upgrading,
apply two-phase local updates or copy container operator instructions safely,
recover honestly from rollbacks or conflicts, and update the Tauri shell
without exposing native privileges to remote servers.

## Prerequisites

- A KB Labs installation with Studio enabled (local `kb-create`, container/VPS,
  or dev checkout) and a sealed `kb.create.release-index/v2` catalog plus
  optional `kb.release-train/1` release notes reachable from an approved URL.
- For major-update scenarios, installed Marketplace plugins and adapters with
  declared `platformRange` / `sdkRange` compatibility metadata.
- For native scenarios, the Tauri v2 desktop wrapper (`studio/native`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-474.1 | As an administrator with `platform-settings:read`, open **Administration → Updates** (`/admin/updates`) and click **Check now** | `GET /api/v1/admin/platform/updates` reports `currentVersion`, `channel`, `deploymentMode` (`local-managed`, `container`, or `dev`), `canSelfUpdate`, `checkEnabled`, `checkedAt`, and update availability. `POST /api/v1/admin/platform/updates/check` refreshes the cached catalog result. When already up to date, the page displays the up-to-date state and no top banner appears. |
| S-474.2 | Publish release `N+1`, reload Studio as an administrator, dismiss the banner, reload, then publish `N+2`; also trigger a `HealthBanner` degraded/down state with both an available update and an active `pendingRestart` or `rolledBack` state | The quiet top `UpdateBanner` displays `N+1` with a major badge when applicable and actions to open `/admin/updates` or dismiss. Dismissing persists `dismissedVersion = N+1` (installation-scoped for platform, device-scoped for Tauri) across reload, then reappears automatically for `N+2`. `HealthBanner` suppresses the *available* banner during `down`/`degraded`, but never suppresses `pendingRestart`, `rolledBack`, or failed-update recovery notices. |
| S-474.3 | Open release details for an upgrade spanning `N → N+1 → N+2` containing Markdown release notes, HTML/script tags, `compatibilityMatrix`, and Marketplace link | Sanitized Markdown `releaseNotes` for all intervening releases render safely (no raw HTML/script execution). `compatibilityMatrix` surfaces breaking changes when present (absence never implies compatibility). An explicit notice and link clarify that plugins and adapters update independently in Marketplace (`S-375`). |
| S-474.4 | In `local-managed` mode, trigger `POST /api/v1/admin/platform/updates/apply` (and via `/admin/updates`) bound to `(targetVersion, channel, catalogDigest)`; repeat with a stale `catalogDigest` and concurrently with CLI `kb-create update` | Valid apply returns `202 Accepted` with `{ operationId, phase, targetVersion, installedVersion, runningVersion }`, persists state under `state/installer/host/operations/`, stages `N+1` beside running `N` without stopping services, and transitions to `pendingRestart` listing services still running `N`. Stale `catalogDigest` is rejected. Concurrent CLI vs Studio operations serialize on the shared lock and return a typed conflict to the second caller. |
| S-474.5 | Trigger `POST /api/v1/admin/platform/restart` while work is active, disconnect the caller immediately after `202 Accepted` on a second restart with `interrupt: true` bound to `operationId`, and reopen Studio | The first restart refuses with `KB_RESTART_WORK_IN_FLIGHT` listing `{ kind, id, owningService }`. The second restart runs on the supervisor's detached `lifecycleCtx` (ADR-0066), survives caller disconnect/browser close, and completes. Studio reports **Updated** only when the durable operation is `succeeded` **and** `runningVersion === targetVersion` with `bootId !== priorBootId`, then reloads fresh assets. |
| S-474.6 | Inject an unhealthy `N+1` restart triggering automatic rollback to `N` (`S-023.15`); also test `KB_INSTALL_CONFIG_REQUIRED` and `KB_UPDATE_SECRET_REFUSED` during apply | On rollback, even though `/api/ready` returns green for `N`, the supervisor records `rolledBack` (never `succeeded`) and Studio displays rollback diagnostics and recovery guidance. Config/secret failures abort before switching, leave `N` untouched, and render ADR-0049 `{ code, message, hint }` plus a copyable CLI command. |
| S-474.7 | Open `/admin/updates` in `container` (Docker/VPS) mode and send direct `POST /api/v1/admin/platform/updates/apply` and `POST /api/v1/admin/platform/restart` requests | `canSelfUpdate` is `false`; UI omits Apply and Restart buttons, shows changelog, breaking changes, compatibility preflight, and copyable operator commands. Direct mutate requests return `409 KB_UPDATE_SELF_UPDATE_UNSUPPORTED`. |
| S-474.8 | Open Studio in `dev` source-checkout mode | The top `UpdateBanner` is suppressed; `/admin/updates` clearly displays `dev` / source-checkout status. |
| S-474.9 | Prepare a major/breaking upgrade `N → N+1` with: (a) compatible plugin, (b) plugin with compatible `2.0.0` in Marketplace, (c) optional plugin with no compatible version (and saved plugin data), and (d) test separately with an incompatible required adapter; also verify rollback of `N+1` | `/admin/updates` groups compatibility into 3 buckets (compatible collapsed by default; auto-updatable; paused/blocking) with a single `UIConfirmModal` summarizing impact. Compatible `2.0.0` is pre-staged & verified before switching and activated atomically with `N+1`. The optional incompatible plugin is intentionally paused with data/config/secrets preserved and does **not** trigger permanent `HealthBanner: degraded` noise. An incompatible required adapter hard-blocks the update fail-closed. Rolling back `N+1` restores the prior Marketplace lock. |
| S-474.10 | Upgrade out-of-band (bypassing Studio preflight) leaving an unpaused incompatible plugin installed | On startup, the Runtime Quarantine Guard isolates the incompatible plugin without crashing the platform, surfaces `HealthBanner: degraded`, and displays a Marketplace recovery badge linking to the plugin's update action. |
| S-474.11 | Inspect Tauri capabilities (`studio/native/src-tauri/capabilities/default.json`), `window.__KB_HOST__`, and update UX for: (a) non-admin user on remote VPS, (b) local admin with both platform and Tauri outdated, (c) read-only `.dmg` bundle / iOS | `capabilities/default.json` grants neither `updater` nor `process` to remote `https://*/*` origins. `window.__KB_HOST__` exposes only read-only `appVersion`, `getAppUpdateStatus()`, and `requestAppUpdate()`, which triggers a Rust-owned native confirmation dialog. Non-admin remote users see a modal with changelog and update action without needing `/admin/updates`. Local admins see one combined banner. Read-only bundles and iOS explain the restriction and offer an `openExternal` download fallback. |
| S-474.12 | Launch the Tauri `launcher/` Server Switcher with no server connected while a newer native release is available | The footer displays the current app version and a quiet update indicator that triggers the native update flow without requiring a server connection. |
| S-474.13 | Call `/api/v1/admin/platform/updates` (GET/check/apply) and `/api/v1/admin/platform/restart` as: non-admin without `platform-settings:read`, admin with only read, `kbl_pat_*` API token, CLI bearer session, recovery session, platform app (`kbl_app_*`), host runner (`kbl_host_*`), tenant-only admin, and browser operator missing `Origin`/CSRF | Non-admin gets `403 KB_AUTH_FORBIDDEN` on all endpoints and sees no server banner or `/admin/updates` nav item. Read-only admin can view availability but cannot mutate. PAT, CLI session, recovery session, app token, host runner, tenant-only admin, and missing `Origin`/CSRF are all denied `403` on mutations by Gateway Policy PDP (`platform-updates:manage`, `operatorOnly`, `browser-operator`). |
| S-474.14 | Set `updates.checkEnabled: false` and trigger periodic + manual checks; also test SSRF targets (`http://`, link-local/metadata IPs, unexpected redirect) and unreachable catalog URL | With `checkEnabled: false`, `rest-api` makes zero outbound network calls and `/admin/updates` reports checks disabled by configuration. Disallowed URLs/redirects are rejected with a typed diagnostic. Unreachable catalog leaves the banner hidden and shows stale/error status with last successful check timestamp and Retry. |
| S-474.15 | Switch UI locale live between `en` and `ru` (`S-397`) and inspect `/admin/updates`, `UpdateBanner`, and `NativeAppUpdateModal` across Desktop (`1440×900`), Tablet (`834×1024`), and Mobile (`390×844`) in Light and Dark themes | All copy switches live with zero mixed-language strings, no loading-as-empty flash, `≥44px` touch targets on mobile, no horizontal overflow, and clean 4-tier visual hierarchy. |

## Pass criteria

- All supervisor-executed operations survive caller disconnect and report true
  version-verified completion (`rolledBack` never masquerades as `succeeded`).
- Remote Studio WebViews in Tauri never receive `updater` or `process`
  capabilities directly.
- Gateway Policy PDP enforces `platform-updates:manage` with `browser-operator`
  assurance and CSRF/Origin checks.
- Major updates handle compatible upgrades atomically, pause optional
  incompatible plugins without data loss or permanent degraded noise, and
  hard-block incompatible required adapters.
- Journey and E2E suites verify real binaries, real supervisor, real Gateway
  PDP, and real HTTP catalog fixtures without mocks.

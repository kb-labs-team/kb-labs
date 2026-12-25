---
id: S-420
title: Admin — restart the host asynchronously from Studio with active-work checks
persona: team-admin
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a platform administrator with pending configuration changes on a
launcher-supervised installation, I can safely restart `kb-host` from Studio
after reviewing active work while the open browser tab stays alive and
reconnects cleanly once the new process confirms the target configuration.

## Prerequisites

- [ ] A `kb-create`-supervised installation (`restartMode: "launcher"` with live `control.json`) with a pending staged adapter config revision.
- [ ] A second writable installation without a launcher control channel (`restartMode: "manual"`) and an externally managed installation (`restartMode: "none"`).
- [ ] Ability to start an in-flight workflow run or service job registered with `active-work-control`.
- [ ] In `secured` mode: `org-admin` / `system:owner` `browser-operator` session, `project-admin`, `developer`, `kbl_pat_*`, and `kbl_app_*`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-420.1 | With an active workflow run or job in flight, click **Restart host** in Studio. Choose **Cancel / Wait**, then repeat and confirm **Interrupt and restart**. Also simulate an unavailable `active-work-control` check. | Initial request returns `409 KB_RESTART_WORK_IN_FLIGHT` listing active work items. Cancelling leaves the host and running work untouched. Confirming retries with `interrupt: true` (re-checking active work before stop). If active-work checking is unavailable, safe restart fails closed without stopping `kb-host`. |
| S-420.2 | Confirm **Restart host** on the `kb-create`-supervised installation (`restartMode: "launcher"`). Observe HTTP responses, Studio UI state, `/health`, and operation status. | The host executes the two-phase async protocol (`prepare -> 202 Accepted -> commit`) and flushes `202 Accepted { operationId, priorBootId, targetConfigRevision }` before `SIGTERM`. Studio enters a calm **Restarting host...** state suppressing transient network-error toasts, polls uncached `/health` and durable operation status until `bootId !== priorBootId` AND `status === "succeeded"` for `targetConfigRevision`, clears **Pending restart**, and reflects the new config without a hard reload. |
| S-420.3 | Double-click **Restart host** rapidly; in another run, close the Studio tab immediately after `202 Accepted` and reopen later; also test when a stale `control.json` remains after the launcher exits. | Rapid double-clicks deduplicate into one active operation. Closing the tab after `202` does not abort the launcher-owned restart; reopening displays the final durable operation status. A stale `control.json` with no live launcher fails cleanly with a typed unavailable error. |
| S-420.4 | Open **Pending restart** on installations with `restartMode: "manual"` and `restartMode: "none"`, and send a direct `POST` to the host restart endpoint on both. | Studio displays manual/external restart instructions with no clickable **Restart host** button. Direct `POST` calls return a typed unavailable error without terminating `kb-host`. |
| S-420.5 | In `secured` mode, invoke the restart and operation-status endpoints as `project-admin`, `developer`, `kbl_pat_*`, `kbl_app_*`, `org-admin` without valid CSRF/`Origin`, and tenant-scoped `org-admin` on a shared multi-tenant host. | All unauthorized, delegated, app, CSRF-invalid, and multi-tenant-scoped attempts return `403 KB_AUTH_FORBIDDEN` without stopping or restarting `kb-host`. Only verified single-tenant/installation-authorized `browser-operator` sessions succeed and record audit events. |

## Dependencies

- [ADR-0065](../../adr/0065-staged-adapter-config-and-async-host-restart.md) defines the two-phase async protocol, `bootId`, and durable operation status.
- [S-023](S-023-platform-update.md) and [PC-004](PC-004-service-restart.md) define active-work checks and launcher lifecycle semantics (ADR-0045, ADR-0053).

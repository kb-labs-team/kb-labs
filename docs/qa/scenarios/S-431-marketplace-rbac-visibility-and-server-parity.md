---
id: S-431
title: Marketplace — enforce RBAC visibility, server authorization parity, and end-to-end Registry install
persona: team-admin
area: marketplace
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## Goal

Keep Marketplace hidden from ordinary users by default, expose role-accurate controls (honoring wildcard `*`), enforce one server-side PDP policy across Host, Gateway, and Marketplace API, keep project switches safe from stale permissions, close the end-to-end Registry install route gap, and report partial inventory errors honestly.

## Prerequisites

- [ ] `PERMISSIONS.MARKETPLACE_READ` (`marketplace:read`) and `PERMISSIONS.MARKETPLACE_TRUST` (`marketplace:trust`) are defined in `@kb-labs/core-contracts` and wired into default roles (`guest`, `viewer`, and `developer` lack both; `project-admin` receives `marketplace:read`; `platform-admin` and `*` receive both).
- [ ] Projects A and B are registered in `secured` mode, and a trusted Marketplace Registry fixture serves `@kb-labs/commit` with Ed25519 signature.
- [ ] Gateway, Host, and Marketplace API run with internal identity forwarding enabled.

## Steps

| # | Action | Expected |
|---|---|---|
| S-431.1 | Sign in as `guest`, `viewer`, and `developer` (roles holding `plugins:read` but not `marketplace:read`), inspect primary rail, Mobile `Menu`, `⌘K` command palette, Dashboard cards (`FirstWinMissionCard`, `InstalledAppsWidget`), Apps `Manage apps`, NotFound links, and navigate directly to `/marketplace`, then open an accessible App and `/marketplace/settings?pluginId=<id>&scope=user` (or custom settings page `/p/agent?view=settings`) | Marketplace is absent from every navigation surface and direct `/marketplace/*` routes are blocked by the route guard (`403` / redirected with honest access message). Accessible `Apps` (`plugin:<id>:access`) and personal `userOverridable` settings remain reachable outside the Marketplace admin guard. |
| S-431.2 | Open Marketplace sequentially as (a) `marketplace:read`-only auditor, (b) `project-admin` (`marketplace:read` + `plugins:write`), and (c) `platform-admin` / `local-admin` (`*`) | Read-only auditor sees clean catalog and detail views with zero disabled `Install`/`Remove` buttons. `project-admin` manages Project A plugins and sees platform packages/adapters labeled `Platform-managed`. Wildcard `*` owner sees full Project and Platform controls with enabled `Install` buttons on Discover cards, header `Install…` CTA, and detail pages (`canManagePackage` honors `*`). |
| S-431.3 | Send direct HTTP requests across Host `/api/v1/plugins/*`, Gateway `/api/v1/marketplace/*`, and Marketplace API using (a) unscoped `PAT`, (b) `platform-app`, (c) `host-runner`, (d) `viewer`, and (e) `project-admin` of Project B targeting Project A's `projectRoot` | All three API layers enforce the same server-side PDP authorization policy: unauthorized principals receive `403 KB_AUTH_FORBIDDEN`, unverified `projectRoot` parameters are rejected without exposing Project A data, inventory reads require explicit read permission, and public Registry catalog browse (`S-338.9`) remains accessible as contracted. |
| S-431.4 | As `project-admin` of Project A (and `viewer` of Project B), switch active project from Project A to Project B in Studio while triggering an install on Project A and watching Project B permissions reload | While Project B permissions are loading, Marketplace does not treat Project A's cached `plugins:write` as valid for Project B and disables/hides mutating actions. Once loaded, Project B renders read-only, and the in-flight install remains bound to Project A. |
| S-431.5 | From Studio **Marketplace → Discover** in Project A, confirm installation of a Registry plugin (`@kb-labs/commit`) through `POST /plugins/install-from-registry` → Host → `POST /api/v1/marketplace/packages/registry/install` | Marketplace API handles `POST /api/v1/marketplace/packages/registry/install` (never HTTP `404`), verifies the Ed25519 signature against the configured Registry key with zero npm fallback, pins the exact canonical identity and version in Project A's lock, and leaves Project B unchanged. |
| S-431.6 | Simulate a failure on the project plugin inventory request while platform inventory succeeds (and repeat with platform inventory failing while project succeeds), then open **Installed** and **Discover** | Studio never silently hides the failed source or flashes false `Install` buttons: it renders an explicit partial-failure warning with a `Retry` button for the failed inventory while keeping healthy entries usable, and marks installation status as unknown for affected packages until retry succeeds. |

## Pass criteria

Ordinary users never see Marketplace while keeping personal plugin settings, every role sees only authorized actions (including wildcard `*`), all server layers share one PDP policy, Registry installs succeed end-to-end without route gaps, and partial inventory failures surface honestly.

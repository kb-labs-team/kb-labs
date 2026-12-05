---
id: S-120
title: Studio — Open the current dashboard
persona: solo-developer
area: studio
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio]
---

## Goal

Open `/` in local mode or as a signed-in secured administrator, with or without a registered project, and see the current Studio frame and platform health.

## Prerequisites

- [ ] One local-mode fixture and one secured-mode fixture with a signed-in administrator; each has a healthy gateway and can be run once with an empty project registry and once with a registered project.
- [ ] The secured account has `platform-settings:read`.
- [ ] For the degraded/unavailable step, the fixture can return a degraded health snapshot or a not-ready response.
- [ ] The Host folder picker requires a graphical Host and an available loopback listener. A browser on the Host can use it directly; a remote browser can use it when an SSH tunnel makes the Host's loopback listener reachable, with a person choosing in the dialog on the Host. Without loopback access or on a headless Host, manual path entry is available.

## Steps

| # | Action | Expected |
|---|--------|----------|
| S-120.1 | In local mode with no registered projects, open `/` while gateway health is healthy and ready | Studio shows the `Welcome to KB Labs.` project welcome screen with inline project selection/addition; the full dashboard frame, sidebar, status footer, project selector, and Gateway health card are absent until a project is selected. The local `local-admin` session remains available to the welcome flow. |
| S-120.2 | In local mode, register and select one project, then open `/` | The project control shows the selected project name. The dashboard headings and single Gateway health card remain the same because this card reads platform health/readiness; no project-run or project-plugin widget appears. Installed Studio plugin contributions, if any, appear as separate sidebar entries and their pages remain under their own routes. |
| S-120.3 | In local mode with one or more registered projects, clear the active project selection or leave an ID in `kb-studio-active-project` that is not in the registry, then open `/` | Studio shows the project welcome/selection state instead of choosing a project implicitly. The inline chooser lists the registered projects; selecting one enters the normal Studio frame and dashboard, and the active project selection is persisted. |
| S-120.4 | In secured mode, register and select one project, then open `/` as the administrator | The project control shows the selected project name and the administrator email remains in the profile and footer. Dashboard content is still the same platform Gateway health card; selecting a project does not add project activity cards to `/`. |
| S-120.5 | With a degraded health snapshot, then with readiness false, open `/` | Degraded health adds a `Gateway degraded` banner; `Details` lists each non-OK check and its message when checks are present, and `Retry` is available. Not-ready state shows `Gateway unavailable` and `Not ready at /api/ready` with the readiness reason when supplied. The Gateway health card shows the returned health tag and either `Gateway is ready.` or `Gateway is running but not ready.` |
| S-120.6 | Open the notification bell when there are no warning/error log notifications, then repeat with one error notification | The empty panel says `No critical logs`. With an error it shows the `ERROR` tag, timestamp, message or error name/message, plugin when present, and the first eight characters of the execution ID when present; selecting it opens that notification's log detail. |
| S-120.7 | Make the system health request fail while readiness remains true, then open `/` | The page retains its headings and shows `Gateway health is unavailable` in the card. The Health banner says `Gateway health details unavailable`, identifies the health request as unavailable, and offers `Retry`; it does not claim the Gateway is not ready or show readiness troubleshooting. The page does not become blank. |
| S-120.8 | Open `/` while Gateway is healthy and ready; request `/api/observability/health` through Gateway | The HTTP response is a valid observability health snapshot with `serviceId: "gateway"`, `status: "healthy"`, and a `checks` array. The dashboard shows `Healthy` and `Gateway is ready.`; the Health banner is absent. |
| S-120.9 | Open Marketplace, make the plugin catalog request fail, then retry after the catalog recovers | Marketplace shows `Marketplace unavailable` with a `Retry` action instead of the empty catalog. Retrying after recovery renders the returned catalog, including the empty state when the successful response has no manifests. |
| S-120.10 | In local mode with no projects, choose Add project and continue while the project registry returns a typed error, then retry after the registry recovers | The welcome flow keeps the entered path and shows an accessible error; retry registers and selects the project, saves its ID as active, and opens the dashboard directly without losing the local session. |
| S-120.11 | In local mode with no projects, open Studio on a graphical Host with its loopback listener available, either in the Host browser or through a remote browser connected by SSH tunnel; choose a folder from the welcome screen using the Host folder picker and confirm the choice in the dialog on the Host | The Host opens a native folder dialog; after a person chooses a folder on the Host, its path appears in the project path field. Choosing Add project and continue registers that folder, selects it, saves its ID as active, and opens the dashboard. The project folder contents are not changed. |
| S-120.12 | In local mode on a graphical Host with its loopback listener available, either in the Host browser or through a remote browser connected by SSH tunnel, enter a path in the welcome screen and cancel the Host folder picker in the dialog on the Host | The welcome screen remains open, the manually entered path is unchanged, and no project is registered or selected. |
| S-120.13 | In local mode with no loopback access to the Host listener or with a headless Host, open the welcome flow and attempt folder selection, then enter a valid path manually and continue | Studio does not open a native dialog and explains that folder selection is unavailable; manual path entry remains usable. Submitting the path registers and selects the project and opens the dashboard. |

## Source inventory

This table records the current rendered sections and their data sources so the case can be checked against the route implementation.

| Rendered section | Data source / visible state | Source |
|---|---|---|
| Studio frame, profile, navigation, status bar, project selector, Health banner | Auth identity/permissions; Studio registry; observability notifications; project selection | `studio/app/src/router.tsx:72-81,86-102,110-153,176-235`; `studio/app/src/components/project-context-selector.tsx:7-31` |
| Profile identity and login mode | Local session resolves as `local-admin`; secured session resolves to the signed-in user's email | `studio/app/src/auth/auth-provider.tsx:141-182`; `studio/app/src/auth/__tests__/auth-provider.test.tsx:80-102` |
| Plugin-contributed navigation and extension count | `GET /api/v1/studio/registry`; installed plugin pages/menus remain distinct contributions; the dedicated Plugins management navigation is removed | `studio/app/src/providers/registry-v2-provider.tsx:31-45,54-80`; `shared/http/src/plugin-registry-routes.ts`; `services/host/app/src/host.ts`; `services/rest-api/app/src/routes/plugins.ts`; `studio/app/src/router.tsx:110-153,198-224` |
| Marketplace catalog and installed-plugin management | `GET /api/v1/plugins/registry` plus project Marketplace state; catalog discovery, installation, installed plugin enable/disable, and platform adapter inspection are grouped in Marketplace (S-182 planned) | `studio/data-client/src/sources/http-plugins-source.ts`; `studio/app/src/modules/plugins/pages/marketplace-page.tsx`; `shared/http/src/plugin-registry-routes.ts` |
| Project entry state | `GET /api/v1/projects`; current ID in `localStorage` key `kb-studio-active-project`; empty or stale selection opens the project welcome/selection state | `studio/data-client/src/sources/http-projects-source.ts`; `studio/app/src/providers/project-context-provider.tsx`; `studio/app/src/components/project-context-selector.tsx` |
| Global Health banner and Gateway health card | `GET /api/observability/health` and `GET /api/ready`; the banner adds affected-check messages from the health snapshot | `studio/data-client/src/sources/http-system-source.ts:32-75`; `studio/app/src/components/health-banner.tsx:9-132`; `studio/app/src/modules/dashboard/pages/dashboard-page.tsx:5-32` |
| Dashboard headings | Static `Intelligence Dashboard` and `Dashboard` headings and descriptions | `studio/app/src/modules/dashboard/layouts/dashboard-layout.tsx:5-15`; `studio/app/src/modules/dashboard/pages/dashboard-page.tsx:12-15` |
| Notification bell/panel | `useNotifications(sources.observability)`; warning/error logs; empty panel says `No critical logs` | `studio/app/src/router.tsx:94-102,176-196`; `studio/app/src/components/ui/kb-notification-bell.tsx:69-176,182-197` |
| Status bar items | API label is driven by Studio registry plugin count, extension count is the same registry, user is auth email, version is static `0.1.0`, and Help opens the KB Labs site | `studio/app/src/router.tsx:198-224`; `studio/app/src/components/ui/kb-status-bar.tsx:73-133` |
| Plugin contributions on `/` | V2 plugin menus add separate sidebar routes; plugin page content resolves under `/p/*` and is not embedded in the dashboard. The reusable dashboard widget components are not imported by the current root route. | `studio/app/src/router.tsx:112-153,303-311,320-355`; `studio/app/src/routes/plugin-page-v2.tsx:14-41`; `studio/app/src/modules/dashboard/pages/dashboard-page.tsx:1-34` |

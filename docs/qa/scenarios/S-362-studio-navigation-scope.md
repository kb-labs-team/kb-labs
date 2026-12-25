---
id: S-362
title: Studio — separate personal preferences, project work and administration
persona: solo-developer
area: studio
priority: P1
status: planned
release: true
modes: [local]
surfaces: [studio]
---

## Goal

I can change my preferences, work in my selected project and inspect the
installation without losing my place or being sent to a login screen.

## Prerequisites

Open local Studio with one registered project selected. Monitor browser requests.

## Steps

| # | Action | Expected |
|---|---|---|
| S-362.1 | Open Settings from the bottom of the sidebar and inspect the profile menu. | Settings contains personal appearance, navigation, data and privacy, and experimental preferences. The profile leads to Settings. Local menus omit account actions requiring a signed-in human. |
| S-362.2 | Open Administration from above Settings, open State Broker and System Events in its panel, then return to the workspace. | The first project selection does not block unrelated pages. Both diagnostics are reachable from Administration and keep it highlighted in the sidebar. Users and Invites are absent. The selected project is unchanged. The workspace retains Dashboard, Activity, Projects, Marketplace, Workflows, Analytics and Observability with Logs and Metrics. |
| S-362.3 | Search Studio commands for Logs and Metrics, then Users and Invites. Open /admin/users and /admin/invites directly. | Logs and Metrics link to their workspace pages. Users and Invites are absent. Each direct link explains that user management requires secured mode and offers a way back. Studio sends no user-list, invite-list or token-refresh requests and stays out of /login. |
| S-362.4 | Open Administration → Platform overview and switch between Platform overview, Adapters and Configuration in the panel. Reload each page. | The selected page survives reload. Overview reports execution mode, configured binding count and individual Gateway health checks when available. Adapters lists the configured bindings. Configuration shows only safe, read-only options and indicates withheld values. Empty, loading and failed requests are distinguishable. Settings remains personal. |
| S-362.5 | Open Administration → API routes. Filter by method and path, switch between list and tree, then clear the filters. | Both views show the same documented API routes for this installation. A query with no matches shows an empty state. Clearing it restores the results. No operation is executed by the viewer. |
| S-362.6 | Open Marketplace in a short desktop window. Collapse and restore its panel. Open Workflows, then Apps and select a contributed page. | The icon rail keeps the project switcher, Search, named destinations, notifications, permitted Administration, Settings and profile available. Hover or keyboard focus identifies icons. Collapse preserves the current page. Each section opens its own page and highlights the corresponding destination. Long lists scroll independently. Help opens from the panel. The sidebar fills the viewport without a footer strip. |
| S-362.7 | In the Marketplace sidebar choose Discover and Installed, then filter the list by Plugins and Adapters. Visit two package pages and revisit the first. Switch projects. | The panel shows the active catalog and the page holds the kind filter. Recent shows visited packages once, newest first, links to their details and never mixes projects. |
| S-362.8 | Open Activity under Home, switch to Workflows → Jobs, return to Home, then go back in the browser. Reload and collapse the panel. | Home restores Activity. Back restores Jobs with Workflows selected. The rail, panel and URL agree. The rail retains the last valid page per user and project during the session. A missing page falls back to the first accessible destination. Only Apps lists contributed pages, once each, including user categories. |
| S-362.9 | Open Settings from the rail. Choose Dark, Light and automatic appearance with the pointer and keyboard, then open Navigation, Data & Privacy and Experimental from the panel. Reload a preference page and return to Appearance. | The panel identifies the current page with no duplicate tabs in the content. Theme choices have equally sized previews and aligned labels. The selected theme is immediately visible and keyboard focus remains visible. Automatic tracks system appearance changes. Saved preferences survive reload. Personal categories, import, export, confirmed clearing and feature switches remain accessible. Long labels and controls fit narrow windows. |
| S-362.10 | In Settings → Navigation, pin an available contributed App to the rail, assign another App to a personal section, then open the pinned App and reload. Unpin it and revisit Apps. | The pinned App has a named rail destination and opens its pages, including when the rail is collapsed. The choice survives reload. Apps and sections list each accessible App once, excluding pinned Apps. Unpinning returns the App to its effective section in Apps. Unavailable Apps never appear in the rail, and navigation falls back to an accessible destination. |
| S-362.11 | Open Apps with several contributed Apps (including one multi-page App and one App without an icon or declared section) and no personal settings. | Apps are grouped under fixed section headers (`Work`, `Delivery`, `Insights`, `Knowledge`, `Integrations`, `Other`) in fixed order, alphabetical inside a section, with empty sections omitted. An App without a declared or recognized section appears under `Other`. Every App row shows an icon or a letter monogram. A multi-page App renders as one collapsible row with a chevron and `aria-expanded`, with its pages indented below. The App containing the current page is expanded, expansion survives reload, and a `Manage apps` link opens Marketplace. |
| S-362.12 | From an App row's `More actions` menu move it to another section, create a personal section in Settings → Navigation, hide an App, reorder sections, reload, filter with more than 8 Apps, then reset navigation. | Section placement, custom sections, section order and hidden Apps survive reload. A newly installed App appears in its declared section without user action. Hidden Apps are absent from Apps and listed in Settings → Navigation. With more than 8 Apps a `Filter apps` field appears and filters by App or page label, expanding matching Apps, showing `No matching apps` when empty, and clearing on Escape. Reset restores the default layout. |
| S-362.13 | In `local` mode, open Administration to inspect grouped navigation (`Access` with `Roles`, separate from `Diagnostics`), navigate to Roles (`/admin/roles`), create and delete a custom role, then open Settings (and the profile menu) to navigate to `API tokens` (`/account/tokens`), mint and revoke a scoped API token while monitoring browser requests. | Administration places `Roles` in an `Access` group separate from `Diagnostics` and omits `API tokens`, `Users`, and `Invites`. Personal Settings places `API tokens` in an `Account` group (and the profile menu exposes `API tokens` without `Logout`, `Sessions`, or `Change password`), keeping Settings highlighted and personal navigation visible on `/account/tokens`. Built-in roles are read-only while custom roles support full CRUD, scoped token creation reveals the secret once and revokes cleanly, and Studio sends no user-list, invite-list, login, or token-refresh requests. |

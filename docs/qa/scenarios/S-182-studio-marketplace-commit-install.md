---
id: S-182
title: Studio Marketplace — find and install Commit in one project
persona: solo-developer
area: marketplace
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## Goal

Inspect and manage installed Marketplace packages from one Studio area, then
find and install the Commit plugin for one project without changing another.

## Prerequisites

- [ ] The Gateway plugin registry contains `@kb-labs/commit`.
- [ ] Projects A and B are registered, with neither project initially containing Commit.
- [ ] The platform has at least one Marketplace-installed adapter for S-182.8.

## Steps

| # | Action | Expected |
|---|---|---|
| S-182.1 | Open Studio **Marketplace**, select project A, then inspect **Plugins** and **Adapters** | Marketplace opens on installed packages. **Plugins** reflects project A, **Adapters** reflects the platform, and **Browse available plugins** opens the Gateway's available-plugin view. |
| S-182.2 | Choose **Browse available plugins**, find `@kb-labs/commit`, open its details, and inspect **Overview** and **Permissions** | The result identifies the package as `@kb-labs/commit`, its display name **Commit Generator**, and the version declared by its manifest; the **Overview** shows the Plugin ID and **Permissions** shows its declared permissions before installation. |
| S-182.3 | Choose project A in the detail page's **Project** selector and install **Commit Generator** | Studio reports that Commit Generator was installed for project A; Marketplace's **Plugins** section shows the version resolved and pinned by Marketplace, and the Commit page is available. |
| S-182.4 | Choose project B, return to **Marketplace**, and inspect **Plugins** | Project B remains unchanged and does not report Commit as installed. |
| S-182.5 | Open `/plugins` for project A and request installation of `@kb-labs/unknown-package` | Studio shows an actionable package-not-found alert using the error message and hint; project A's lock/config and installed list remain unchanged. |
| S-182.6 | In Marketplace for project A, disable Commit, enable it again, then remove it | Each action updates the visible enabled state; after removal Commit is absent from **Plugins**, and project B remains unchanged. |
| S-182.7 | Make the installed-plugin request for project A fail, inspect **Plugins**, then restore the request and retry | Marketplace shows `Plugins unavailable` with a `Retry` action instead of an empty-installation state; retry displays the returned list or the true empty state. |
| S-182.8 | Open Marketplace with an installed platform adapter and inspect **Adapters** | Marketplace lists the adapter's installed version and source without project selection or enable/disable/remove controls; a failed inventory request shows unavailable with retry rather than an empty category. |

## Pass criteria

Studio opens Marketplace on installed project plugins and platform adapters.
Project plugins can be enabled, disabled, and removed in the selected project;
platform adapters are shown read-only from platform Marketplace inventory. The
**Browse available plugins** action opens the Gateway's registered-plugin view,
where a user can inspect a manifest and install it for a selected project. This
view is distinct from the public Registry package catalog. The `/plugins` route
continues to accept a package spec and reports unknown-package errors without
changing project state. The case remains planned until its user outcomes pass;
it is release true because Studio's Marketplace and Commit are in the release
scope.

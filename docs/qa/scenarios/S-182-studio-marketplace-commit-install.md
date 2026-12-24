---
id: S-182
title: Studio Marketplace — find and install Commit in one project
persona: solo-developer
area: marketplace
priority: P0
status: active
release: true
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
| S-182.1 | Select Project A in Studio's shared sidebar project selector, open **Marketplace**, then inspect **Plugins** and **Adapters** | Marketplace first opens on installed packages. The sidebar switches between Installed and Discover. Returning to the section restores its last page. **Plugins** reflects Project A, **Adapters** reflects the platform, and **Discover** searches available packages from the Gateway and public Registry. Marketplace has no independent project selector. |
| S-182.2 | Choose **Discover**, find `@kb-labs/commit`, open its details, and inspect **Overview** and **Permissions** | The result identifies the package as `@kb-labs/commit`, its display name **Commit Generator**, and the version declared by its manifest; the **Overview** shows the Plugin ID and **Permissions** shows its declared permissions before installation. |
| S-182.3 | With Project A active in the shared sidebar selector, review the package, version, declared permissions and target in the install dialog, then confirm **Commit Generator** from its detail page | The install uses Project A's registered project ID. Studio confirms the target project; Marketplace's **Plugins** section shows the version resolved and pinned by Marketplace, and the Commit page is available. The details page has no separate project selector. |
| S-182.4 | Select Project B in the shared sidebar selector, return to **Marketplace**, and inspect **Plugins** | Project B remains unchanged and does not report Commit as installed. The detail page and install action follow the same active project as the sidebar. |
| S-182.5 | Open `/plugins` for project A and request installation of `@kb-labs/unknown-package` | Studio shows an actionable package-not-found alert using the error message and hint; project A's lock/config and installed list remain unchanged. |
| S-182.6 | In Marketplace for project A, disable Commit, enable it again, cancel removal once, then confirm removal | The switch updates after success. Cancelling leaves Commit installed. The confirmation identifies Commit and Project A; after removal Commit is absent from **Plugins**, and project B remains unchanged. |
| S-182.7 | Make the installed-plugin request for project A fail, inspect **Plugins**, then restore the request and retry | Marketplace shows `Plugins unavailable` with a `Retry` action instead of an empty-installation state; retry displays the returned list or the true empty state. |
| S-182.8 | Open Marketplace with an installed platform adapter and inspect **Adapters** | Marketplace lists the adapter's human display name, description, installed version, source, and active slot bindings (bound slot tags or Unbound) without project selection. Callers with `platform-settings:write` see enable/disable and remove controls with platform-scope confirmation (warning when bound to an active platform slot); callers without `platform-settings:write` see read-only rows. A failed inventory request shows unavailable with retry rather than an empty category. |
| S-182.9 | Start installing Commit for Project A, switch the sidebar to Project B while the request is pending, then inspect both projects | The submitted install remains bound to Project A. It never installs into B because the active selection changed; after completion, A reflects the install and B remains unchanged. Switching back to a cached project completes even when no new request is needed. |
| S-182.10 | Search Installed by name or package ID. Switch between All, Plugins and Adapters. Open Discover, search, inspect an item, and return. | Results match the query and type. Returning preserves the search. Compare installed rows with and without a Studio page, then open a package with a README. Scope and source stay grouped apart from the outlined Open action. The return link precedes the title. Overview shows readable documentation alongside compact, aligned package facts on desktop. On narrow screens the two sections stack without horizontal page scrolling. Only supported types appear. An empty search offers a reset. |
| S-182.11 | Select Discover with one failed source, retry it, and inspect results from both sources. | Available results remain usable. Source labels and filters distinguish Gateway manifests and Registry releases. Only an enabled plugin with a registered Studio page offers Open. |
| S-182.12 | Start a project plugin install, navigate away, and inspect Activity. Repeat with a failing install. | A submitted operation reports progress and a terminal outcome in the original scope. Duplicate clicks do not submit twice. The outcome identifies the target. Failure leaves inventory intact and offers a retry. |
| S-182.13 | Select the development checkout that is also the platform root. Inspect Installed. | The shared lock's plugins are identified as platform-owned. Callers with `platform-settings:write` can enable, disable, or remove them through platform scope with explicit confirmation; callers without `platform-settings:write` see no mutation controls. Reading them leaves the platform lock unchanged, and project writes are never promoted to the platform lock. Other projects retain their own inventories. |
| S-182.14 | Open AI Assistant from an installed plugin or its Gateway page. Choose a suggested question, edit it and send with Ctrl/Cmd+Enter. Ask a second question, retry after a failure and close with Escape. | A compact dialog identifies the plugin and focuses the question field. Six topics fill an editable draft without sending. Blank and duplicate submissions are blocked. While waiting, earlier answers remain visible. A failed request keeps the draft. Markdown replies scroll independently of the input and send action on laptop and narrow screens. Closing returns to the package. |
| S-182.15 | In Discover, review a plugin that requests multiple file paths, environment variables and platform actions. Inspect the target, then cancel. | The target name stands out from its technical ID. Package, version and source are aligned. Declared permissions group repeated operations and retain every path, wildcard and standalone action. Long lists scroll without hiding Cancel or Confirm install. Cancelling sends no install request. |
| S-182.16 | Open Marketplace → **Installed** → **Plugins** when the selected project has no project-scoped plugins (or no project is selected) while platform-scoped plugins are installed. | Platform-scoped plugins appear from the platform Marketplace inventory with the **Platform** badge. Callers with `platform-settings:write` can enable, disable, or remove them in platform scope with explicit confirmation; callers without `platform-settings:write` see read-only rows. **No plugins installed** appears only when neither project nor platform plugins exist. When the same plugin ID exists in both inventories, the project entry takes precedence. |
| S-182.17 | Click a platform-scoped installed plugin (for example `@kb-labs/agents` or `@kb-labs/commit`) from **Installed** → **Plugins** | `/marketplace/installed/plugin/:id` opens its full detail page (never **Package not found**) by merging project and platform inventories. It shows Overview, Permissions, Capabilities, Changelog, and the raw manifest drawer when a manifest is available, plus platform-scoped enable/disable and remove controls when the caller has `platform-settings:write`. |
| S-182.18 | Click an installed platform adapter from **Installed** → **Adapters** | `/marketplace/installed/adapter/:id` displays the adapter's real display name, Overview description, `Implements` interfaces, `Active slots` (bound vs unbound), and `Configuration & environment variables` table (metadata only — never secret values), plus platform-scoped enable/disable and remove controls when the caller has `platform-settings:write`. |

## Pass criteria

Installed opens by default. Discover combines sources while preserving their
identity, trust requirements and installation targets. The old catalog links
open the corresponding source. Direct installation by package spec remains
available through /plugins. Installing an adapter does not bind it.

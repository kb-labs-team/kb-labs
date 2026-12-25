---
id: S-342
title: Studio Marketplace — browse and install Registry packages
persona: solo-developer
area: marketplace
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [studio, api]
---

## Goal

Find a published plugin or adapter in the public Marketplace Registry and
install the selected package using its canonical Registry identity.

## Prerequisites

- [ ] Studio can reach a Marketplace Registry containing public `@kb-labs/commit` and `@kb-labs/adapters-vibeproxy` packages.
- [ ] Project A is registered and selected for plugin installation.

## Steps

| # | Action | Expected |
|---|---|---|
| S-342.1 | Open **Marketplace**, choose **Discover** and filter by **Registry**, and search the public catalog | Registry packages appear with their name, version, and kind; the catalog includes both plugins and adapters. The page does not list runtime manifests as published packages. |
| S-342.2 | Open a package and inspect its details | The package detail shows the canonical identity returned as `meta.identity` and its version. The display name `fullName` is not used as an install identity. |
| S-342.3 | Confirm a plugin package installation for the selected project | Studio submits the Registry identity with the selected version to the project plugin install API and reports success. |
| S-342.4 | Confirm an adapter package installation at platform scope | Studio submits the Registry identity with the selected version to the adapter install API and reports success. The package appears in **Installed → Adapters** with its human display name, description, slot bindings, and platform-scoped enable/disable and removal controls for callers with `platform-settings:write`. |
| S-342.5 | Open the catalog when this host has no trusted Registry source configured | Public packages remain browseable, but package installation is disabled with an explanation that a trusted Registry URL and signing key are required; the catalog does not become an empty result or fall back to npm installation. |
| S-342.6 | Open **Discover** when a project-installed plugin has a lower version than the catalog version, then click **Update** | The card shows an **Update available** badge and an **Update** button (in EN: "Update available" / "Update"; in RU: "Есть обновление" / "Обновить"). Clicking **Update** submits the package identity to `POST /api/v1/plugins/update` for the selected project, displays a completion message, and refreshes installed inventory. |
| S-342.7 | Run `kb marketplace search [query] [--kind plugin|adapter] [--json]` from the CLI | Matching public Registry packages are listed with canonical identity, version, kind, and trust status (and filtered by `--kind` when provided). With `--json`, the command outputs the JSON array of matching summaries. When the catalog request fails, it exits non-zero with a typed error envelope. |
| S-342.8 | Open **Discover** when the Registry catalog returns a non-retryable error envelope (such as HTTP 400 `KB_CONFIG_INVALID` for `marketplace.sources`), then type in the search input | Discover displays the real error message and actionable hint (for example `kb config get marketplace.sources`) without hiding it behind **Registry unavailable** or showing a misleading **Retry** button, and does not re-fire failing catalog queries on every search keystroke until the user explicitly changes the source filter or reloads. |
| S-342.9 | Open **Discover** and both Discover detail pages (`/marketplace/:id` and `/marketplace/registry/:handle/:name`) when a plugin or adapter is already installed in either project or platform scope | Cards and detail pages show an honest **Installed** state with **Open** (when an enabled Studio page exists) and **Manage** linking to `/marketplace/installed/:kind/:id`, instead of a disabled or misleading **Install** button. |
| S-342.10 | Click a platform-scoped installed plugin (for example `@kb-labs/agents` or `@kb-labs/commit`) from **Installed** → **Plugins** | `/marketplace/installed/plugin/:id` opens its full detail page (never **Package not found**) by merging project and platform inventories. It shows Overview, Permissions, Capabilities, Changelog, and the raw manifest drawer when a manifest is available, plus platform-scoped enable/disable and remove controls when the caller has `platform-settings:write`. |
| S-342.11 | Click an installed platform adapter from **Installed** → **Adapters** | `/marketplace/installed/adapter/:id` displays the adapter's real display name, Overview description, `Implements` interfaces, `Active slots` (bound vs unbound), and `Configuration & environment variables` table (metadata only — never secret values), plus platform-scoped enable/disable and remove controls when the caller has `platform-settings:write`. |
| S-342.12 | Run `kb marketplace list [--scope platform|project|all] [--kind all|plugin|adapter] [--json]` from the CLI | Installed packages across plugins and adapters are displayed in a table with `Package`, `Kind`, `Version`, `Scope`, `Status`, and `Source` columns (filtered by `--scope` and `--kind`, defaulting to active scope via `resolveCliQueryScope` and `--kind all`). With `--json`, the command outputs `{ ok: true, data: { packages: [...] } }`. |
| S-342.13 | Browse Studio **Discover** and query `/api/v1/marketplace/registry/catalog/status` and `/api/v1/marketplace/registry/catalog/packages` when `marketplace.sources` contains only a valid `npm` source (no `kind: "registry"` source) | Status returns HTTP 200 `{ configured: false, trustedInstallAvailable: false }`, and the catalog endpoint returns HTTP 200 `{ packages: [], configured: false }` (zero HTTP 400 errors). Studio **Discover** shows a calm informational notice with `kb config` guidance while still showing Gateway packages. Malformed or missing `marketplace.sources` continues to fail closed with HTTP 400 `KB_CONFIG_INVALID`. |

## Pass criteria

Marketplace search reads public Registry summaries and package details from
the Marketplace Registry API. It presents both package kinds and uses the
canonical identity from Registry metadata for installation. This case remains
planned until Studio browser coverage exercises catalog availability and both
install paths.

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
| S-342.4 | Confirm an adapter package installation at platform scope | Studio submits the Registry identity with the selected version to the adapter install API and reports success. The package appears in Installed without an activation switch or removal action. |
| S-342.5 | Open the catalog when this host has no trusted Registry source configured | Public packages remain browseable, but package installation is disabled with an explanation that a trusted Registry URL and signing key are required; the catalog does not become an empty result or fall back to npm installation. |
| S-342.6 | Open **Discover** when a project-installed plugin has a lower version than the catalog version, then click **Update** | The card shows an **Update available** badge and an **Update** button (in EN: "Update available" / "Update"; in RU: "Есть обновление" / "Обновить"). Clicking **Update** submits the package identity to `POST /api/v1/plugins/update` for the selected project, displays a completion message, and refreshes installed inventory. |
| S-342.7 | Run `kb marketplace search [query] [--kind plugin|adapter] [--json]` from the CLI | Matching public Registry packages are listed with canonical identity, version, kind, and trust status (and filtered by `--kind` when provided). With `--json`, the command outputs the JSON array of matching summaries. When the catalog request fails, it exits non-zero with a typed error envelope. |

## Pass criteria

Marketplace search reads public Registry summaries and package details from
the Marketplace Registry API. It presents both package kinds and uses the
canonical identity from Registry metadata for installation. This case remains
planned until Studio browser coverage exercises catalog availability and both
install paths.

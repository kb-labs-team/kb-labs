---
id: S-182
title: Studio Marketplace — discover and manage plugins and adapters
persona: solo-developer
area: marketplace
priority: P0
status: planned
release: true
modes: [local, secured]
surfaces: [studio, cli, api]
---

## Goal

A developer can find Commit in the official Marketplace, understand which
package and version they are about to add, and install it for a chosen project.
They can pause or restore it in that project and recover from a failed lookup.
Studio and CLI show the same catalog and preserve the project's installation
when the host restarts.

## Prerequisites

- [ ] The default catalog is the official hosted KB Labs Marketplace Registry. The release journey substitutes an isolated Registry for that endpoint, generates its signing keys, and publishes a fresh signed version of `@kb-labs/commit` with `kb hub publish`. A self-hosted Marketplace is a separate planned case (S-328).
- [ ] Projects A and B are registered, with neither project initially containing Commit.
- [ ] The platform has at least one installed adapter and its binding state can be inspected.
- [ ] In secured mode, a member account can manage project plugins; an administrator account has `platform-settings:read` for adapter inspection.

## Steps

| # | Action | Expected |
|---|---|---|
| S-182.1 | Open **Marketplace → Discover** and search for `commit`. Use a query with no matches to distinguish the empty state from an outage. | Commit appears with its package ID and available version. A search with no matches says no packages match the query and lets the user edit or clear it. |
| S-182.2 | Open Commit to decide whether to install it. Read **Overview** and **Permissions**. | The detail shows the full package ID, available version, and description when the Registry supplies it. **Permissions** lists declared permissions, distinguishes an explicit empty declaration from unavailable metadata, and does not execute the plugin. Studio explains that the Registry signature is checked during installation. Verification of the downloaded artifact happens during install. |
| S-182.3 | In the detail page's **Project** selector, choose project A and click **Install Commit**. Then open **Installed**. | The success message names project A. The installed row shows the selected version enabled with signature status `Verified`. The Commit page is available in A. The project lock pins the exact artifact and records verification against the Registry signing key. |
| S-182.4 | Switch the active project to B and open **Installed**. | B's installed list has no Commit row. Installing in A has not changed B. |
| S-182.5 | Switch back to A. In **Installed**, disable Commit, then enable it again. | While disabled, Commit stays pinned at the same version and offers an Enable action. Its CLI commands and Studio page are unavailable in A. Re-enabling restores the commands and page after refresh. B remains unchanged. |
| S-182.6 | In local mode, or as a secured administrator with `platform-settings:read`, open **Adapters**. In secured mode also open the tab as a member without that permission. | The administrator or local operator can read adapter versions, enabled states and platform binding slots. A secured member sees that adapter information is unavailable and can still manage project plugins. Adapter bindings belong to the platform. |
| S-182.7 | In **Installed**, request an unpublished package for project A. | Studio identifies the package as not found and tells the user to check the exact package name and source. No installed row or project lock change is made. |
| S-182.8 | Search with a selected project while the catalog is unavailable. Follow the recovery instructions and retry once the catalog is reachable. | Studio says the catalog could not be loaded and asks the user to check the configured Marketplace Registry address and connection, then click **Retry**. Retrying displays the matching result and keeps the selected project and search query. |
| S-182.9 | From A, run `kb marketplace plugins search commit --json` and `kb marketplace plugins list --scope project --json`. Restart the host with `kb-create restart` and repeat both commands. | Both searches return the published Commit version from the configured Registry. Both installed lists show the same enabled Commit pin that Studio installed for A. The Registry remains reachable after restart without the operator supplying a new address or port. |
| S-182.10 | From B, run `kb marketplace install @kb-labs/commit@<version> --json` with that exact version. Open **Installed** in Studio with B selected. | CLI reports project-scoped Registry installation and a verified signature. Studio shows that version enabled in B. |

## Pass criteria

The developer completes discovery, installation, activation, deactivation and
adapter inspection within Marketplace and can recover a submitted search after
the catalog returns. The verified package and project state agree between
Studio and CLI after a host restart. Local mode uses the local no-op auth gate.
Secured mode requires an account authorized for the project and plugin actions.
Team/cloud deployment coverage is planned separately in S-266.

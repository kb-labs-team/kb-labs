---
id: S-011
title: Marketplace — Enable and disable an installed plugin
persona: solo-developer
area: marketplace
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [cli, studio]
---

## Goal

A developer can pause a plugin without losing its installed version, then bring its commands and Studio page back when needed. They can identify what is installed, where it came from, and whether Marketplace verified its signature at installation.

## Prerequisites

- [ ] The `@kb-labs/commit` plugin is installed in the current project.
- [ ] Run commands from that project root.
- [ ] For Studio, Project A has Commit installed from the signed Marketplace Registry. Project B is registered separately. In secured mode, the developer is signed in and can manage plugins in Project A.

## Steps

| # | Action | Expected |
|---|---|---|
| S-011.1 | Run `kb marketplace plugins disable @kb-labs/commit` | CLI reports `Disabled @kb-labs/commit (project)`. The package remains installed. |
| S-011.2 | Run `kb marketplace plugins list` | The output shows `@kb-labs/commit` in the disabled count and marks its row `⏸`. The same row shows the installed version, source, and recorded signature status when available. |
| S-011.3 | Run `kb commit --help` | Commit plugin commands are not available while the package is disabled. |
| S-011.4 | Run `kb marketplace plugins enable @kb-labs/commit` | CLI reports `Enabled @kb-labs/commit (project)`. |
| S-011.5 | Run `kb marketplace plugins list` and `kb commit --help` | The package is shown as enabled and its commit commands are available. |
| S-011.6 | Run `kb marketplace plugins disable @kb-labs/not-installed` | Command reports the package cannot be found and leaves the marketplace lock unchanged. |
| S-011.7 | In Studio Marketplace with Project A selected, disable the installed `@kb-labs/commit` plugin from Installed | Project A still lists Commit at the same installed version with `Verified` in the **Signature** column. The switch now offers **Enable**, and Commit commands and its Studio page are unavailable for Project A. Project B is unchanged. |
| S-011.8 | Re-enable `@kb-labs/commit` from Marketplace Installed in Project A | The switch now offers **Disable**. Commit keeps the same installed version and `Verified` signature status, and its commands and Studio page return after refresh. Project B remains unchanged. |
| S-011.9 | In Marketplace Installed, disable a plugin and then uninstall it | The plugin is removed from Project A; it is no longer listed as installed and its contribution stays unavailable. |

## Pass criteria

In both local and secured Studio, **Installed** shows the recorded verification result for the installed version. `Verified` means Marketplace verified the Registry signature during installation. `Unsigned` means the package was installed from a source without a Marketplace signature. If the installed record has no signature result, Studio shows `Unavailable`. Before installation, **Discover** explains when Registry signature verification occurs.

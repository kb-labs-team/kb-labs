---
id: S-328
title: Use a self-hosted Marketplace Registry
persona: platform-operator
area: marketplace
priority: P2
status: planned
release: false
modes: [local, secured]
surfaces: [cli, studio, api]
---

## Goal

A platform operator can use an organization's own Marketplace Registry to make
its plugins available in CLI and Studio.

## Prerequisites

- [ ] The operator has deployed an isolated Marketplace Registry and published a plugin.
- [ ] The operator has the Registry URL and trusted public signing key.

## Steps

| # | Action | Expected |
|---|---|---|
| S-328.1 | Configure the platform to use the organization's Marketplace Registry. Open Marketplace Discover in Studio and run `kb marketplace plugins search <query>` for the organization's published plugin. | Studio and CLI return the plugin from the selected Registry. If that Registry is unavailable, the platform reports the lookup failure without silently switching to the official catalog. |
| S-328.2 | Install the plugin in a registered project and restart the host. | The platform verifies the package against the configured signing key. After restart the configured catalog still answers search, and the project still lists the installed version. |

## Pass criteria

Studio and CLI use the operator's configured catalog and signing policy after
a host restart.

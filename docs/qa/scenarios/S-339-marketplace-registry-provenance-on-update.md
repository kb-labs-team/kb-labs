---
id: S-339
title: Marketplace — preserve Registry trust when updating a plugin
persona: platform-owner
area: marketplace
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api]
---

## User value

A project owner can update a Registry-installed plugin without silently
switching its Registry, trust key, selection channel, or canonical identity.

## Preconditions

- [ ] A project Marketplace source uses an explicitly configured Registry URL and signing public key.
- [ ] A plugin is installed from that Registry through the ordered package-source channel, with a newer version available under the same canonical identity.
- [ ] The configured Registry can be changed to serve a different signing key or canonical identity for negative checks; installed package files and the project Marketplace lock can be inspected.

## Steps

| # | Action | Expected |
|---|---|---|
| S-339.1 | As a project owner, request `POST /api/v1/marketplace/packages/update` with the installed plugin identity and `scope: project`, while the configured Registry URL, signing key, and ordered channel remain unchanged | The plugin updates to the newer version under the same canonical identity. Its project lock records the Registry URL, `ordered` source channel, and signing-key SHA-256 fingerprint, and those values remain unchanged after the update. |
| S-339.2 | Change the configured Registry URL or signing key, then repeat the update request; record outbound Registry requests, package files, and the project lock before and after | The request returns a catalogued configuration error identifying the recorded Registry trust source. Marketplace does not fall back to another source or request the replacement Registry; installed files and the lock remain unchanged. |
| S-339.3 | Keep the Registry URL and key, but move the same source out of the ordered package-source channel, then repeat the update request | The request returns a catalogued configuration error for the changed source channel. It does not update from another source, and installed files and the lock remain unchanged. |
| S-339.4 | Keep the configured Registry URL, key, and ordered channel, but make the Registry resolve the installed artifact to a different canonical plugin identity; repeat the update request | The request returns a catalogued identity error before replacing the plugin. The installed files, canonical lock key, version, and Registry provenance remain unchanged. |

## Source

Marketplace updates must remain pinned to the Registry origin, selection
channel, signing key, and canonical identity recorded when the plugin was
installed. A trust-source change requires an explicit reinstall; an update
must not silently adopt it or fall back to a different package source.

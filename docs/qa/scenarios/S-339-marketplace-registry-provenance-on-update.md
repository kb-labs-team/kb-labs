---
id: S-339
title: Marketplace — preserve Registry trust when updating an adapter
persona: platform-owner
area: marketplace
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api]
---

## User value

A platform owner can update a Registry-installed adapter without silently
switching its Registry, trust key, selection channel, or canonical identity.

## Preconditions

- [ ] A platform Registry source with a signing public key is explicitly configured.
- [ ] A public adapter is installed from that Registry through the Registry catalog, with a newer version available under the same canonical identity.
- [ ] The Registry can be changed to serve a different signing key or canonical identity for a negative check; installed package files and the platform Marketplace lock can be inspected.

## Steps

| # | Action | Expected |
|---|---|---|
| S-339.1 | As a platform administrator, request `POST /api/v1/marketplace/packages/update` with the installed canonical adapter identity and `scope: platform`, while the configured Registry URL, signing key, and catalog channel remain unchanged | The adapter updates to the newer version under the same canonical identity. Its platform lock records the Registry URL, `catalog` source channel, and signing-key SHA-256 fingerprint, and those values remain unchanged after the update. |
| S-339.2 | Change the configured Registry URL or signing key, then repeat the update request; record outbound Registry requests, the package files, and the platform lock before and after | The request returns a catalogued configuration error identifying the recorded Registry trust source. Marketplace does not fall back to another source or request the replacement Registry; installed files and the lock remain unchanged. |
| S-339.3 | Keep the Registry URL and key but move the same source from the catalog channel to the ordered package-source channel, then repeat the update request | The request returns a catalogued configuration error for the changed source channel. It does not update from the ordered source, and installed files and the lock remain unchanged. |
| S-339.4 | Keep the configured Registry URL, key, and catalog channel, but make the Registry resolve the installed artifact to a different canonical adapter identity; repeat the update request | The request returns a catalogued identity error before replacing the adapter. The installed files, canonical lock key, version, and Registry provenance remain unchanged. |

## Source

Marketplace updates must remain pinned to the Registry origin, selection
channel, signing key, and canonical identity recorded when the adapter was
installed. A trust-source change requires an explicit reinstall; an update
must not silently adopt it or fall back to a different package source.

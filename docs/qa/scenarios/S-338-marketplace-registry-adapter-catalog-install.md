---
id: S-338
title: Marketplace — browse Registry adapters and install one for the platform
persona: platform-owner
area: marketplace
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api]
---

## User value

A platform owner can find a public adapter in the configured Marketplace Registry
and install its exact package into the platform without changing the active
adapter binding.

## Preconditions

- [ ] The platform has an explicitly configured Registry Marketplace source with its signing public key.
- [ ] The Registry contains one public adapter and one public plugin; a private package is available to verify visibility.
- [ ] In secured mode, an administrator has `platform-settings:write` and a member does not.

## Steps

| # | Action | Expected |
|---|---|---|
| S-338.1 | Request `GET /api/v1/marketplace/registry/catalog/packages?q=adapter` through Gateway | The response lists only packages visible to the caller. Each adapter row includes its Registry handle/name, exact version, and `primaryKind: adapter`; catalog reads do not send a Registry install credential. |
| S-338.2 | Request `GET /api/v1/marketplace/registry/catalog/packages/<handle>/<name>` for the public adapter | The response returns public Registry metadata, canonical identity from each version's published metadata, and exact versions for that adapter. A private package's metadata is not returned to an ungranted caller. |
| S-338.3 | In the disposable installed Marketplace E2E platform, publish a public adapter to its configured local Registry from a separate Registry publisher identity; as the platform administrator, browse the catalog and post `{"spec":"<canonical-identity>@<exact-version>"}` to `/api/v1/marketplace/packages/adapters/install` through Gateway. Read the Marketplace installation record, the platform's sealed candidate artifact listing, a distinct disposable project's Marketplace list, and `/api/v1/platform/config` before and after the install. | Gateway returns the published package and its exact version with `primaryKind: adapter` and canonical identity metadata. The install response identifies that exact Registry version, canonical adapter identity, and platform scope, with source, version, and integrity provenance. The adapter package is a Marketplace artifact and does not become a member of the sealed platform candidate or platform release package graph; this case does not prescribe its physical installation location. The separate project list does not contain it, and platform `adapters` and `adapterOptions` equal their pre-install values. |
| S-338.4 | Submit the public Registry plugin identity to the adapter install endpoint | The operation returns HTTP 422 with `KB_MARKETPLACE_PACKAGE_INVALID`; it does not install the package or change either lock. |
| S-338.5 | As a member without `platform-settings:write`, submit the adapter install and platform-scope install, uninstall, enable, disable, update, link, and unlink requests | Each request returns HTTP 403 with `KB_AUTH_FORBIDDEN`; neither package inventory nor lock changes. No generic platform mutation route bypasses the permission check. |
| S-338.6 | Use a platform whose Marketplace source list contains npm only, request catalog status, then attempt an adapter install | Catalog status reports `trustedInstallAvailable: false`; adapter installation fails with a catalogued configuration error before any Registry or package-manager request. The fresh-install source order remains unchanged. |
| S-338.7 | Install a Registry adapter whose package.json name differs from its canonical `meta.identity`, with an adapter manifest whose ID matches that canonical identity | The install succeeds using the Registry canonical identity; the platform lock key and result ID match the adapter manifest ID, while the installed artifact retains its package name. |
| S-338.8 | Attempt an adapter install with a Registry artifact whose adapter manifest ID differs from `meta.identity` | Installation returns a catalogued invalid-package error and leaves any previously installed package and platform lock unchanged. |
| S-338.9 | Through the secured Gateway, request `GET /api/v1/registry/packages?q=adapter` and `GET /api/v1/registry/packages/<handle>/<name>` without a Gateway session or Registry install credential, then attempt `POST /api/v1/registry/packages/<handle>/<name>/publish` without authorization | The public catalog list and package detail return only public package metadata. The write request returns HTTP 401 with `KB_AUTH_REQUIRED` and is not forwarded to the Registry. |

## Source

Public package visibility and metadata are owned by the Marketplace Registry.
Marketplace verifies the selected Registry artifact and adapter manifest before
recording it in the platform lock. Installing an adapter does not select or
configure that adapter; platform bindings remain an explicit configuration
operation.

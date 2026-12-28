---
id: S-434
title: Marketplace — multi-registry sources, publisher trust tiers, extensible kinds, verified languages, and safe media
persona: team-admin
area: marketplace
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## Goal

Support the official KB Labs Registry alongside named Corporate Registries with key-bound provenance and trust tiers, keep the catalog kind registry extensible beyond plugins and adapters, display verified languages and CSP-safe icons/screenshots from contract metadata, and provide an accurate `Updates (N)` view across scopes and adapters.

## Prerequisites

- [ ] Official KB Labs Registry fixture with Ed25519 key A and a Corporate Registry fixture (`Acme Registry`) with Ed25519 key B.
- [ ] Sample packages carrying verified `en`/`ru` translations (`ADR-0062`), custom SVG/PNG icons, and `display.screenshots` metadata.
- [ ] Outdated entries present in project plugins, platform plugins, and platform adapters.

## Steps

| # | Action | Expected |
|---|---|---|
| S-434.1 | As Platform Admin, open **Marketplace → Sources & Trust** (and run `kb marketplace sources list`, `add <url> --name acme`, `remove acme`), then search across both configured registries | Ordered sources persist with verified public signing keys. Results retain full `(canonicalId, kind, source, version)` provenance and never silently substitute a package from a different source when one registry fails or lacks the requested artifact. |
| S-434.2 | Inspect Discover cards and detail views for (a) an official package signed by key A, (b) a corporate package signed by key B, (c) a community registry package, (d) a local package claiming the `@kb-labs/*` scope without key A, and (e) an admin-trusted local package | Badges strictly reflect key verification: `Official` (`KB Labs Team`) requires verified key A (never `@kb-labs` prefix alone); `Verified Org` (`Acme`) requires key B; `Community` shows publisher with verified integrity; the spoofed local `@kb-labs/*` package displays `Untrusted`; and admin-approved local packages display `Trusted (local)` and never masquerade as `Official`. |
| S-434.3 | Inspect the entity kind registry in Studio filters, detail routing, and CLI `--kind` today (`plugin`, `adapter`) and register a contract-backed extension kind fixture (`workflow` / `skill` / `connector` / `template`) | Unsupported/empty future kinds are omitted from the UI without clutter. Adding a registered kind descriptor makes it selectable across Marketplace filters, `PackageDetailPage` routing, and CLI `--kind` without rewriting shell layout. |
| S-434.4 | Open a package detail with verified `en`/`ru` translations, custom SVG icon, and `display.screenshots` under strict CSP (`img-src 'self' data: blob:`), then open **Marketplace → Updates (N)** | Right inspector lists official languages strictly from verified translation bundles (`ADR-0062`, marking fallback when current locale is missing). Custom icons, untrusted SVGs, and screenshots render via CSP-safe static delivery with lightbox zoom and zero inline JS execution. `Updates (N)` displays exact counts and actionable updates across project plugins, platform plugins, and platform adapters. Clicking **Update** on a platform plugin immediately shows in-progress feedback (loading/disabled button + loading toast), blocks duplicate submissions, displays explicit success/error feedback, and refreshes inventory, updates count, and Studio registry queries without requiring a tab refocus. |

## Pass criteria

Multiple registries coexist with key-bound provenance and honest trust badges, future package kinds plug into one registry without layout churn, languages and media satisfy `ADR-0062` and strict CSP, and `Updates (N)` reflects all three installed scopes accurately.

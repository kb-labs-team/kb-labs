---
id: S-410
title: Studio — share an installed plugin or adapter in two clicks with a sanitized spec
persona: developer
area: plugins
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, cli]
---

## Goal

From an installed package detail page in Studio, a developer opens the Share modal in one click to copy a ready-to-run CLI install command, review declared permissions and capabilities before recommending the package, and copy a sanitized JSON share spec that never leaks tokens, secrets, `.env` values, or local host filesystem paths.

## Prerequisites

- [ ] At least one plugin (with optional version, `manifest.permissions`, and `manifest` capabilities) or adapter is installed and accessible at `/marketplace/installed/:kind/:packageId`.
- [ ] Clipboard API (`navigator.clipboard.writeText`) is available in the browser context for one-click copy actions.

## Steps

| # | Action | Expected |
|---|---|---|
| S-410.1 | Open an installed package detail page and click the **Share** button in the header actions (repeat for a package without a version) | The Share modal opens and shows a one-click copyable CLI install command (`kb marketplace install <packageId>@<version>`, or `kb marketplace install <packageId>` when version is absent). Clicking **Copy command** writes that exact command to the clipboard. |
| S-410.2 | Inspect the permissions and capabilities section inside the Share modal for a package with declared manifest permissions and for a package with none | Declared manifest permissions are listed as readable labels (for example, `fs.read: ./src`, `network.fetch: api.github.com`) alongside declared capability tags when present. When no extra permissions are declared, the modal shows a calm honest empty note (`No extra permissions declared.`) instead of hiding the section or guessing. |
| S-410.3 | Inspect and copy the JSON share spec from the Share modal (including packages whose metadata contains `pluginRoot`, `integrity`, `configHints`, tokens, `.env` entries, or absolute host paths) | The modal displays and copies valid JSON with only the allowlisted fields `schema: "kb.share-package/1"`, `id`, optional `version`, `kind`, `scope`, and `capabilities`. Tokens, secrets, `.env` values, and absolute host filesystem paths (for example `/Users/...`, `/home/...`, `/marketplace/...`, `C:\...`, `file://...`) are strictly omitted. |

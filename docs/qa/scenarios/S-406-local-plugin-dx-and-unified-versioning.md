---
id: S-406
title: Marketplace — install/link local plugins ergonomically and surface unified version and digest
persona: plugin-author
area: marketplace
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli, api, studio]
---

## Goal

A plugin author or operator running KB Labs in `local` topology can install a local plugin directory or `.tgz` tarball directly without spinning up a temporary npm registry, iterate cleanly with `--replace` or `--external` live linking, and see one consistent package version, source label, and short integrity digest across CLI, health snapshots, and Studio.

## Prerequisites

- [ ] Running KB Labs platform host configured with `platform.deployment.topology: "local"` (or default local topology).
- [ ] A valid local plugin directory or packed `.tgz` archive whose `package.json` declares `name`, `version` (e.g. `2.121.0`), and `kb.manifest` pointing to a built `kb.plugin/3` manifest (which may still carry a placeholder `version` such as `0.1.0`).
- [ ] Separate non-local topology test fixture (`platform.deployment.topology: "container"` or `"cloud"`) verifying fail-closed refusal of external/local filesystem paths.

## Steps

| # | Action | Expected |
|---|---|---|
| S-406.1 | In `local` topology, run `kb marketplace install <local-path-or-tgz> --scope platform --json` (or `--scope project`) | The package is packed/validated and installed into the local managed store without an external npm registry. Lock entry records `source: "local"`, `enabled: true`, and result returns the real `package.json` version and `signatureStatus: "not-applicable"`. |
| S-406.2 | Rebuild the local plugin at the same version and rerun `kb marketplace install <local-path-or-tgz> --replace --scope <scope> --json`; separately test installing a local path over an existing `marketplace`-sourced entry without `--replace`, and test installing a local path in a non-local topology | Reinstalling a `local` entry (or passing `--replace`) succeeds without `INTEGRITY_MISMATCH` and refreshes the manifest cache. Replacing a `marketplace` pin without `--replace` fails closed with an actionable hint naming `--replace`, preserving published-version immutability. Non-local topologies fail closed with `KB_RUNTIME_INPUT_INVALID`. |
| S-406.3 | Run `kb marketplace link <abs-or-external-path> --external --scope platform --json` in `local` topology; separately run `--link <abs-or-external-path>` without `--external`, and run `--external` in a non-local topology | With `--external` in `local` topology, the plugin is live-linked at its absolute path without copying. Without `--external`, paths outside the selected scope root remain rejected (`outside ... root` / relative-path validation error). In non-local topologies, `--external` fails closed. |
| S-406.4 | Run `kb marketplace list --scope platform` (and `--json`) and `kb health --json` with both `local` and `marketplace` plugins installed whose `manifest.json` has `0.1.0` while `package.json` has `2.121.0` | Discovery unifies the runtime version to `package.json` (`2.121.0`), so `kb marketplace list`, `GET /packages`, and `kb health --json` all report `2.121.0`, consistent `source` (`local` or `marketplace`), and a short integrity digest when available. |
| S-406.5 | Open Studio **Marketplace → Installed** with a local plugin and a marketplace plugin installed, then open a package detail page | Both Installed rows render identically structured metadata (`v<version>`, scope label `Platform` / `Project`, and source label `Local` / `Marketplace` / `npm` / `Registry`) without noisy inline hashes; the short integrity digest (`sha256:…` / `sha512:…`) with full integrity in its tooltip is shown on the package detail inspector. |

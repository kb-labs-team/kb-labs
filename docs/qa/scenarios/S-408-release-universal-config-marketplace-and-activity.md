---
id: S-408
title: Universal release config, CompatibilityMatrix PR attribution, Marketplace Registry delivery, domain Activity events, and unified workflows
persona: platform-release-engineer
area: release
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, agent]
---

## Goal

Keep `@kb-labs/release` reusable for any repository while cleanly supporting
KB Labs' platform and independent Marketplace plugin/adapter releases:

- Move repository, control-plane, target, and branding defaults into optional
  `release` configuration fields with backwards-compatible defaults.
- Classify every `CompatibilityMatrix` as `compatible` or `breaking-migration`
  and render Release PR bodies/changelogs with `@kb-labs/release` attribution.
- Deliver independent `--target plugin:<id>` and `--target adapter:<id>`
  releases directly to the KB Labs Marketplace Registry (with optional Ed25519
  payload signing and CompatibilityMatrix gating) without touching
  `release-index.json`, while platform releases continue flowing through the
  candidate bundle path.
- Emit only high-level domain Activity events (`release.planned`,
  `release.delivered`, `release.promoted`, `release.smoke.completed`,
  `release.rolled_back`) on a best-effort basis so an absent or degraded
  activity adapter never fails a release.
- Orchestrate platform and independent package releases via
  `.kb/workflows/release-platform.yml` and `.kb/workflows/release-package.yml`
  using `@kb-labs/release`, `@kb-labs/github`, and `builtin:approval`.

## Prerequisites

- [ ] `@kb-labs/release` is built and installed in the workspace.
- [ ] For Marketplace Registry publishing, `KB_REGISTRY_URL` and
      `KB_REGISTRY_TOKEN` (and optionally `KB_REGISTRY_SIGNING_KEY` for Ed25519
      signing) are configured in the environment or passed via flags.
- [ ] For unified workflow orchestration, `@kb-labs/github` provides
      `create-branch`, `create-pr`, `enable-auto-merge`, `create-tag`,
      `dispatch-workflow`, and `publish-release` actions.

## Steps

| # | Action | Expected |
|---|---|---|
| S-408.1 | Configure custom `release.repository`, `release.controlPlane`, `release.targets`, and `release.branding` (or leave them unset for backwards-compatible defaults) and resolve release settings & changelog footer | Configured values override defaults cleanly; unset configs fall back to existing KB Labs defaults (`kb-labs-team/kb-labs`, `@kb-labs/cli-bin`, `@kb-labs/release` footer attribution). |
| S-408.2 | Build a `CompatibilityMatrix` with zero breaking targets and with at least one breaking target, then render the compatibility markdown and Release PR body (including optional `trainId`, `commit`, `planSha256`, `changelogSha256`, `workflowName`) | Non-breaking matrices classify as `compatible` (`upgradeClass: 'drop-in'` preserved); matrices with any breaking target classify as `breaking-migration` (`upgradeClass: 'breaking-migration'`). Both Markdown changelog and Release PR body render the classification, provenance metadata when supplied, and configurable KB Labs / `@kb-labs/release` attribution (`https://kblabs.ru` default). |
| S-408.3 | Invoke `publishToMarketplaceRegistry()` or `kb release artifact publish --target plugin:<id>` / `--target adapter:<id>` against a mocked Marketplace Registry HTTP API — first with an `incompatible` matrix entry or unconfirmed `breaking-migration`, then with a valid matrix and optional Ed25519 signing key | Incompatible entries and unconfirmed breaking migrations fail closed before any HTTP request is made. Valid releases `POST /api/v1/packages/publish` with tarball, metadata, bearer token, author handle, and optional Ed25519 signature headers, without modifying `release-index.json` or calling npm. |
| S-408.4 | Emit release domain Activity events during plan, deliver, promote, smoke, and rollback — including when `useActivity()` is absent, throws, or `publishEvent()` rejects | Emits only the 5 high-level events (`release.planned`, `release.delivered`, `release.promoted`, `release.smoke.completed`, `release.rolled_back`). Missing or failing activity adapters are caught and logged as warnings; release operations never fail because of Activity emission. |
| S-408.5 | Inspect `.kb/workflows/release-platform.yml`, `.kb/workflows/release-package.yml`, and `.github/workflows/publish-platform-images.yml` | Both workflows validate cleanly as YAML, compose `@kb-labs/release`, `@kb-labs/github` actions, and `builtin:approval`, and leave existing `release-prepare-rc.yml` and `.kb/workflows/scripts/*.test.mjs` intact. `.kb/workflows/release-platform.yml` runs `release train plan`, `release train changelog show`, `release train dry run`, renders branded `prBody` via `renderReleasePrBody`, labels Release PRs `automated-release`, executes `release train run --executor github` after native `builtin:approval` (Activity Center), gates Release PR/tag/GitHub Release steps to `channel == 'stable'`, supports optional post-build candidate promotion via `release versions publish --target canary|stable` + `release train resume run` + `release versions update`, and `.github/workflows/publish-platform-images.yml` stamps `org.opencontainers.image.vendor`, `org.opencontainers.image.url`, and `io.kblabs.release.*` OCI labels. |

## Pass criteria

- Existing `CompatibilityMatrix.upgradeClass` (`drop-in` | `breaking-migration`)
  remains intact so Studio and existing train tests pass without modification.
- Independent `plugin:<id>` and `adapter:<id>` releases publish only to the
  Marketplace Registry; built-in plugins/adapters continue flowing in platform
  releases.
- `kb-create` `release-index.json` contract (ADR-0045) is preserved unchanged.
- All new unit tests and existing `@kb-labs/release` and
  `.kb/workflows/scripts/*.test.mjs` suites pass.

## Dependencies

- Builds on [S-375](S-375-platform-and-marketplace-release-boundaries.md),
  [S-396](S-396-unified-release-train-and-plugin-ux.md), and
  [S-407](S-407-release-control-plane-versions-and-ci-dispatch.md).

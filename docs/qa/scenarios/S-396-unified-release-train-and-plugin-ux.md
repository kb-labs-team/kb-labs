---
id: S-396
title: Unified Release Train orchestrates four tracks while keeping Marketplace independent
persona: platform-release-engineer
area: release
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, studio, api, agent]
---

## Goal

Coordinate a single release train across platform, container images, macOS native
Studio, and changed-only Marketplace artifacts with one immutable identity,
deterministic release notes, non-publishing dry-run rehearsal, whole-batch
Registry safety checks, and human-approved execution across CLI, REST, MCP, and
Studio — while preserving independent Marketplace ownership from
[S-375](S-375-platform-and-marketplace-release-boundaries.md).

## Prerequisites

- [ ] A clean release checkout with `release-train` orchestration, existing
      platform/image/native workflows, and the independent Marketplace release
      workflow available.
- [ ] A prior successful channel release exists (or empty baseline fingerprints
      are explicitly supplied) for changed-only Marketplace selection and
      changelog git-range resolution.
- [ ] An isolated KB Labs Marketplace Registry is available for live and
      preflight verification; dry-run rehearsal requires no production
      credentials.

## Steps

| # | Action | Expected |
|---|---|---|
| S-396.1 | Generate a unified four-track release plan for `canary` or `stable` targeting an immutable full commit SHA covering `platform`, 8 GHCR `images`, macOS `native` Studio, and changed-only `marketplace` packages | The plan freezes one `trainId`, `commit`, `channel`, `version`, and `planSha256`. Marketplace change selection compares deterministic pre-injection package inputs (package files, manifest without train-injected version, relevant dependency closure, packaging config, and lockfile resolutions) against prior channel fingerprints. Unchanged Marketplace packages are reused with exact version/source/SHA-256/SRI and are not republished; an empty selection skips Marketplace publication cleanly with `zeroPublish: true`. Platform candidates never build, pack, publish, or promote Marketplace artifacts (preserving S-375). |
| S-396.2 | Generate the release changelog for the frozen plan between the previous successful channel SHA and the target SHA, combine commit/SemVer breaking-change auto-detection with explicit breaking/non-breaking overrides, optionally apply reviewed edits, and freeze the result | Changelog output is deterministic (LLM enhancement optional with deterministic fallback), grouped by artifact and package in both Markdown and JSON, and produces a frozen `changelogSha256` recorded in the `kb.release-train/1` manifest and embedded verbatim in `release-index.json.releaseNotes`. Explicit breaking/non-breaking declarations always override commit/SemVer auto-detection per target (`source: "explicit"` vs `"commit"` / `"semver"`). The manifest embeds the automatic machine-readable `compatibilityMatrix` (`upgradeClass: "drop-in" | "breaking-migration"` and per-target `status: "compatible" | "requires-update" | "incompatible"`) alongside a matching Markdown table in release notes. |
| S-396.3 | Execute a full four-track dry-run rehearsal for the frozen plan with zero production credentials | Rehearsal exercises planning, gates, packing, candidate verification, 8-image local OCI builds with preview manifest generation, macOS native build, changelog generation, and aggregate verification with `dry_run: true`, `push_images: false`, `upload_release: false`, and `deliver_canary: false`. It produces a valid `kb.release-train/1` manifest and evidence bundle with zero Git mutations, publications, channel transitions, or GitHub Releases. |
| S-396.4 | Run whole-batch Marketplace Registry preflight and publication for a selected batch (including an identical already-published version, a conflicting same-version/different-bytes tarball, and a packed tarball whose `package.json` identity/version disagrees with the plan), then resume an interrupted train and trigger rollback after a simulated partial failure | Packed tarball `name` and `version` are read directly from the `.tgz` archive and rejected on mismatch before attestation. Whole-batch Registry preflight checks every package before any write: identical bytes are reused without republishing, while any same-version/different-bytes conflict aborts the entire batch before publishing ANY package. Resuming a partially completed train is idempotent and skips already-verified immutable artifacts. On partial failure, the platform binary pointer stays unchanged (it always advances last), published immutable versions are never deleted or overwritten, and compensation records a separate `kb.release-train-rollback/1` receipt. |
| S-396.5 | Drive the same train operations via CLI (`kb release train plan`, `kb release train changelog show`, `kb release train dry run`, `kb release train run`, `kb release train status`, `kb release train resume run`, `kb release train rollback`), MCP (`release_train_*`), REST (`/v1/plugins/release/trains/*`), and the Studio 3-step stepper (`Plan → Verify → Approve & Ship`) as both an agent API token and a human operator | All interfaces share the same typed contracts, explicit breaking/non-breaking declaration controls (CLI flags, MCP/REST fields, Studio toggles with explicit override winning over auto-detection and previewing the generated compatibility matrix), and persisted `trainId` (surviving browser refresh). Agents may plan, generate/inspect changelogs, dry-run rehearse, and monitor status, while mutating actions (`run`, `resume`, `rollback`, promotion) require explicit human approval bound to `planSha256`, `commit`, `channel`, versions, and target. Any material change invalidates prior approval. Publishing credentials stay exclusively in protected execution jobs. |
| S-396.6 | Run the CLI release train planning and validation contract (`kb release train --help`, `kb release train plan --channel canary --version 0.1.0-canary.1 --json`, non-prerelease canary guard `kb release train plan --channel canary --version 1.0.0 --json`, and `kb release train status --plan train-does-not-exist --json`) against an isolated repository with `@kb-labs/release` installed | Help lists `plan`, `status`, and `rollback`. Canary plan generation succeeds with `planSha256`, `canary`, and `0.1.0-canary.1`. Non-prerelease canary versions fail closed with `TRAIN_CANARY_REQUIRES_PRERELEASE`. Inspecting an unknown train ID returns a structured `"error"` payload without leaking secrets. |
| S-396.7 | Open Studio Releases (`/p/release`) and navigate through `/p/release/prepare`, legacy `?tab=prepare` redirect, `/p/release/reliability`, and `/p/release/settings`; inspect the 3-step stepper (`Plan → Verify → Approve & Ship`), Verify and Ship empty-state guards, and legacy single-package flow toggle | All routes load cleanly with zero console/page errors and no `Plugin unavailable` banner; `?tab=prepare` redirects to `/p/release/prepare`. The 3-step stepper displays `Plan`, `Verify`, and `Approve & Ship`, Step 1 shows canary safety copy and disables `Back`/`Next` without a plan, `?trainStep=verify` renders `No release plan loaded`, `?trainStep=ship` renders `No active release` (both returning to Step 1), and the legacy single-package toggle switches to `?mode=legacy`. |

## Pass criteria

- One immutable `kb.release-train/1` manifest seals all four tracks by digest
  while preserving `release-index.json`, `platform-images.json`, and
  `studio-native-macos.json` as their respective contracts.
- Unchanged Marketplace packages produce zero publications across consecutive
  trains.
- Immutable-version conflicts and packed-identity mismatches fail closed before
  any Registry write or attestation.
- Rollbacks emit separate `kb.release-train-rollback/1` receipts without
  mutating sealed train manifests or deleting published versions.
- Breaking vs non-breaking declarations are explicit and overridable across
  CLI/MCP/REST/Studio, producing a validated `compatibilityMatrix` in
  `kb.release-train/1` and a matching Markdown table in release notes.
- S-375 independent Marketplace ownership remains intact.

## Dependencies

- [S-375](S-375-platform-and-marketplace-release-boundaries.md) defines the
  separate platform and Marketplace artifact and publication boundary.
- This case (`S-396`) is planned alongside Wave 8A contract hardening
  (`release: false` until orchestration, workflows, and Studio stepper
  acceptance pass).

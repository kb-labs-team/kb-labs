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
| S-396.5 | Drive the same train operations via CLI (`kb release train plan`, `kb release train changelog show`, `kb release train dry run`, `kb release train run`, `kb release train status`, `kb release train resume run`, `kb release train rollback`), MCP (`release_train_*`), REST (`/v1/plugins/release/trains/*`), and the Studio 6-step stepper (`Scope & channel → Artifact plan → Changelog → Rehearsal → Approval → Live execution`) as both an agent API token and a human operator | All interfaces share the same typed contracts, explicit breaking/non-breaking declaration controls (CLI flags, MCP/REST fields, Studio toggles with explicit override winning over auto-detection and previewing the generated compatibility matrix), and persisted `trainId` (surviving browser refresh). Agents may plan, generate/inspect changelogs, dry-run rehearse, and monitor status, while mutating actions (`run`, `resume`, `rollback`, promotion) require explicit human approval bound to `planSha256`, `commit`, `channel`, versions, and target. Any material change invalidates prior approval. Publishing credentials stay exclusively in protected execution jobs. |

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

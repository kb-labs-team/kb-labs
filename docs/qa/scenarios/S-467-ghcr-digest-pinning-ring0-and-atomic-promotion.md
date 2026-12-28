---
id: S-467
title: GHCR digest conflict rejection, pinned Compose manifests, Ring 0 black-box gate, and 2-phase atomic promotion with fast pointer rollback
persona: platform-release-engineer
area: release
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Prevent silent mutation of immutable GHCR image tags, enforce digest-pinned `image@sha256:...` Compose manifests across all 8 platform services, gate releases through a clean Ring 0 black-box acceptance harness (with `< 10s` offline rollback), and perform 2-phase atomic promotion across all 4 public pointers (`binaries`, `npm`, `api`, `ghcr`) with automatic rollback and `< 2 min` standalone reversible pointer rollback — without adding new GitHub Secrets or Variables.

## Prerequisites

- A verified 8-service `platform-images.json` manifest matching `IMAGE_NAMES` (`kb-state-daemon`, `kb-gateway`, `kb-marketplace`, `kb-rest-api`, `kb-studio`, `kb-workflow`, `kb-mcp`, `kb-marketplace-registry`).
- Existing repository authentication (`GITHUB_TOKEN`, `RELEASE_INDEX_SIGNING_KEY`, `KB_CREATE_RELEASE_INDEX_PUBLIC_KEY`) with zero additional secrets or variables required for guard/gate workflows.

## Steps

| # | Action | Expected |
|---|---|---|
| S-467.1 | Run `ghcr-digest-guard.mjs` (`checkTagDigestGuard` / `checkBatchTagDigestGuard`) against an immutable GHCR version tag when the tag is absent, matches the expected `sha256:...` digest, conflicts with a different digest, or receives `:latest` / malformed digest / registry inspection error. | Absent tag is allowed. Identical `sha256:...` digest passes idempotently. Any digest mismatch fails closed with `GHCR_DIGEST_CONFLICT` before any overwrite. Unpinned tags, `:latest`, malformed digests, and non-404 registry inspection errors fail closed without assuming absence. |
| S-467.2 | Render and validate a release Compose override manifest from `platform-images.json` via `ghcr-digest-guard.mjs` (`renderPinnedComposeOverride` / `validatePinnedComposeYaml`), keeping `infra/docker-compose.backend.yml` untouched. | All 8 canonical platform services are rendered deterministically in `IMAGE_NAMES` order pinned strictly to `ghcr.io/kb-labs-team/<service>@sha256:<64-hex>`. Validation rejects unpinned tags, `:latest`, `${...}` placeholders, missing/extra/duplicate services, wrong registry prefixes, and malformed digests. |
| S-467.3 | Run the Ring 0 black-box acceptance gate (`ring0-blackbox-gate.mjs` / `release-ring0-gate.yml`) with clean isolated `HOME`, empty `pnpm` store, and scrubbed `KB_CREATE_*` env vars across CLI lifecycle (`install.sh` → first login → `marketplace install` → `local link` → bare `kb-create update` from N-1 → offline `rollback` → `update`) and pinned Compose boot/first-login health check. | Every `KB_CREATE_*` environment variable is removed and listed in `scrubbedEnvKeys`. All lifecycle steps execute in strict order, Compose images are validated as digest-pinned before boot, Compose teardown always runs in `finally`, offline rollback asserts elapsed `< 10_000 ms` (failing with `RING0_ROLLBACK_SLA_EXCEEDED` otherwise), and dry-run reports `status: 'dry-run'` with `passed: false` (never falsely claiming pass). |
| S-467.4 | Run Phase 1 pre-flight and Phase 2 promotion via `atomic-promote-pointers.mjs` (`promoteAtomically` / `release-promote-rollback.yml`) across all 4 pointers (`binaries`, `npm`, `api`, `ghcr`) for both a matching candidate and a mismatched Phase 1 target. | Phase 1 verifies all 4 immutable targets exist and match expected version, release tag, index digest, and 8-image digest map, and persists the `kb.release-pointer-snapshot/1` pre-mutation snapshot before any mutation. Any Phase 1 mismatch aborts with `status: 'aborted-preflight'`, `mutated: false`, and zero pointer writes. On happy path, Phase 2 updates pointers in order (`npm` → `ghcr` → `api` → `binaries`, advancing binary pointer last), verifies 4-way parity, and returns `status: 'promoted'`. |
| S-467.5 | Simulate a Phase 2 pointer update failure or post-promotion 4-way parity mismatch, and also simulate a rollback failure during automatic recovery. | On Phase 2 update failure or parity mismatch, promotion automatically reverts all 4 pointers using the captured pre-mutation snapshot and verifies restored 4-way parity. If automatic recovery restores parity, it reports `status: 'rolled-back'` with `promoted: false` (never claiming success). If any pointer fails to restore or parity fails, it reports `status: 'partial-failure-rollback-incomplete'` with explicit `failedPointers`, `restoredPointers`, and `snapshotPath` for operator recovery. |
| S-467.6 | Run standalone pointer rollback (`atomic-promote-pointers.mjs rollback`) from a captured `kb.release-pointer-snapshot/1` JSON (both within SLA and exceeding the `120_000 ms` SLA). | Rollback attempts to revert all 4 pointers in reverse order (`binaries` → `api` → `ghcr` → `npm`), verifies restored 4-way parity against `snapshot.previous`, emits a valid `kb.release-train-rollback/1` receipt with `retainedImmutableArtifacts: true`, enforces elapsed `< 120_000 ms` (`completed-sla-exceeded` when breached), and fails closed on partial/failed restoration. |

## Pass criteria

- Zero silent overwrites of immutable GHCR version tags with conflicting digests.
- Release Compose overrides pin all 8 platform services exclusively via `image@sha256:<64-hex>`.
- Ring 0 scrubs all `KB_CREATE_*` vars, validates pinned Compose before boot, and enforces `< 10_000 ms` offline rollback SLA.
- Atomic promotion aborts cleanly before mutation on any Phase 1 mismatch, advances `binaries` last, verifies 4-way parity, automatically rolls back on Phase 2 failure, and reports truthful partial state when rollback is incomplete.
- Standalone rollback enforces `< 120_000 ms` SLA and emits a valid `kb.release-train-rollback/1` receipt.
- No new GitHub Secrets or Variables are added.

## Dependencies

- [S-396](S-396-unified-release-train-and-plugin-ux.md) defines the unified release train manifest and `kb.release-train-rollback/1` contract.
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md) governs case-first TDD.

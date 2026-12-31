---
id: S-469
title: Authenticated candidate delivery, Git CAS channel promotion, and forward-only rollback
persona: release-operator
area: release
priority: P0
status: active
release: true
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Guarantee that release candidates are described by an authenticated `candidate-manifest.json` bound to exact bundle bytes, promoted atomically onto `release-pointers/<channel>` using Git CAS (`--force-with-lease`) with serialized per-channel concurrency, reconciled cleanly to the non-authoritative legacy `binaries-<channel>/channel.json` mirror, rolled back forward-only (`sequence + 1`) without history resets, and gated by the strict 4-state signing truth table (`Set+Set`, fail-closed half-configured states, and explicit frozen v2 compat when both keys are unset).

## Prerequisites

- Candidate bundle and `candidate-manifest.json` produced by the release build pipeline.
- Release promotion workflow configured with per-channel concurrency (`release-promote-${{ inputs.channel }}`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-469.1 | Build and verify `candidate-manifest.json` (+ detached `.sig` when signing keys are configured) against the downloaded candidate bundle, then tamper with manifest fields or bundle bytes | Valid manifests cryptographically bind `candidateId`, `commitSha`, `version`, `channel`, `repository`, `workflowRunId`, `workflowRunAttempt`, `artifactId`, `artifactSize`, `bundleDigest`, `extractedManifestDigest`, and `planSha256`. Any tampered manifest field, invalid signature, or mismatched bundle byte digest fails closed before publication. |
| S-469.2 | Dispatch candidate delivery for an opaque `candidate-cand-*` tag on `stable` and `canary` | Delivery resolves `channel` and `version` strictly from the authenticated manifest (never parsing opaque tag names) and runs the pre-promotion candidate smoke test. |
| S-469.3 | Fail the pre-promotion candidate smoke test on a candidate | Both `release-pointers/<channel>` and the legacy `binaries-<channel>/channel.json` compatibility mirror remain unchanged. |
| S-469.4 | Execute concurrent or out-of-order promotion attempts against `release-pointers/<channel>` | Promotions serialize through `concurrency.group: release-promote-<channel>` and atomic Git CAS (`git push --force-with-lease=refs/heads/release-pointers/<channel>:<expectedParentSha>`). Monotonic `sequence` and SemVer checks reject stale/replayed promotions, and the serialized legacy mirror reconciler always reads the current HEAD of `release-pointers/<channel>`. |
| S-469.5 | Read back the promoted pointer and execute the post-promotion public-channel zero-override consumer smoke | Readback matches the promoted `channel.v3.json` (in signed v3 mode) or frozen v2 `binaries-<channel>/channel.json` (in explicit `Unset+Unset` frozen v2 compat mode), confirming ordinary consumers resolve the new candidate with zero manual overrides. |
| S-469.6 | Trigger rollback after a failed post-promotion smoke against `failedHeadSha`, and test all 4 signing-gate combinations (`Set+Set`, `Unset+Set`, `Set+Unset`, `Unset+Unset`) | Forward-only rollback never resets the pointer branch backwards; it emits a new pointer commit with `sequence = failedSequence + 1` and `previousPointerCommit = failedHeadSha`, pushed via Git CAS against `failedHeadSha`. Half-configured signing keys (`Unset+Set` or `Set+Unset`) fail closed (exit `1`). `Set+Set` enforces full signed v3 mode. `Unset+Unset` enters explicit frozen v2 compat mode with `::warning::` + `GITHUB_STEP_SUMMARY` notice and emits zero unsigned/forged `channel.v3.json` or `.sig` files. |

## Pass criteria

- `candidate-manifest.json` binds exact bundle bytes and rejects tampering before publication.
- Opaque candidate tags resolve channel/version from manifest metadata only, and failed pre-promotion smoke leaves both `release-pointers/<channel>` and legacy `binaries-<channel>/channel.json` untouched.
- Concurrent promotions serialize cleanly via Git CAS and per-channel concurrency, and rollbacks are strictly forward-only (`sequence + 1`).
- The 4-state signing gate fails closed on half-configured keys, enforces full signed v3 mode on `Set+Set`, and safely delivers frozen v2 compat on `Unset+Unset`.

## Dependencies

- [S-468](S-468-zero-flag-update-and-restart-resilience.md) defines the client-side v3 pointer chain, sequence ledger, and bridge self-update contract.
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md) governs case-first TDD.

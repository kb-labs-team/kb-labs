---
id: S-377
title: Promote an isolated release candidate without rebuilding artifacts
persona: platform-release-engineer
area: release
priority: P0
status: planned
release: true
modes: [local]
surfaces: [cli, studio]
---

## Goal

A release operator validates a final-version platform candidate in isolation,
then promotes its exact tested artifacts to stable without rebuilding. Public
packages and production deployments remain unchanged until approval.

## Prerequisites

- [ ] A release checkout of the trunk commit, an isolated npm registry and
      candidate artifact storage, and disposable stable publication targets.
- [ ] Independent, trusted candidate identity and hosted workflow evidence,
      including the source commit, workflow run and attempt, candidate ID,
      artifact digests, release index digest and RC validation result.
- [ ] A test registry and artifact store can report publication bytes and
      detect any unexpected write to the public registry or stable channel.

## Steps

| # | Action | Expected |
|---|---|---|
| S-377.1 | Prepare an RC for a final platform version from a reviewed trunk commit using the release flow and inspect its identity and isolated outputs | The release plan records the final version, RC identity and exact source commit. A distinct RC tag identifies this candidate. Packages, binaries, index and image references are built once and stored as immutable candidate artifacts; no public final-version package, stable binary pointer or production deploy changes. |
| S-377.2 | Inspect `kb release status --flow platform --json` and Studio Release → Overview for the root scope before and after running candidate installation, update and release checks on the isolated target | When only a Git tag is available, both surfaces identify it as Git evidence only and show the tag, commit if known, and unknown validation and stable decision. After verification both surfaces show the same candidate identity, validation outcome and pending stable decision. The test records the exact tested artifact digests; installation and update resolve candidate packages through the isolated registry, with no external stable publication. |
| S-377.3 | Attempt promotion with a changed artifact or mismatched trusted candidate identity, workflow run, commit, RC tag, gate evidence or digest | Promotion fails before any stable publication or channel change, explains the mismatch, and leaves the previous stable release and production unchanged. Evidence supplied by the candidate itself is not treated as independent trust. |
| S-377.4 | Approve a verified RC for stable and compare all published tarball and binary bytes, index and OCI digests with the tested candidate | The exact tested bytes and OCI digests are published without rebuilding; the stable tag and pointers identify the approved candidate only after required verification. CLI and Studio report the same final state. |
| S-377.5 | Interrupt stable delivery after some artifacts are published, then retry using the same trusted candidate; separately attempt a retry with conflicting existing bytes | The identical retry safely finishes and verifies all artifacts before stable pointers advance. Conflicting bytes fail closed and are reported without overwriting existing artifacts or claiming a complete release. |
| S-377.6 | Reject a candidate, fix the source on trunk, and prepare another RC for the same final version | The new RC has a distinct identity and isolated artifacts; the rejected candidate and existing stable version are unchanged. A stable decision can reference only the specifically reviewed candidate. |
| S-377.7 | Select an approved stable manifest in Infra and deploy it against an isolated production-like host; inject activation failure | Infra verifies trusted release identity and exact image digests, updates only selected services, and checks user-visible health. On failure it restores the recorded previous image and configuration set and reports whether recovery succeeded; persistent data is not deleted. |
| S-377.8 | Build the OCI sidecar for the candidate source commit | Each supported image is stored as an OCI archive with its archive checksum and OCI digest. The sidecar identifies the same candidate, source commit, workflow run and bundle digest. A failed image build prevents sidecar upload. After verifying the downloaded archives, the RC receipt lists every checked image reference and archive SHA-256. A mismatch returns no receipt. This does not grant deployment approval or report readiness. |
| S-377.9 | Select the verified RC in Infra and deploy it to the isolated stage hostname, then inspect the HTTPS readiness result and deployed identity | Stage serves the selected candidate and reports its source commit and image digests. Its configuration, credentials and persistent data are separate from production. Failed verification or health checks leave production unchanged and restore the previous stage deployment when available. |
| S-377.10 | Interrupt the local RC download and run `release-prepare-rc` with the same version, number, commit and `sourceRun` set to the original GitHub run ID | The workflow verifies the selected run and its exact platform, Marketplace and OCI artifacts without dispatching another build. Invalid runs, mismatched identities and ambiguous artifacts fail without falling back to another run or overwriting an existing candidate. |

| S-377.11 | Promote a verified RC OCI sidecar to the isolated stage registry using the protected platform workflow | The workflow authenticates the successful candidate and smoke evidence before writing stage images. Each stage image has the exact tested OCI digest. Missing package grants or mismatched evidence fail without a promotion receipt. On first publication, only authenticated images with the repository source label may create stage packages, and the workflow verifies their repository links before issuing a receipt. Production and stable references remain unchanged. |

## Dependencies

- [S-375](S-375-platform-and-marketplace-release-boundaries.md) describes the
  existing platform and Marketplace candidate artifact boundaries.
- [S-034](S-034-platform-team-full-image-matrix-published.md) describes service
  image coverage.

## Evidence phases

Candidate confirmation requires the source and artifact identity checks in
S-377.1, isolated installation and update checks in S-377.2, rejection checks
in S-377.3, and verified OCI sidecar evidence in S-377.8. Each phase records
only the checks it actually executes. The CLI and Studio observations in
S-377.2 remain required for release acceptance.

Stable publication and recovery in S-377.4–S-377.5, rejection and subsequent
candidate preparation in S-377.6, and Infra activation and stage readiness in
S-377.7 and S-377.9 require evidence from their respective workflows. Recovery
of an interrupted local download in S-377.10 requires a completed candidate run.
These checks remain release requirements and cannot be inferred from a
successful candidate build.

---
id: S-407
title: Release Manager Control Plane syncs published versions and dispatches GitHub Actions
persona: platform-release-engineer
area: release
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli, studio, api, agent]
---

## Goal

Let platform release engineers and AI agents inspect published platform versions
and channel pointers (`stable`, `canary`, `rc`, `candidate`), track real GitHub
Actions release runs from a persistent plugin store, run public smoke checks,
and execute human-approved promotions or release trains directly from the
Release Manager plugin (`@kb-labs/release`) without manually piecing together
npm dist-tags, GitHub Releases, and workflow dispatches.

## Prerequisites

- [ ] `@kb-labs/release` is installed with access to the repository and
      optionally a `documentDatabase` adapter (falls back to
      `.kb/release/registry-cache.json` when invoked from standalone CLI mode).
- [ ] GitHub CLI (`gh`) is authenticated for dispatching and inspecting
      workflows on `kb-labs-team/kb-labs`.
- [ ] Existing release workflows (`release-build-candidate.yml`,
      `release-deliver-candidate.yml`, `release-train.yml`,
      `release-public-canary.yml`) exist on the target repository.

## Steps

| # | Action | Expected |
|---|---|---|
| S-407.1 | Sync published versions and channel pointers (`stable`, `canary`, `rc`, `candidate`) from npm dist-tags, GitHub Releases, and GitHub Actions runs via `POST /v1/plugins/release/versions/sync`, `kb release versions update`, or MCP `release_versions_sync`, then read them back via `GET /v1/plugins/release/versions`, `kb release versions list`, or MCP `release_versions_list` | Records are normalized and upserted into `release_published_versions`, `release_channel_pointers`, and `release_ci_runs` collections (or `.kb/release/registry-cache.json` in standalone CLI mode). Subsequent list calls return channel pointers (`stable`, `canary`), filterable version rows with artifact flags (`npm`, `binaries`, `images`, `native`) and CI/smoke links, without re-querying external APIs on every read. |
| S-407.2 | Execute a release train track via `createGitHubActionsTrackExecutors()` (live vs dry-run) and inspect tracked runs via `GET /v1/plugins/release/runs` or `kb release runs list` | In dry-run mode zero `gh workflow run` calls are emitted. In live mode the executor dispatches `workflow_dispatch` for the target workflow with allowlist-validated inputs (no shell interpolation, credential fields rejected), captures the resulting `runId` and `runUrl`, persists them to `release_ci_runs`, and returns structured execution actions. |
| S-407.3 | Request version promotion via `POST /v1/plugins/release/versions/:version/promote`, `kb release versions publish`, or MCP `release_version_promote` — first without valid approval or with raw credential fields, then with an explicit human approval payload | Missing/mismatched approval or raw credential fields fail closed with a typed error (`RELEASE_APPROVAL_REQUIRED`, `RELEASE_APPROVAL_INVALID`, or `TRAIN_CREDENTIALS_FORBIDDEN`). With valid approval, the handler dispatches `release-deliver-candidate.yml` (or configured promote workflow) and records the run in `release_ci_runs`. |
| S-407.4 | Trigger non-mutating public smoke verification via `POST /v1/plugins/release/versions/:version/smoke`, `kb release versions validate`, or MCP `release_version_smoke` for a published version | Dispatches `release-public-canary.yml` with the requested `platform_version` and optional `run_live_llm`, records the run in `release_ci_runs` as pending smoke, and returns the `runId` and `runUrl` without requiring human release approval or modifying channel pointers. |
| S-407.5 | Open the Studio Release Manager `Versions` tab (`VersionsTab.tsx` in `ReleasePage.tsx`) | Renders channel pointer summary cards (`Stable / latest`, `Canary`), a `Sync now` button, channel filter (`All`, `Stable`, `Canary`, `RC`, `Candidate`), the published versions table with artifacts/CI/smoke status and `Run Smoke` + approval-gated `Promote to Stable` modal actions, and a recent CI runs table — all localized in both `en` and `ru`. |

## Pass criteria

- `release_published_versions`, `release_channel_pointers`, and `release_ci_runs`
  persist synced registry state and survive restarts when backed by
  `documentDatabase` (and fall back cleanly to `.kb/release/registry-cache.json`
  when no DB adapter is configured).
- All `gh` invocations use `execFile` argument arrays with strict input
  validation and reject raw credential fields.
- Mutating version promotion requires explicit human approval across CLI, REST,
  and MCP; read/sync/smoke actions do not mutate channel pointers.
- Studio `Versions` tab renders cleanly with complete `en` and `ru` locale keys.
- All unit and integration tests for `S-407.1`–`S-407.5` pass.

## Dependencies

- Builds on [S-396](S-396-unified-release-train-and-plugin-ux.md) unified
  release train contracts and [S-375](S-375-platform-and-marketplace-release-boundaries.md)
  independent Marketplace boundaries.

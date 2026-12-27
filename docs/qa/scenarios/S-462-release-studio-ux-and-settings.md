---
id: S-462
title: Release Studio UX polish, multi-page navigation, SemVer safety, fast parallel GitHub sync, and repo-agnostic settings
persona: release-engineer
area: release
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio]
---

## User value

As a release engineer operating any repository with `@kb-labs/release`, I want repo-agnostic release settings persisted safely without credentials, fast parallel GitHub Actions syncing that does not time out, SemVer-safe version previews, production-scoped CFR with honest health tones, and a calm multi-page Studio V2 experience across desktop, tablet, mobile, and EN/RU locales.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Persists non-secret release settings to `.kb/release/settings.json`, merges defaults -> `ReleaseConfig` -> overrides, and discovers GitHub Actions workflows via `GITHUB_TOKEN`/`GH_TOKEN` or `gh auth token`. |
| `secured` | supported | Rejects snake_case and camelCase credential keys on all settings/sync/train mutations via `assertNoCredentialFields`, exposes only boolean auth readiness flags, and never logs or persists tokens. |

## Prerequisites

- Plugin `@kb-labs/release` loaded with optional `documentDatabase` adapter and REST routes registered.
- For `S-462.1` and `S-462.2`, a workspace checkout with optional `.kb/release/settings.json` and mocked or live GitHub REST API (`X-GitHub-Api-Version: 2026-03-10`).
- For `S-462.3`, git tags including prefixed/prerelease tags (e.g. `platform-v2.121.0-rc.1`) and non-SemVer tags, plus reliability executions across `promote`, `publish`, `verify`, and `smoke`.
- For `S-462.4` and `S-462.5`, Studio V2 loaded with `@kb-labs/release` remote pages in EN and RU locales.

## Steps

| # | Action | Expected |
|---|---|---|
| S-462.1 | Call `GET /v1/plugins/release/settings`, `PUT /v1/plugins/release/settings` (valid settings and payloads containing snake_case or camelCase credential keys such as `github_token`, `githubToken`, `npm_token`, `npmToken`, `nodeAuthToken`, `apiKey`, `privateKey`), and `POST /v1/plugins/release/settings/discover-workflows`. | `GET` returns merged `settings`, `detectedRepo`, boolean `readiness` (`githubAuthAvailable`, `documentDatabaseAvailable`), `updatedAt`, `checksSummary`, and `flowsSummary` with zero secret values. Valid `PUT` persists atomically to `.kb/release/settings.json` and returns the updated response. Payloads with any snake_case or camelCase credential key are rejected via `assertNoCredentialFields`. `POST /settings/discover-workflows` returns `{ repo, workflows }` with `suggestedOperation`, `suggestedTrack`, and `suggestedChannel`. |
| S-462.2 | Run `POST /v1/plugins/release/reliability/sync` or `syncReleaseReliability` against a repository with multiple matching workflows, retried attempts, and failed jobs using a resolved GitHub token, both on a cold ledger and on a warm ledger containing already-completed runs. | GitHub auth token is resolved once per sync (env `GITHUB_TOKEN`/`GH_TOKEN` or single cached `gh auth token` exec). Requests go directly via `fetch` to `https://api.github.com/...` with `X-GitHub-Api-Version: 2026-03-10` and `Authorization: Bearer <token>` using a bounded worker pool (`CONCURRENCY = 6`). Completed runs already stored in `documentDatabase` with matching `attemptCount`, `finalOutcome`, and attempt records skip redundant `/attempts/{n}` and `/attempts/{n}/jobs` requests while still re-applying current `workflowMappings`. When a run gains a new retry attempt (`run_attempt` increases), incremental sync fetches the missing attempt and its jobs. HTTP sync enforces a safe `timeBudgetMs` (`<30s` gateway limit) and defaults `maxJobDetailFetches` to `15` so warm sync finishes in seconds with `HTTP 200`. Per-attempt `runUrl` points to `/attempts/{n}`. |
| S-462.3 | Call `GET /v1/plugins/release/git-timeline` when `currentVersion` is a prefixed prerelease tag (`platform-v2.121.0-rc.1`) or unparseable string; compute reliability analytics with `cfrScope: 'production'` (default) and `cfrScope: 'all'`, plus varying sample sizes and success rates. | `git-timeline` returns valid SemVer `suggestedVersion` (`2.121.1` / `2.122.0` / `3.0.0`) for prefixed tags and `undefined` (never `NaN.*`) for unparseable tags. `changeFailureRate` counts only production executions (`promote`, `deploy`, or `publish` on `stable`) when `cfrScope === 'production'`, or all completed executions when `'all'`. Response exposes `cfrScope` and `healthTone` (`muted` when `sampleSize < minSampleSize`, `error` when `firstPass < 0.5 \|\| effective < 0.7`, `warning` when `firstPass < 0.85 \|\| effective < 0.85`, else `success`). |
| S-462.4 | Navigate across Studio V2 Release pages via `NavigationPanel` (`Releases` `/p/release`, `Reliability` `/p/release/reliability`, `Settings` `/p/release/settings`), open `New release` (`/p/release/prepare`), and follow legacy `/p/release/versions` or `?tab=` links. | `NavigationPanel` displays exactly 3 calm primary destinations (`Releases`, `Reliability`, `Settings`) with a single unified `Sync` action. `/p/release` combines channel status, health strip, unified versions + history feed with inline `Run smoke` / `Promote` actions, a single unified `Sync` button, and a `New release` button without a noisy scope dropdown. `/p/release/versions` and `?tab=versions` redirect cleanly to `/p/release` preserving `?promote=`. Other legacy `?tab=` links redirect to their dedicated routes. Read-only pages display zero primary inverse CTAs. |
| S-462.5 | Click taxonomy/matrix rows on Reliability, open `ReleaseExecutionDrawer` / `ReleaseDetailDrawer` on desktop/tablet/mobile, step through the 3-step `New release` flow (`Plan -> Verify -> Approve & Ship`), inspect `Settings` (`Repository`, `Workflows & Tracks`, `Channels & Approvals` + collapsed `Advanced settings`), and switch between EN/RU locales and Dark/Light themes. | Clicking taxonomy or matrix rows filters the executions list. Drawers clamp cleanly with solid opaque surface (no text bleed-through), clear title, and mobile close `×`. `PreparePage` has no header mode toggle (eliminating `Package flo` clipping) and no redundant `[root]` accordion, placing the legacy single-package flow behind a quiet footer link. `ReleaseTrainStepper` uses 3 clear steps and gates `Next`. `Settings` keeps 3 simple blocks at top level and tucks low-level knobs, workflow overrides, read-only `Checks & Flows`, and JSON preview inside a collapsed `Advanced settings` accordion. EN/RU transcreation is complete across Dark/Light/Tablet/Mobile viewports. |

## References

- [S-461](./S-461-release-reliability-analytics.md)
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)

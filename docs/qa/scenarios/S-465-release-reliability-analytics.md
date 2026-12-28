---
id: S-465
title: Release reliability canonical ledger, honest analytics, attempt-level sync, and Studio dashboard
persona: release-engineer
area: release
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api, studio]
---

## User value

As a release engineer operating any repository with `@kb-labs/release`, I want an authoritative attempt-level reliability ledger, deterministic failure taxonomy, repo-agnostic sync from local artifacts and GitHub Actions, and a calm Studio Reliability view that reports honest storage and sample-size states without fabricated zeros or composite scores.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Reads native `.kb/release/history` and `.kb/release/trains` records plus optional GitHub Actions attempt-level sync into `documentDatabase`. |
| `secured` | supported | Enforces `assertNoCredentialFields` on sync requests, redacts secrets in failure summaries (`<= 240` chars), and never falls back silently to `registry-cache.json`. |

## Prerequisites

- Plugin `@kb-labs/release` loaded with `documentDatabase` optional dependency declared in manifest.
- For `S-465.1`–`S-465.4`, a workspace with local release artifacts (`.kb/release/history/**`, `.kb/release/trains/**`) and/or mocked/live GitHub Actions attempt-level runs (`X-GitHub-Api-Version: 2026-03-10`).
- For `S-465.2` degraded mode, a runtime invocation with no `documentDatabase` handle configured.

## Steps

| # | Action | Expected |
|---|---|---|
| S-465.1 | Persist a release execution with attempt #1 `failure` and attempt #2 `success` into `documentDatabase` collections `release_executions`, `release_attempts`, and `release_events` via composite key `(projectScope, provider, repo, externalRunId, attempt)`, then re-sync the same run. | Both attempt #1 (`failure`) and attempt #2 (`success`) remain preserved separately in `release_attempts`. Re-sync updates records idempotently without duplicating rows. `release_executions` records `attemptCount: 2`, `firstAttemptOutcome: 'failure'`, `finalOutcome: 'success'`, and `recoveredOnRetry: true`. |
| S-465.2 | Call `GET /v1/plugins/release/reliability` and `POST /v1/plugins/release/reliability/sync` when `documentDatabase` is unavailable; also query with fewer than 5 completed executions and when `lastSyncedAt` is null or older than 24 hours. | When `documentDatabase` is absent, response returns `healthState: 'degraded'`, `storageStatus: 'unavailable'`, `stale: true`, `metrics: null`, and NEVER falls back to `.kb/release/registry-cache.json` or fabricates zero rates. When `sampleSize < 5`, response returns `healthState: 'insufficient-data'` with explicit numerator/denominator `n`. When `lastSyncedAt` is null or older than 24 hours, `stale` is `true`. |
| S-465.3 | Compute analytics over a window (`7d`, `30d`, `90d`) containing first-pass successes, retry recoveries, hard failures, rollbacks, and classified failure signals. | Returns `firstPassSuccessRate`, `effectiveSuccessRate`, `retryRecoveryRate`, `changeFailureRate`, `rollbackCount`, `rollbackSuccessRate`, `medianMs`, `p95Ms`, `maxMs`, per-`(operation, track)` matrix, prior-window deltas (when prior denominator > 0), and deterministic `failureClass` in `package-content \| ci-infrastructure \| environment \| policy-gate \| suspected-flake \| test-harness \| unknown`. Every `failureSummary` has credentials redacted and length `<= 240` characters. |
| S-465.4 | Run `POST /v1/plugins/release/reliability/sync` (with credential-free body) and `kb release reliability show --window 30d --channel canary --operation publish --sync --limit 60 --json` against a repository configured in plugin config or detected via `git remote get-url origin`. | Requests containing credential fields fail validation via `assertNoCredentialFields`. Sync ingests native `.kb/release/{history,trains}` and GitHub Actions attempt-level runs using header `X-GitHub-Api-Version: 2026-03-10` without hardcoding any repository name or workflow filename. Output matches the requested window/filter and contains zero secret values. |
| S-465.5 | Open Releases in Studio (`Overview` tab and 4th `Reliability` / `Надёжность` tab) across EN and RU locales and Desktop/Mobile viewports. | `OverviewTab` renders a calm 1-line reliability health strip (no composite score) with honest state and a link to the `Reliability` tab. `ReliabilityTab` renders `UIFilterBar`, a 4-item `UIMetricStrip` with denominators `n`, per-`(operation × track)` `UITable` with `mobileCardRender`, Failure Taxonomy colored strictly via `useChartColors()`, recent executions capped at 6 with `Show all (N)`, a quiet `Sync` button (no extra primary inverse CTA), and `ReleaseExecutionDrawer` detailing attempts and events. EN and RU key sets match with natural transcreation and 3-form Slavic plurals. |

## References

- [S-407](./S-407-release-control-plane.md)
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)

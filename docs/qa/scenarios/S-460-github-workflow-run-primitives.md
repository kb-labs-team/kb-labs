---
id: S-460
title: GitHub Actions 2026-03-10 dispatch receipt and workflow run primitives
persona: team-member
area: workflow
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [api]
---

## User value

As a release or CI automation workflow author, I want `@kb-labs/github` to dispatch workflows with direct run receipts, fail closed when CLI token fallback is disabled, inspect attempt-specific workflow runs with bounded redacted failure summaries, list historical runs, and rerun failed jobs only when every failing job matches an explicit allowlist.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Exercises token policy, dispatch receipts, run/job inspection, historical listing, and rerun allowlist guards via stubbed GitHub REST API responses. |
| `secured` | supported | Same handler contracts with `allowCliFallback: false` preventing implicit `gh auth token` shell fallback inside daemons and workers. |

## Prerequisites

- `@kb-labs/github` workflow handlers invoked with an injected `ctx.runtime.fetch` implementation (or real GitHub REST API access in live environments).
- For `S-460.2`, controlled `GITHUB_WORKFLOW_TOKEN`, `GITHUB_RELEASE_BOT_TOKEN`, and GitHub App environment variables with mocked `gh auth token` CLI fallback.

## Steps

| # | Action | Expected |
|---|---|---|
| S-460.1 | Call `dispatch-workflow` with `return_run_details` flow against (a) a GitHub `200 OK` response containing `{ workflow_run_id, run_url, html_url }` and (b) a legacy `204 No Content` response (with and without `waitForRunId: true`). | Outgoing request sends `X-GitHub-Api-Version: 2026-03-10` and JSON body containing `return_run_details: true`. On `200 OK`, returns `{ dispatched: true, workflow, ref, runId, runUrl, htmlUrl }` immediately without polling. On `204 No Content`, falls back cleanly to returning `{ dispatched: true, workflow, ref }` or polling when `waitForRunId: true`. |
| S-460.2 | Call `resolveGithubToken` and `resolveGithubTokenAsync` with `allowCliFallback: false` when no explicit token or env credentials are set; repeat with `GITHUB_WORKFLOW_TOKEN` set; repeat with default `allowCliFallback` (`true`). | With `allowCliFallback: false` and no env token, `gh auth token` is never executed and resolution fails closed with an explicit non-secret error message. With an env token set, that token is returned without invoking `gh`. With default `allowCliFallback`, existing `gh auth token` fallback continues to work. |
| S-460.3 | Call `get-workflow-run` for an `owner`, `repo`, `runId`, and optional `attempt` against run metadata and attempt-specific jobs (`GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100`), including a failing job containing secret-like tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `npm_`, `Bearer ...`, `Basic ...`) and a >240 character failure string. | Returns `runId`, `name`, `workflowId`, `path`, `branch`, `headSha`, `runNumber`, `attempt`, `status`, `conclusion`, `htmlUrl`, `createdAt`, `runStartedAt`, `updatedAt`, `queueMs`, `durationMs`, `jobs[]` (`id`, `name`, `status`, `conclusion`, `startedAt`, `completedAt`, `stepsCount`, `failedStepName?`), and a bounded redacted `failureSummary` (length `<= 240`, no raw provider bodies or tokens). |
| S-460.4 | Call `list-workflow-runs` with `owner`, `repo`, and optional `workflow`, `branch`, `status`, `event`, `created`, `perPage`, `page`. | Requests `/repos/{owner}/{repo}/actions/workflows/{workflow}/runs` (when `workflow` is set) or `/repos/{owner}/{repo}/actions/runs` (otherwise) with matching query parameters and returns `{ totalCount, runs }` containing attempt-aware run summaries (`attempt`, `status`, `conclusion`, `queueMs`, `durationMs`, etc.). |
| S-460.5 | Call `rerun-failed-jobs` with `eligibleJobs` containing exact names and trailing `*` prefix patterns when (a) every failed/timed_out/cancelled job matches, and (b) at least one failed/timed_out/cancelled job does not match (or zero jobs failed). | In `(a)`, calls `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs` and returns `{ rerun: true, runId, attempt, failedJobs }`. In `(b)`, rejects cleanly with a clear non-secret error listing ineligible jobs (or no failed jobs) and never sends the `POST` mutation. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- `plugins/github/src/lib/token.ts`
- `plugins/github/src/handlers/dispatch-workflow.ts`
- `plugins/github/src/handlers/get-workflow-run.ts`
- `plugins/github/src/handlers/list-workflow-runs.ts`
- `plugins/github/src/handlers/rerun-failed-jobs.ts`

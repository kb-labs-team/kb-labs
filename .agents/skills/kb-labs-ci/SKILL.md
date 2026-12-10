---
name: kb-labs-ci
description: Route and diagnose GitHub Actions checks in KB Labs. Use when choosing a PR branch or verification profile, reviewing CI failures or runner usage, or changing which jobs run for a diff.
---

# KB Labs CI

## Choose the branch and checks

| Goal | Route |
|---|---|
| Open an ordinary PR | Use an ordinary branch such as `codex/update-plan-drafts`. PR CI, Docs Bot, and Journey baseline selection run from the PR event. |
| Edit internal plan drafts only | Keep the diff to regular `.md` files directly in `docs/plans/agents/`. The lightweight route in `ci-pr.yml` keeps Docs Bot, the E2E plan, and `Journey baseline delta`, and skips the workspace and release jobs. Mixed diffs and requests labeled `full-ci` or `candidate` use the ordinary CI route. |
| Verify the latest push to a working branch | A push to `verify/**` starts Remote agent verification. Check the concurrency policy in the branch's copy of `remote-verify.yml` before relying on auto-cancellation. |
| Collect a verdict for an exact commit | Use the remote verification CLI. It creates a unique ref for the current HEAD and waits for the matching SHA. Request `--profile candidate` when you need the full candidate gates. |
| Run a hosted installed Journey batch | Use `batch/<tag>` for an intentional full batch or use the declared `cases` or `areas` ref selection for a focused run. A push to `batch/**` triggers Journey independently of the PR and can run a full batch even for a Markdown diff. |

Run these from the repository root. Choose the remote command only when hosted verification is needed and the repository's [Git permissions](../../../AGENTS.md) allow the operation.

```bash
node scripts/ci/remote-verify.mjs workspace --out /tmp/kb-workspace-verdict.json
```

## Inspect CI before retrying

Use the PR checks and the workflow run details to distinguish jobs started by `pull_request`, `push`, and `workflow_run`. A push check can appear on the PR when both point to the same commit.

```bash
gh pr checks 790 --repo kb-labs-team/kb-labs
gh run view 46888315552 --repo kb-labs-team/kb-labs --json event,headBranch,headSha,jobs
```

Match the workflow, trigger, and SHA before attaching, rerunning, or interpreting a verdict. Queue time affects feedback latency. Estimate runner usage by summing the execution time of jobs that obtained a runner, including parallel jobs.

For a failed run, start with the run’s CI evidence where available. [Failure diagnostics](references/failure-diagnostics.md) describes the artifact, Docker startup evidence, and manual dispatch.

## Change job routing

- Use the actual diff and keep the default route when the comparison cannot be verified. Check both endpoints of renames and preserve explicit full-verification requests.
- Keep the required `Journey baseline delta` status and the E2E plan consumed by downstream workflows. Prefer gating expensive jobs inside CI so lightweight checks still report on the PR.
- Validate the intended route and the fallback with the [PR CI workflow tests](../../../scripts/ci/ci-pr-lanes.test.mjs). Run `actionlint` on edited workflows. Use the [draft routing case](../../../docs/qa/scenarios/S-325-draft-markdown-pr-ci-routing.md) or the [Journey cases](../../../docs/qa/scenarios/S-262-journey-batch-on-github.md) to pin the behavior being changed.

Check the workflow definitions for the branch being tested. [PR CI](../../../.github/workflows/ci-pr.yml), [PR Journey delta](../../../.github/workflows/journey-pr.yml), [Remote verification](../../../.github/workflows/remote-verify.yml), [Journey batch](../../../.github/workflows/journey-batch.yml).

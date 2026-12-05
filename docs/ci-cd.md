# CI/CD reference

The default branch is `master`. Workflow files define triggers and job dependencies.
The repository rules show which checks are required for merging.

## Pull requests

[CI (PR)](../.github/workflows/ci-pr.yml) exposes the required `PR gate / Affected`
check. Every run verifies the tested merge SHA and its base. An ordinary PR runs
workspace dependency policy, affected lint, internal-tool tests, and launcher
contracts when selected. When a PR changes QA case markdown, a separate required
case-and-claims validation job runs as part of the gate; it does not require the
full affected test lane. The fast lint profile defers the exported-parameter rule
until declarations are available.

Same-repository ordinary PRs also start an optional warm affected build. When
that build and its exact artifact are available, a separate advisory check
validates and imports the producer's `dist` and CAS outputs before running
affected type-check and unit/CLI tasks from the same base-to-head plan. Tasks
whose outputs are reusable from CAS restore them; cache misses and non-cacheable
tasks run their required builds or commands normally. The advisory check is not
a dependency of `PR gate / Affected`. Fork PRs, empty build selections, and failed
warm builds report `NOT RUN` in the advisory summary. Full-ci PRs and merge groups
use their existing authoritative build, quality, and test lanes.

To reproduce the affected feedback locally after fetching `origin/master`:

```bash
export KB_DEVKIT_BASE_REF="$(git merge-base origin/master HEAD)...HEAD"
kb-devkit run build --affected --diff-only
kb-devkit run type-check --affected --diff-only
kb-devkit run test test:cli --affected --diff-only
```

The build produces the outputs used by the following commands. The GitHub
advisory job uses the canonical affected test plan and runs at most four exact
package shards across two consumers; the required merge-group lane keeps its
own complete affected test gate.

The merge queue checks the combined revision with an affected TypeScript build,
full lint and type-check, unit and CLI test shards, and QA case validation. The
long-running `kb-create:test` suite is recorded as deferred; launcher changes
still run the launcher contract matrix before merge. The complete `kb-create:test`
suite runs in Nightly's full-workspace lane. A push to `master` starts only the
partial push CI; the complete suite is not part of that push run.

Apply the `full-ci` label to request affected build, tests, selected E2E and
release preflight on the PR; release preflight is selected only when the change
plan requires it. Selected E2E otherwise runs in Nightly or release verification,
outside the merge gate. The full installer Journey runs in Nightly and when
release policy requires it. Full workspace checks run in Nightly, release
verification, and manual full CI dispatches. Branch protection is configured
separately from the workflow files.

[Affected E2E](../.github/workflows/e2e-affected.yml) can also be started by a
label or manual dispatch for a PR snapshot. Its automatic `workflow_run`
follow-up is disabled; manual and labeled runs identify their own PR snapshot.

The workspace DevKit standards check runs in Nightly and manual full CI dispatches;
it is not part of the ordinary PR gate or the partial master-push run. Runs on
`master`, and any workflow call with `run-full=true`, compare findings with the
committed [DevKit baseline](../scripts/ci/devkit-baseline.json), regardless of
the caller ref. Before checking, the job verifies that its checkout matches the
full source SHA supplied to the run. A direct non-full `workflow_dispatch` from
a non-master ref runs the strict check without baseline comparison. A PR that
fixes an inherited finding should remove its baseline entry in the fixing change;
the next full master or Nightly check verifies the resulting snapshot.

Apply `candidate` to request the candidate profile of remote verification. PR
description lint and Docs Bot run separately.

## Stabilization workflow

1. Link the product case and the failing step or contract in the PR description.
   Include the tested revision, expected result and the check that reproduced the
   failure. For CI and docs changes, link the job or source being changed.
2. Keep the PR scoped to one independently verifiable change. List prerequisite
   PRs, and verify against `master` again after they land. Run the affected checks
   locally before starting hosted verification.
3. Confirm that `PR gate / Affected` passed for the current PR head. Review its
   reported fast scope and any separately requested affected E2E run for its PR
   snapshot. The merge queue then checks the combined revision against the current
   base. The full installer Journey remains part of nightly and policy-selected
   release verification.
4. Merge after the queue's required check passes on the combined revision. Remove resolved
   entries from the [DevKit baseline](../scripts/ci/devkit-baseline.json) in the
   fixing PR. Retain the full Journey report from the exact release candidate for
   release acceptance. Use [the QA strategy](qa/TESTING-STRATEGY.md) to choose the
   nearest test boundary for the fix.

## Master, scheduled runs, and releases

| Workflow | When it runs |
|---|---|
| [CI](../.github/workflows/ci.yml) | Matching pushes to `master` run partial CI, including dependency policy checks. Manual dispatch runs the workspace build, lint, type-check, standards checks, and shipped test lane. Nightly calls the workflow with `run-full=true` and a pinned source SHA to run the full suites. |
| [Master integration smoke](../.github/workflows/master-smoke.yml) | Called by Nightly at its pinned SHA, or manually at the selected revision. It is not triggered by every master push. Each run retains its own installed-smoke evidence. |
| [Platform E2E](../.github/workflows/e2e-platform.yml) | Weekly on Monday, by manual dispatch, after the `Release Binaries` workflow, and when called by Nightly or release-candidate verification. |
| [Nightly user journeys](../.github/workflows/nightly-user-journey.yml) | Daily at 21:00 UTC and by manual dispatch. Pins the triggering SHA across installer journeys, full platform E2E, master installed smoke, and full workspace checks; the report records each lane's actual outcome. |
| [Journey batch](../.github/workflows/journey-batch.yml) | Pushes to `batch/**` and manual dispatch. The workflow retains full installed runs and targeted diagnostics. |
| [Installer journey](../.github/workflows/installer-journey.yml) | Manual dispatch. Releases and Nightly call the reusable installer workflow. |
| [Security scan](../.github/workflows/security.yml) and [Deploy](../.github/workflows/deploy.yml) | Their respective schedules, deployment paths, and manual triggers are in the workflow files. |

`Master integration smoke` runs the local installed smoke for PC-001.2, PC-002.3,
and PC-002.8 against its pinned source revision; it is not the secured smoke or
the full Journey. Nightly owns the full installer Journey, platform E2E, master
installed smoke, and workspace checks. Nightly reports can fail when any lane
fails; inspect the run's report and evidence rather than treating workflow
selection as evidence of a passing result.

[Release build](../.github/workflows/release-build-candidate.yml) verifies its
`commit_sha` input with candidate workspace and platform E2E checks, and runs the
installer Journey when the release policy requires it. Each gate checks out that
exact SHA. The gates retain their own workflow artifacts and reports; they
independently build verification inputs from the source checkout and are not the
same files or binaries as the final release bundle. The build summary records the
source revision, candidate ID, and bundle digest. [Release delivery](../.github/workflows/release-deliver-candidate.yml)
verifies and delivers that immutable bundle. Use the RC gates as source-revision
evidence, and inspect the bundle's own digest and release metadata for the artifact
that will be delivered.

## Inspect runs

Run these commands from the repository with an authenticated GitHub CLI. Replace
`123456789` with the run ID from the list.

```bash
gh run list --branch master --limit 20
gh run list --workflow ci-pr.yml --limit 20
gh run list --workflow master-smoke.yml --limit 20
gh run list --workflow nightly-user-journey.yml --limit 20
gh run view 123456789
gh run view 123456789 --log-failed
gh run view 123456789 --json jobs --jq '.jobs[] | [.name, .conclusion, .startedAt, .completedAt] | @tsv'
```

Compare the same workflow and trigger type when measuring runtime. Check the job
conclusion before using its timestamps. A skipped job contributes no test evidence.
The [delivery metrics script](../scripts/ci/delivery-metrics.mjs) measures build and
test times from recorded GitHub Actions jobs.

## Local gate while GitHub is unavailable

Run the focused local gate for changed packages, or select a small package set explicitly:

```bash
scripts/local-gate.sh quick
scripts/local-gate.sh quick --packages @kb-labs/core-extension-store
```

`quick` compares changes with the default remote-tracking branch (`origin/HEAD`, usually `origin/master`) when available, then runs package type-checks and unit tests plus isolated-HOME Go tests for changed `tools/kb-create` packages. If `origin/HEAD` is unset or dangling, it tries `origin/master`; standalone clones without an `origin` remote can fall back to `local/main`. Use `--dry-run` to inspect package selection and commands.

The full sequence is available when the machine can support it:

```bash
scripts/local-gate.sh batch --dry-run
scripts/local-gate.sh batch
```

`batch` runs the frozen-lockfile check, affected build and quality tasks, kb-create Go tests, dependency audit, gitleaks, and the local and secured install/service journeys sequentially under Colima. The frozen install runs with `CI=true` so pnpm does not prompt when it needs to replace `node_modules`. With `--keep-going`, independent stages continue after failures; stages that depend on a failed frozen install or journey candidate preparation are recorded as `BLOCKED` with a reason and are not run. Candidate preparation happens before Colima starts, and Colima is recorded as `BLOCKED` when install or candidate preparation prevents the journeys from running. The dry-run stage list is generated from the same stage-name definition used by the batch runner. It writes Markdown and JSON results to `.kb/local-gate/<timestamp>/`; journey capability results are also aggregated with the nightly report tool. Batch can take substantial time and memory.

# CI/CD reference

The default branch is `master`. Workflow files define triggers and job dependencies.
The repository rules show which checks are required for merging.

## Pull requests

[CI (PR)](../.github/workflows/ci-pr.yml) exposes the required `PR gate / Affected`
check. The gate binds results to the tested merge SHA and PR base SHA. It requires
dependency preflight, affected TypeScript build, lint and type-check, affected unit
and CLI tests, affected internal-tool tests, QA case validation, and E2E suites
selected from the complete PR diff. Launcher contracts and launcher E2E run when
launcher inputs change. Release-sensitive changes also require release build
preflight. A selected E2E job may be skipped only when the saved plan selects no
corresponding suite.

The gate covers Docker and browser E2E zones selected by the PR diff, plus the
launcher suites when selected. It does not run the full installer Journey, full
workspace unit and CLI suite, full workspace build, or full DevKit standards check.
Those broad checks run on master, nightly, or release verification. There is no
shadow period: `PR gate / Affected` is the required PR check, and the retired
`Journey baseline delta` check is no longer a PR requirement. Branch protection is
configured separately from the workflow files.

[Affected E2E](../.github/workflows/e2e-affected.yml) can be started by a label or
manual dispatch to run selected platform suites for a PR snapshot. The automatic
`workflow_run` follow-up is disabled because it repeated suites already run by the
required gate. The manual and labeled routes identify their own PR snapshot.

The workspace DevKit standards check compares inherited findings with the committed
baseline on master CI. The ordinary PR gate does
not run this full workspace check. A PR that fixes an inherited finding should
remove the corresponding entry from the [DevKit baseline](../scripts/ci/devkit-baseline.json)
in the fixing change; master CI verifies the resulting snapshot.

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
   selected scope and any separately requested affected E2E run for its PR head
   snapshot. A newer `master` commit does not require the gate to rerun: master
   smoke and full checks provide post-merge integration feedback. The full installer
   Journey remains part of nightly and policy-selected release verification.
4. Merge after required checks on the current revision pass. Remove resolved
   entries from the [DevKit baseline](../scripts/ci/devkit-baseline.json) in the
   fixing PR. Retain the full Journey report from the exact release candidate for
   release acceptance. Use [the QA strategy](qa/TESTING-STRATEGY.md) to choose the
   nearest test boundary for the fix.

## Master, scheduled runs, and releases

| Workflow | When it runs |
|---|---|
| [CI](../.github/workflows/ci.yml) | Pushes to `master` that match its path filters, or manual dispatch. Runs the full shipped unit and CLI suites and workspace checks. |
| [Master integration smoke](../.github/workflows/master-smoke.yml) | Every push to `master`, or manual dispatch from `master`. Each run checks out its triggering commit SHA, runs the local installed smoke, and retains that run's evidence; it does not cancel an earlier SHA's run. |
| [Platform E2E](../.github/workflows/e2e-platform.yml) | After successful master CI, on its Monday schedule, by manual dispatch, and when called by Nightly or release-candidate verification. |
| [Nightly user journeys](../.github/workflows/nightly-user-journey.yml) | Daily at 21:00 UTC and by manual dispatch. Pins the triggering SHA across installer journeys, full platform E2E, and full workspace checks; the nightly report combines their outcomes. |
| [Journey batch](../.github/workflows/journey-batch.yml) | Pushes to `batch/**` and manual dispatch. The workflow retains full installed runs and targeted diagnostics. |
| [Installer journey](../.github/workflows/installer-journey.yml) | Manual dispatch. Releases and Nightly call the reusable installer workflow. |
| [Security scan](../.github/workflows/security.yml) and [Deploy](../.github/workflows/deploy.yml) | Their respective schedules, deployment paths, and manual triggers are in the workflow files. |

`Master integration smoke` runs the local installed smoke for PC-001.2, PC-002.3,
and PC-002.8 against each triggering master commit; it is not the secured smoke or
the full Journey. Nightly owns the full installer, platform E2E, and workspace
coverage.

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

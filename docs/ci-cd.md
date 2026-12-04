# CI/CD reference

The default branch is `master`. Workflow files define triggers and job dependencies.
The repository rules show which checks are required for merging.

## Pull requests

[CI (PR)](../.github/workflows/ci-pr.yml) runs preflight, affected build, lint and type
checks, shipped unit and CLI handler tests, and workspace standards checks. The
`kb-create` checks run when the launcher or its selected E2E zones change. It also
runs the shadow `PR gate / Affected` lane: affected unit and CLI tests, plus E2E
suites selected from the complete pull request diff.

The E2E test plan selects [zones](../e2e/CI-ZONES.md) from the full pull request
diff. `PR gate / Affected` checks the tested merge SHA and PR base SHA, then fails
if a required result is missing, unsuccessful, or for another revision. Its selected
E2E jobs may be skipped only when the saved plan selects no corresponding suite.
Changes to release tooling, installer and E2E infrastructure, workspace manifests,
lockfiles, or the relevant CI definitions also require release build preflight in
the affected gate. Documentation-only changes can skip E2E, but still share the
build and quality jobs during this rollout; they do not have a dedicated fast path.
[Affected E2E](../.github/workflows/e2e-affected.yml) remains a separate
asynchronous follow-up after successful PR CI and uses the plan and tested merge
SHA saved by that run.

This is a shadow rollout: `PR gate / Affected` is informational and is not yet a
required branch-protection check. Existing required checks and the full workspace
PR lanes remain active; keep the existing `Journey baseline delta` and other
required statuses in place while comparing the new gate's evidence.
For cutover, confirm that `PR gate / Affected` has completed successfully on the
current tested SHA of each PR intended to merge, and review post-merge smoke,
nightly, and release-candidate evidence. Then add the new status alongside the
existing required checks. A PR without that status on its current SHA will wait
until its new run finishes; roll back the added requirement if an unexpected
missing or failing status blocks the queue. Retire an older required check only
after the overlap has been observed. The workflow does not change repository
branch-protection settings.

[Journey baseline delta](../.github/workflows/journey-pr.yml) compares the selected
installed Journey cases on the base SHA and tested merge SHA. Each SHA has one
build, shared by independent local and secured jobs. The check lists recoveries,
regressions, and missing evidence for the selected cases. A change
outside the product scope gets a no-cases result. The workspace standards check
uses the committed DevKit baseline for inherited findings.

Apply `full-ci` to request the full platform E2E matrix for a PR. Apply `candidate`
to request the candidate profile of remote verification. Both appear in the PR's
checks alongside the regular jobs. PR description lint and Docs Bot run separately.

## Stabilization workflow

1. Link the product case and the failing step or contract in the PR description.
   Include the base commit, profile, expected result and the check that reproduced
   the failure. For CI and docs changes, link the job or source being changed.
2. Keep the PR scoped to one independently verifiable change. List any prerequisite
   PRs, and verify against `master` again after those land. Run the affected checks
   locally before starting hosted verification.
3. Use the `Journey baseline delta` summary to verify the result on both SHAs. An
   unchanged failure with matching evidence remains known debt. A new failure, a
   different failure reason, or missing required evidence blocks the merge. A PR
   in the selected product scope must also show a recovery during stabilization.
   During the shadow period, inspect `PR gate / Affected` as additional evidence;
   it does not replace the checks currently required by branch protection.
4. Merge after checks on the current revision pass. Remove resolved entries from
   the [DevKit baseline](../scripts/ci/devkit-baseline.json) in the fixing PR.
   Retain the full Journey report from the exact release candidate for release
   acceptance. Use [the QA strategy](qa/TESTING-STRATEGY.md) to choose the nearest
   test boundary for the fix.

## Master, scheduled runs, and releases

| Workflow | When it runs |
|---|---|
| [CI](../.github/workflows/ci.yml) | Pushes to `master` that match its path filters, or manual dispatch. |
| [Master integration smoke](../.github/workflows/master-smoke.yml) | Every push to `master`, or manual dispatch from `master`. Each run checks out its triggering commit SHA, runs the local installed smoke, and retains that run's evidence; it does not cancel an earlier SHA's run. |
| [Platform E2E](../.github/workflows/e2e-platform.yml) | After successful master CI, on its Monday schedule, by manual dispatch, for a PR with `full-ci`, and when called by Nightly or release-candidate verification. |
| [Nightly user journeys](../.github/workflows/nightly-user-journey.yml) | Daily at 21:00 UTC and by manual dispatch. Pins the triggering SHA across installer journeys, full platform E2E, and full workspace checks; the nightly report combines their outcomes. |
| [Journey batch](../.github/workflows/journey-batch.yml) | Pushes to `batch/**` and manual dispatch. The workflow retains full installed runs and targeted diagnostics. |
| [Installer journey](../.github/workflows/installer-journey.yml) | Manual dispatch. Releases and Nightly call the reusable installer workflow. |
| [Security scan](../.github/workflows/security.yml) and [Deploy](../.github/workflows/deploy.yml) | Their respective schedules, deployment paths, and manual triggers are in the workflow files. |

`Master integration smoke` is post-merge feedback during this shadow period; it is
not a merge requirement. Every master push has its own uncancelled run, so a newer
push does not discard an earlier commit's smoke result. It runs only the local
installed smoke for PC-001.2, PC-002.3, and PC-002.8; it is not the secured smoke
or the full Journey. Nightly owns the full installer, platform E2E, and workspace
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

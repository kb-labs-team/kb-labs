---
id: S-324
title: Workspace dependency audit tracks temporary release-age exceptions
persona: platform-developer
area: platform-core
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli]
---

## Goal

As a workspace maintainer, I can keep routine changes moving while an existing vulnerability waits for its patch to age and see when temporary pnpm exceptions are due for removal.

## Steps

| # | Action | Expected |
|---|---|---|
| S-324.1 | Run `scripts/local-gate.sh batch` with a deferral and release-age setting approved on the resolved Git base, while a compatible fixed release is still inside that base release-age window | The audit stage prints the advisory, exact fixed version and eligibility time. It succeeds only when every relevant exposure is present on the base. At the eligibility time, a remaining finding fails the stage. |
| S-324.2 | Run the audit after adding a candidate-only deferral or increasing candidate `minimumReleaseAge` to keep an expired deferral active; introduce a new vulnerable version or path; or make audit data unavailable | The stage fails with a diagnostic. Candidate changes cannot authorize their own deferral or extend the release-age window; the deferral applies only to exposure already present on the base. |
| S-324.3 | Run the daily Security scan with an expired release-age exclusion or a tracked temporary override whose replacement has aged | The expiry step fails with the exact config entry and eligible version to review. The dependency audit still runs with its ordinary `moderate` threshold. |
| S-324.4 | Run scheduled dependency maintenance after the seven-day window with a tracked temporary override or exact release-age exclusion still in the workspace | The bot opens or refreshes one PR containing verified cleanup. It skips a clean workspace and leaves candidates whose update fails audit or lockfile verification visible for maintainers. It never writes to the default branch. |
| S-324.5 | Run dependency update automation against an npm or pnpm dependency with an eligible patch or minor | The bot proposes the manifest and lockfile change. Only selected development tooling is eligible for automerge after required checks. The same seven-day wait applies to automatic security updates. A maintainer can approve an early update for a critical advisory in a manual PR identifying the advisory, exact fixed version, and reason to act before the window closes. |
| S-324.6 | View the README and run Security scan on a schedule or manually | The README has no Security scan status badge. GitHub Actions still exposes the full report. |
| S-324.7 | Open a PR targeting `master` with a changed dependency manifest or lockfile | Dependency Review reports the GitHub dependency graph diff in the check summary. It fails for newly introduced high or critical vulnerabilities and leaves the existing audit backlog to the scheduled audit. A PR that changes only application code does not start the workflow. |

## Evidence

Run `node --test scripts/ci/dependency-cooldown.test.mjs` for advisory, baseline and expiry checks. Run `python3 scripts/local-gate.test.py` to verify the batch gate reports audit failures.
Run `node --test scripts/ci/dependency-cooldown-cleanup.test.mjs scripts/ci/publish-dependency-cooldown.test.mjs scripts/ci/dependency-maintenance-workflow.test.mjs` for cleanup, PR publishing, and workflow wiring. The GitHub Actions run records the preview artifact and published cleanup PR URL.
For S-324.7, open the Dependency Review check summary on a pull request that changes `pnpm-lock.yaml` and confirm that it lists the package versions added and removed.

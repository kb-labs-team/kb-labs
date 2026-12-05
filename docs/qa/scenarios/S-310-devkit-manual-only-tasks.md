---
id: S-310
title: DevKit reports manually scheduled tasks in affected runs
persona: developer
area: devkit
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli]
---

## Goal

As a developer running affected checks, I can see which configured tasks were
left out of automatic execution and run them explicitly when needed, so a
frozen task does not slow ordinary feedback or disappear from the report.

## Prerequisites

- [ ] Use a checkout with the repository's DevKit configuration and workspace packages.
- [ ] The `kb-runner:test` task is configured for manual-only automatic scheduling.
- [ ] The `kb-runner:build` task is configured for manual-only automatic scheduling.
- [ ] The `kb-runner:lint` and `kb-runner:test:coverage:go` tasks are configured for manual-only automatic scheduling.
- [ ] The `internal-tool` category excludes its build task from an untargeted default build.

## Steps

| # | Action | Expected |
|---|---|---|
| S-310.1 | Run `kb-devkit affected --json` | The JSON lists normally scheduled unit-test packages under `testPackages` and CLI-test packages under `testCliPackages`; both lists contain only packages with automatic registered task variants. `kb-runner` appears under `skippedManualTasks` with task `test` and a reason. Other internal tools with automatic test variants remain in `testPackages`. |
| S-310.2 | Run `kb-devkit run test --affected --json` | Eligible affected tests execute; the summary reports `kb-runner:test` as skipped/manual-only, without counting it as passed or failed. Failures from eligible tasks remain visible and fail the command. |
| S-310.3 | Run `kb-devkit run test --packages github.com/kb-labs/kb-runner --json` | The explicitly selected test task executes and reports its actual result; manual-only policy does not prevent opt-in execution. |
| S-310.4 | Run `kb-devkit run build --affected --json` when a change under `tools/kb-runner` is affected | The JSON result lists `github.com/kb-labs/kb-runner` task `build` under `skippedManualTasks` with the manual-only reason; it has no build result and is not counted as passed or failed. Other eligible affected build tasks still run and their failures remain visible. |
| S-310.5 | Run `kb-devkit run build --packages github.com/kb-labs/kb-runner --json` | DevKit explicitly builds the frozen kb-runner package and reports its actual result; manual-only policy excludes it from automatic selection but does not prevent opt-in execution. |
| S-310.6 | Run `kb-devkit run build --json` without a package target | The JSON result lists `github.com/kb-labs/kb-runner` in `skippedBuilds` when no selected task needs its build, and contains a successful build result for another eligible package such as `github.com/kb-labs/clikit`. The default build does not silently count an unexecuted kb-runner build as built. |
| S-310.7 | Prepare a stream and candidate remote verification selection for a change under `tools/kb-runner`, then inspect the prepared package selections and build result | The broad affected package list still records `github.com/kb-labs/kb-runner` and its manual-only build skip, but the package list passed to the automatic remote build excludes it in both profiles. Other selected packages with automatic build tasks remain in the build selection and build normally. The run does not report the runner as built; the explicit `kb-devkit run build --packages github.com/kb-labs/kb-runner --json` opt-in in S-310.5 remains available. |
| S-310.8 | In a temporary workspace fixture, change a Go source under `tools/kb-runner` without adding its ignored binary, and change a shipped Go tool source without updating its tracked binary; run `kb-devkit check` | `tool-binaries-fresh` does not require rebuilding or committing the ignored kb-runner binary, while it still reports the stale tracked binary for the changed shipped Go tool. |
| S-310.9 | Run `kb-devkit run test --json`, `kb-devkit run lint --json`, and `kb-devkit run test:coverage:go --json` without package targets; then repeat each command with `--packages github.com/kb-labs/kb-runner` | Each untargeted run lists the kb-runner task as `manual-only` under `skippedManualTasks` and executes other eligible package tasks. Each explicitly targeted run executes kb-runner's task and reports its actual result. |
| S-310.10 | In a fixture workspace, run the untargeted default build where an eligible package depends on kb-runner and its build declares `^build` | The runner build executes as the selected package's prerequisite and appears among results; it is omitted from `skippedBuilds`. Packages whose builds were not executed remain listed as skipped. |
| S-310.11 | In a fixture workspace, run automatic `type-check` for a package whose manual-only `type-check` declares same-package `lint` as a prerequisite | The manual-only `type-check` appears under `skippedManualTasks`; its unneeded `lint` prerequisite is not executed or counted as scheduled. The summary partitions all scheduled tasks without `KB_DEVKIT_RUN_INCOMPLETE`. |

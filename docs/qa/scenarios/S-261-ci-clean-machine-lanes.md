---
id: S-261
title: Local build tooling and GitHub CI prove clean-machine behavior
persona: platform-developer
area: platform-core
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## Goal

As a KB Labs maintainer, I can rely on local build tooling and CI to catch regressions in Go modules, cached build outputs, affected package selection, and the local installer on macOS.

## Steps

| # | Action | Expected |
|---|---|---|
| S-261.1 | Run `kb-devkit check` in the workspace | The local suite check reads the devkit `go-binary` registry and runs every registered module's non-e2e Go tests with a fresh `HOME`, cleared `KB_PLATFORM_ROOT`, `KB_HOME`, `KB_NET_OFFSET` and `GOFLAGS`, and two real-world temporary-directory variants: a short child of `/tmp` and one short child of the platform default temp directory. Before testing, it derives the host's Unix socket pathname capacity and refuses a variant that cannot fit the TSX IPC socket path, with a named diagnostic and an exact rerun command that sets `TMPDIR=/tmp` and preserves the registered check name or direct entry arguments. Empty registry discovery or a discovery error also fails the gate. A failing check's JSON output retains its issue detail and the exact `kb-devkit check --only <name>` rerun command. |
| S-261.2 | Run the installer journey workflow for a candidate revision and inspect its native macOS smoke | The reusable workflow builds one candidate from that revision and the native `macos-latest` job downloads it, runs `kb-create install` into a temporary platform root under a fresh `HOME`, then passes `kb --version`, `kb commit --help`, `kb project add <worktree> --json`, and `kb marketplace plugins doctor --scope platform --json`. The smoke only invokes commands registered by the installed platform and Commit plugin. The Docker container matrix remains Linux-only. |
| S-261.3 | Inspect a completed nightly user journey run | Its computed scoreboard is published to the single configured GitHub issue, which is updated on later runs; the run summary and artifact retain the same scoreboard. The reusable journey producer publishes validated full (`--level all`) case coverage for local and secured modes after its journey results, including red release outcomes and journey failures; the report job consumes those artifacts without rebuilding the CLI or recomputing coverage. Missing producer results remain visible as failed or blocked journey evidence and cannot make the report pass. If a runner crashes before writing claim results, the job reports that failure and still publishes coverage from completed reports. Malformed claim evidence fails the coverage calculation with a diagnostic. Blocking roots are grouped by the structured error envelope captured for their failing invocations (`code` + `area`, with `stage` when present); each group lists its member root step IDs and is ordered by total unblocked claims. A failing step whose invocation has no structured envelope (including assertion failures on a successful response and timeouts) appears in a visible “no envelope” group with its step ID. An invocation row that cannot be parsed is reported by line number; JSONL records are framed only by LF, so U+0085, U+2028, and U+001C–U+001E inside a JSON string remain part of one valid row. A step that cannot run because a prerequisite failed is recorded as BLOCKED with that prerequisite's step ID, and the pyramid groups it under its failed producer. Each mode scoreboard JSON publishes a `blockingDiagnostics` tree for full and selected runs. Node IDs in `roots` and each node’s `blocks` resolve through `nodes`, so a consumer can follow direct and transitive blockers. A node contains its status, reason, case claim IDs, report file and row, plus the recorded invocation and recovery hint when available. A blocked step with no uniquely identified prerequisite appears in `roots` with its recorded reason. If the runner catches a startup failure, crash, or termination signal, the mode JSON includes `incompleteRun` with the failure node IDs, claim results recorded so far, and applicable catalog claim IDs without a result. Selected runs limit those claim IDs to the resolved selection. |
| S-261.4 | Run `kb-devkit run build` after one package has cached outputs | Restored regular files retain their original file mode, including read permission for other users, and restored executable outputs retain their executable bit. |
| S-261.5 | In a temporary Git workspace, build packages, commit a declared build-input change on a branch, merge it with `--no-ff`, then run `kb-devkit run build --affected`; checkout the merged branch and its merged feature branch without changing file content; then change a tracked file outside declared build inputs | The changed package and all of its workspace dependents are scheduled after the merge, and after storing that result, an unchanged-content checkout leaves input-hash selection empty. A later tracked file change outside declared task globs selects its owning package and all dependents by both Git diff and input hashes; unrelated packages remain unselected. |
| S-261.6 | Run the clikit, kb-create, and kb-devkit Go test suites with a fresh `HOME` and external network access disabled; exercise a tool that never exits and a fixture that exits before readiness | Tests invoke the exact workspace-pinned pnpm executable from the outer Corepack cache without registry access. If it is absent, the test fails immediately with catalogued `KB_TOOLCHAIN_PNPM_UNAVAILABLE` and the next command `corepack install`. A non-terminating external tool returns catalogued `KB_TOOLCHAIN_EXTERNAL_TIMEOUT` with the tool, argument summary, elapsed time, stderr tail, and exact invocation to retry; no Go-tool test waits indefinitely. The stall test arms the tool's execution budget only after the fixture signals that it wrote its stderr, so a delayed fixture start under host load is not reported as the stall itself. Readiness waiting ends with the child's exit or an independent readiness watchdog. The child package owns only its process group: after teardown, completion is confirmed by PID/start-time identity and live membership in that owned process group under the caller's context plus one teardown grace; zombies and reused group IDs are excluded. A descendant that calls `setsid`/`setpgid` leaves this ownership boundary; the legacy full-tree supervisor described by historical S-237 is frozen with kb-runner and does not change clikit's process-group contract. Successful completion means no live member of the owned process group remains; if live members remain, the wait returns a typed error naming the group and survivor PIDs within that bound. Root-identity and member observations are bounded by that same context-plus-grace limit; a blocked observation returns a typed error naming the process PID and observation. If root identity is unavailable, no member-ownership claim is made. An empty member snapshot or a reused leader identity latches the group as gone, and no later process-group snapshot can reclassify it as live. `Started.Wait` is a single-call operation like `exec.Cmd.Wait`; every concurrent or later call returns a typed error naming the root PID immediately, without waiting on the first caller's context. |
| S-261.7 | Run the kb-create Go suite with a fresh `HOME`, including a test that fails after starting an installed supervisor and a test that classifies install-root targets while another test runs concurrently | Every test that starts a host, supervisor, fakehost, or helper process registers process-tree teardown before it can fail; after the suite, the process audit reports no remaining test-owned child. Install tests resolve their service ports from test-scoped Gateway allocations rather than the default service graph ports, so concurrent lanes do not collide on default ports. |
| S-261.8 | In a fresh checkout after dependencies are installed and before any build, run `node core/plugin-runtime/src/platform-resolve/node-engine.mjs --required-major package.json` | The selector exits 0 and prints the Node major required by the root manifest; it does not require any package `dist` output. The kb-devkit Node policy check rejects selector import graphs that resolve to build output or outside-workspace dependencies. |
| S-261.9 | Run the clikit, kb-runner, and kb-devkit Go tests under host load with `KB_TEST_DEADLINE_SCALE` set | Suite results do not depend on host load. A test deadline failure reports its configured budget, elapsed time, and observed host load. |
| S-261.10 | Run `node scripts/ci/delivery-metrics.mjs --since <date> --baseline scripts/ci/delivery-metrics.baseline-2026-11-12.json` against the repository | The tool reads only GitHub (`gh api` GET requests) and prints JSON followed by a Markdown table for the window: PR lead time (created → merged, and first commit → merged) for `agent/` PRs with p50, p90 and n; merged agent PRs and master commits per day; each open stream PR with its age; for `CI (PR)` runs the queue, run and total wall time (p50, p90), the five slowest jobs by p50, and the red rate; the builds per run with devkit's own `cached`/`scheduled` totals and hit rate parsed from job logs; and the share of runs that queued over 5 minutes. Every baseline value carries a `source` citing the audit file and section, and the table shows the delta against it. A log GitHub no longer serves is counted as unavailable in the output, never skipped silently. An unknown flag or an unparseable `--since` exits non-zero with a message naming it. |

| S-261.11 | Run `kb-dev start gateway --config <temporary-devservices.yaml> --net-offset 0 --json` when an isolated Node service fails before readiness; inspect the structured error envelope | The command exits non-zero with `KB_RUNTIME_COMMAND_FAILED` and includes a structured `data` result containing `ok: false`, the failed service action, an allowlisted error code, and the local log path. Arbitrary action error text and log contents are absent from JSON. Human output retains its existing diagnostic details. |
| S-261.12 | Push a commit to `master`, then inspect its partial CI result and the next nightly report; also run nightly manually from a verification branch | The master push runs dependency hygiene immediately. Full master CI, installer journeys, platform E2E, and installed smoke run in the nightly workflow against its exact triggering source SHA. The full workspace standards check on master and in a full nightly workflow call compares findings against the committed approved snapshot: new findings, unapproved snapshot additions, and resolved findings left in the snapshot fail. The check verifies that its checkout is the exact requested source SHA before reading the snapshot. A non-full candidate, including a manual CI run on another branch without `run-full`, keeps the strict direct workspace check. Nightly `test` and `test:cli` run the complete task scopes with `--no-cache`, including internal-tool tasks; source-built launcher E2E preserves its four named shards, exact per-shard test selections, local Verdaccio registry, and timeout. The report and artifacts retain results and fail closed if a required job or smoke evidence is missing or unsuccessful. Issue synchronization and previous-run comparison use only production runs on `master`; a verification-branch run still produces its report and evidence without creating, updating, or closing issues or changing the production comparison baseline. CI remains runnable in full with `workflow_dispatch`. |

## Evidence

Registry and environment tests cover S-261.1 through the local `go-module-suite` workspace check,
which reads the `go-binary` registry; the native workflow contract test covers S-261.2; the journey
scoreboard test uses the minimal x104-j86 fixture to cover structured root grouping for S-261.3, and
nightly issue-sync tests cover publication. Focused Go engine tests cover S-261.4 and S-261.5.
Clikit toolchain and devkit Go tests cover S-261.6. The kb-create process audit and concurrent
install-port regression tests cover S-261.7. The no-dist selector fixture and resolved-import policy
check cover S-261.8. Deadline helper tests and the suite environment contract cover S-261.9;
`scripts/ci/delivery-metrics.test.mjs` covers S-261.10 with recorded `gh api` fixtures (the live run
against the repository is quoted in the x292 report); the load-flake tests remain local test
evidence because they depend on host load and process-table access. The structured `kb-dev start
--json` allowlisted-error-code and no-log-content test covers S-261.11. The external GitHub macOS
smoke and nightly issue update are release evidence the orchestrator must observe on the backup
repository PR and nightly run. This case remains non-release until those external outcomes are
recorded.

## Round 2

The owner moved the Go module suite to local gates and specified a native macOS install from the reusable workflow's candidate artifact. The macOS container journey row was removed because GitHub macOS runners do not provide Docker.

## Round 3

The native macOS job delegates its setup to repository scripts shared with the container journey. A failing kb-devkit external check keeps the issue detail and rerun command in its JSON output.

## Round 5

The two TMPDIR variants use short roots at their real system locations. The suite checks that each root can fit a TSX Unix socket path before starting any Go package tests and reports `GO_SUITE_TMPDIR_SOCKET_PATH_TOO_LONG` when it cannot.

## Round 6

When a TMPDIR variant cannot fit the measured TSX socket path, its diagnostic includes a copyable command that reruns the same registered check or direct suite invocation with `TMPDIR=/tmp`.

## Round 7

The `child` package owns its process group, not descendants that leave it with `setsid` or `setpgid`; cancellation, identity-observation failure, and group confirmation all return within the caller's context plus one teardown grace.

## Round 8

The master partial-CI and nightly workflow contract tests cover S-261.12; they assert the exact SHA input, complete uncached task scopes, launcher shard contract, required report dependencies, production-only issue sync and history lookup, manual full CI path, and that checks without equivalent nightly coverage remain on master push.

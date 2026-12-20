---
name: kb-labs-journey
description: Author, audit, validate, and run KB Labs Journey specs and real binary-backed Go suites with tools/kb-journey. Use when adding or migrating E2E/Journey coverage, editing shards.yaml, inspecting kb.qa-case-run/v3 evidence, or diagnosing kb-journey gate workflows.
---

# KB Labs Journey

Use `tools/kb-journey` for KB Labs E2E and Journey verification. See [tools/kb-journey/README.md](../../../tools/kb-journey/README.md) for full schema and fixture details.

## Architectural boundaries

- **Keep YAML specs declarative.** Scenarios (`tools/kb-journey/suites/**/*.journey.yaml`, schema `kb.journey-spec/v1`) and composite steps (`tools/kb-journey/steps/*.step.yaml`, schema `kb.journey-step/v1`) must stay linear with strict known fields, a closed 10-primitive vocabulary (`cli`, `http`, `mcp`, `pty`, `auth`, `host`, `git`, `fs`, `logs`, `playwright`), and exact `${{ ... }}` references only. Never add conditionals, loops, expressions, sleeps, or raw shell binaries (`sh`, `bash`, `zsh`, etc.). Max `uses:` nesting depth is `1`.
- **Escalate non-linear flows to real Go suites.** PTY edge cases, update/rollback flows, `SIGKILL`/crash recovery, concurrency, and fault injection belong in binary-backed Go suites under `tools/kb-journey/suites/` (for example `suites/installer/real_wizard_pty_test.go` and `suites/installer/real_update_rollback_test.go` using `KB_CREATE_BIN`). Fake or simulated platform state claiming product cases is forbidden and enforced by `tools/kb-journey/internal/guard/guard_test.go`.
- **Use `clikit/proc/child` for Go process groups.** Go process-group/session attributes (`Setpgid`/`Setsid`) and Windows Job Object calls must go through `github.com/kb-labs/clikit/proc/child`. This is enforced by `tools/kb-devkit/internal/launchrail` (allowlisted owners: `tools/clikit/proc/child`, `tools/kb-journey/internal/primitives/pty`, `tools/kb-runner/internal/proc`; PR #924 is open to route `ManagedHost` through `clikit/proc/child`).
- **Keep live Studio specs unmocked.** Live E2E and Studio specs must not mock platform APIs, enforced by `e2e/studio/scripts/check-live-specs-unmocked.test.mjs`.
- **Use contract-derived fixtures.** Generate disposable fixtures at runtime via `tools/kb-journey/internal/fixtures` rather than committing static snapshots with hardcoded versions or paths.

## Operational workflow

Run commands from `tools/kb-journey` (build or run `./cmd/kb-journey`).

1. **Shards manifest (`tools/kb-journey/shards.yaml`, `kb.journey-shards/v1`).** Every `*.journey.yaml` under `suites/` belongs to exactly one shard:
   ```bash
   kb-journey list-shards --shards-file ./shards.yaml --suites-dir ./suites --json
   ```
2. **Validate specs, shards, and evidence:**
   ```bash
   kb-journey validate --spec ./steps --json
   kb-journey validate --shards-file ./shards.yaml --spec ./suites --steps-dir ./steps --json
   kb-journey validate --case-run ./reports/case-run.json --json
   ```
3. **Audit bidirectional case ↔ spec coverage:**
   ```bash
   kb-journey audit \
     --spec ./suites \
     --steps-dir ./steps \
     --scenarios-dir ../../docs/qa/scenarios \
     --fail-on-stale \
     --fail-on-unused-steps \
     --json
   ```
   Pass `--legacy-journey-dir ../../e2e/journey` when tracking Python → YAML migration. Expect zero stale claims, zero unused composite steps, and no duplicate step claims across suites.
4. **Run a shard or single spec:**
   ```bash
   kb-journey run --shard <name> --shards-file ./shards.yaml --steps-dir ./steps --mode local --report-dir ./reports
   kb-journey run --spec ./suites/<area>/<spec>.journey.yaml --steps-dir ./steps --mode local --report-dir ./reports
   ```
   Use `--provision-from <snapshot-dir>` to CoW-clone an isolated `ManagedHost` (with automatic teardown on exit; optional `--platform-root` or `--install-root`) and `--timing-out <file.json>` to record `provisionMs`, `bootMs`, `executeMs`, `teardownMs`, and `totalMs`.
5. **Snapshots:** `kb-journey snapshot create --root <dir> --out <dest> --format tar.zst|cow` and `kb-journey snapshot restore --src <src> --root <dir> --format tar.zst|cow`. *(Note: `snapshot inspect` is not yet on `origin/master`; tracked in open PR #920.)*
6. **Evidence (`kb.qa-case-run/v3`).** Reports use `additionalProperties: false` and are also emitted wrapped as `kb.service-journey/v1`. Validate strictly with `kb-journey validate --case-run <file.json> --report-dir <dir> --json` (do not bypass schema or digest checks). *(Note: additional shard/OS filtering and fail-closed v3 evidence gating are tracked in open PR #923.)*

## CI gate workflows

- [kb-journey gate](../../../.github/workflows/kb-journey-gate.yml) (`workflow_dispatch` / `workflow_call`): builds `kb-journey`, validates `./steps`, `./suites`, and `./shards.yaml`, runs `kb-journey audit --fail-on-stale --fail-on-unused-steps`, runs `go test -race`, and fans out the parallel shard matrix.
- [kb-journey live gate](../../../.github/workflows/kb-journey-live-gate.yml) (`workflow_dispatch` / `workflow_call`): cross-compiles `kb-journey` and `kb-create` for `linux/amd64` and `darwin/arm64` via `scripts/ci/kb-journey-prepare-snapshot.mjs`, executes parallel OS shards (all 8 shards on Linux; `foundation`, `foreign-repo-smoke`, `studio-live` on macOS), and summarizes critical path. *(Note: explicit `mode: validate|live` and `shard_filter`/`os_filter` workflow inputs are tracked in open PRs #920 and #923.)*

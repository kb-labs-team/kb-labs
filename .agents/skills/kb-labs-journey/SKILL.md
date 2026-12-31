---
name: kb-labs-journey
description: Author, audit, validate, and run KB Labs Journey specs and real binary-backed Go suites with tools/kb-journey. Use when adding or migrating E2E/Journey coverage, editing shards.yaml, inspecting kb.qa-case-run/v3 evidence, or diagnosing kb-journey gate workflows.
---

# KB Labs Journey

Use `tools/kb-journey` for KB Labs E2E and Journey verification. See [tools/kb-journey/README.md](../../../tools/kb-journey/README.md) for full schema and fixture details.

## Architectural boundaries

### Test layer boundaries

| Layer | Where | What belongs here | What does NOT belong here |
|---|---|---|---|
| **Unit & In-Process Integration** | `<pkg>/__tests__`, Go `*_test.go`, `services/host/app/src/__tests__/secured-host-smoke.integration.test.ts` | Pure logic, parsers, schemas, security unit checks, single-service & in-process host perimeter smoke (<10s, runs on every PR). | Full browser UI flows, Docker compose stacks, `kb-create install` from tarball/registry. |
| **Domain E2E** | `e2e/<domain>/` (Playwright against pre-booted secured Docker platform) | Single-domain HTTP/WS/SSE/MCP/UI **contracts, edge cases, status codes (`400`/`401`/`403`/`404`/`409`/`429`), RBAC/permissions, multi-tenant isolation, CSRF/OAuth/cookies, Studio widget rendering**. | `kb-create` install/upgrade/rollback, fresh-machine bootstrap, cross-release compatibility. |
| **User Journeys (canonical)** | `tools/kb-journey/suites/**/*.journey.yaml` & Go suites | **End-to-end user lifecycle from a clean machine** (`S-###` release cases): `kb-create install` (local & secured), upgrade/rollback/doctor, `kb marketplace install/sync`, authoring/linking a local plugin, real CLI + Studio chains (`commit`, `workflow`, `mind`, `ops`) across Linux & macOS. | Exhaustive HTTP status-code matrices or low-level API edge cases (those live in Domain E2E or integration tests). |
| **Legacy Python Journey** | `e2e/journey/` | **FROZEN** — keep existing cases passing until Stage 3 Go `kb-journey` cutover deletes it. | **NO new tests, fixtures, or step modules ever.** |

- **Keep YAML specs declarative.** Scenarios (`tools/kb-journey/suites/**/*.journey.yaml`, schema `kb.journey-spec/v1`) and composite steps (`tools/kb-journey/steps/*.step.yaml`, schema `kb.journey-step/v1`) must stay linear with strict known fields, a closed 10-primitive vocabulary (`cli`, `http`, `mcp`, `pty`, `auth`, `host`, `git`, `fs`, `logs`, `playwright`), and exact `${{ ... }}` references only. Never add conditionals, loops, expressions, sleeps, or raw shell binaries (`sh`, `bash`, `zsh`, etc.). Max `uses:` nesting depth is `1`.
- **Escalate non-linear flows to real Go suites.** PTY edge cases, update/rollback flows, `SIGKILL`/crash recovery, concurrency, and fault injection belong in binary-backed Go suites under `tools/kb-journey/suites/` (for example `suites/installer/real_wizard_pty_test.go` and `suites/installer/real_update_rollback_test.go` using `KB_CREATE_BIN`). Fake or simulated platform state claiming product cases is forbidden; `tools/kb-journey/internal/guard/guard_test.go` runs static Go AST checks to catch syntax-only `exec.Command(..., "--check")`, unexecuted/discarded `_ = exec.Command(...)`, uninvoked nested closures, constructor-only `host.NewSession`/`http.NewRequest*`, unrecognized `.Do` selectors like `sync.Once.Do`, abandoned `Flow` builders, and common `Step`/`Flow.Run` callbacks without observable real-harness or recognized HTTP/net client calls (this is a static AST guardrail, not full semantic/dataflow verification).
- **Use `clikit/proc/child` for Go process groups.** Go process-group/session attributes (`Setpgid`/`Setsid`) and Windows Job Object calls must go through `github.com/kb-labs/clikit/proc/child`. This is enforced by `tools/kb-devkit/internal/launchrail` (allowlisted owners: `tools/clikit/proc/child`, `tools/kb-journey/internal/primitives/pty`, `tools/kb-runner/internal/proc`; PR #924 is open to route `ManagedHost` through `clikit/proc/child`).
- **Zero mocks in all E2E and Journey specs.** All `e2e/**` and `tools/kb-journey/**` tests must exercise real KB Labs services without mocking APIs/WS/UI or bypassing UI buttons with `fetch()`/`request.*`, enforced by `scripts/checks/check-e2e-zero-mocks.mjs` (shrinking burnlist) and `e2e/studio/scripts/check-live-specs-unmocked.test.mjs`. See [protective-testing-and-zero-mock-e2e.md](../../../docs/standards/protective-testing-and-zero-mock-e2e.md).
- **No-Potemkin per-scenario guard.** Every scenario inside a `*.journey.yaml` spec must include both a product-invoking step and a substantive assertion (or `playwright` step) — rejecting inline `marketplace install`, pure `fs`/`git` setup, `--help`, `/health`, and empty or `noSecret`-only `expect` blocks. Enforced by `TestNoPotemkinJourneySpecs` in `tools/kb-journey/internal/guard/guard_test.go`. For `S-396`, `S-396.6` scopes the CLI plan/validation contract and `S-396.7` scopes the Studio Releases 3-step `Plan → Verify → Approve & Ship` UI journey.
- **Use contract-derived fixtures and the shared external-service pool.** Generate disposable fixtures at runtime via `tools/kb-journey/internal/fixtures` rather than committing static snapshots with hardcoded versions or paths. When a Journey needs external 3rd-party wire protocols (`llm`, `github`, `s3`, `telegram`, `netproxy`, `releases`), use the shared Go pool `tools/kb-testservices` (`kb.test-services/v1`) — strictly external protocols only (`releases` serves `/release-index.json`, optional `/release-index.json.sig`, runtime index swaps via `POST /v1/instances/{id}/releases/index`, and traversal-safe static artifacts under `rootDir`; AWS SigV4 HMAC-SHA256 + body SHA-256 for ordinary signed payloads in `s3` with `UNSIGNED-PAYLOAD`/`STREAMING-*` skipping body-digest recomputation; strict persisted entities and GraphQL `enablePullRequestAutoMerge` root mutation with parsed input/inline `mergeMethod` variable-binding, requiredness, and enum validation in `github`; race-free snapshot encoding in `github`/`telegram`; dynamic secret redaction; and fail-closed `Verify()` on 500-event ring eviction), with zero internal KB Labs backdoors.
- **Live acceptance gate (no synthetic-only merges).** A user-facing feature is NOT accepted or mergeable until it has been exercised in a real live run against running services/binaries (proving end-to-end behavior and post-action liveness beyond `/health 200`) and covered by a real-data Journey using live services and `tools/kb-testservices`, recorded in the PR's `## Live Verification & Real-Data Journey` section.

## Operational workflow

Run commands from `tools/kb-journey` (build or run `./cmd/kb-journey`).

1. **Shards manifest (`tools/kb-journey/shards.yaml`, `kb.journey-shards/v1`).** Every `*.journey.yaml` under `suites/` belongs to exactly one shard (shard `topology`/`platforms`/`fixtures` routing metadata is deferred until CI routing and secret-free secured reprovisioning are implemented):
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
5. **Snapshots:** `kb-journey snapshot create --root <dir> --out <dest> --format tar.zst|cow` and `kb-journey snapshot restore --src <src> --root <dir> --format tar.zst|cow`. `tools/kb-journey/internal/snapshot/snapshot.go` enforces a fail-closed secret guard during snapshot creation (single-read byte validation for archive/copy and staged re-validation before publication for CoW/copy) rejecting `*.key`, `.env`, and `.env.*` (allowing `.env.example`, `.env.sample`, and `.env.template`). For `secretstate` private records, identity-only `secret-state.json` records (`installation.id`) are allowed, while secret-bearing, bootstrap-state, or malformed records and interrupted-write temp files (`.secret-state-*`, `.secret-state.json.tmp-*`) fail closed. Secured-topology snapshot reprovisioning is deferred until `kb-create` suppresses initial password logging and `snapshot` handles fresh per-run secrets. *(Note: `snapshot inspect` is not yet on `origin/master`; tracked in open PR #920.)*
6. **Evidence (`kb.qa-case-run/v3`).** Reports use `additionalProperties: false` and are also emitted wrapped as `kb.service-journey/v1`. Validate strictly with `kb-journey validate --case-run <file.json> --report-dir <dir> --json` (do not bypass schema or digest checks). *(Note: additional shard/OS filtering and fail-closed v3 evidence gating are tracked in open PR #923.)*

## CI gate workflows

- [kb-journey gate](../../../.github/workflows/kb-journey-gate.yml) (`workflow_dispatch` / `workflow_call`): builds `kb-journey`, validates `./steps`, `./suites`, and `./shards.yaml`, runs `kb-journey audit --fail-on-stale --fail-on-unused-steps`, runs `go test -race`, and fans out the parallel shard matrix.
- [kb-journey live gate](../../../.github/workflows/kb-journey-live-gate.yml) (`workflow_dispatch` / `workflow_call`): cross-compiles `kb-journey` and `kb-create` for `linux/amd64` and `darwin/arm64` via `scripts/ci/kb-journey-prepare-snapshot.mjs`, executes parallel OS shards (all 8 shards on Linux; `foundation`, `foreign-repo-smoke`, `studio-live` on macOS), and summarizes critical path. *(Note: explicit `mode: validate|live` and `shard_filter`/`os_filter` workflow inputs are tracked in open PRs #920 and #923.)*

# `kb-journey`

Unified Go E2E and Journey runner for KB Labs. `kb-journey` executes both complex Go Journey suites and strictly constrained, declarative YAML specs, emitting validated `kb.qa-case-run/v3` evidence records and redacted failure diagnostic bundles.

## Architecture

`kb-journey` consists of four layers:

1. **Go Core (`internal/cases`, `internal/diag`, `internal/host`, `internal/snapshot`, `internal/registry`, `internal/playwright`)**
   - `internal/cases`: Step/Suite DSL (`Require`/`Provide`), strict writers/validators for `kb.qa-case-run/v3` (`additionalProperties: false`) and `kb.service-journey/v1`.
   - `internal/diag`: Three-layer secret redaction and failure diagnostic bundles (`summary.json`, `host-window.jsonl`, `host-residue.log`, `redacted-config.jsonc`, `invocations.jsonl`).
   - `internal/host`, `internal/snapshot`, `internal/registry`, `internal/playwright`: Isolated host layout, deterministic `tar.zst`/CoW snapshots, candidate provenance verification, and Playwright JSON report conversion.
2. **Primitive Adapters (`internal/spec.PrimitiveExecutor`)**
   - Executes a closed vocabulary of 10 primitives: `cli`, `http`, `mcp`, `pty`, `auth`, `host`, `git`, `fs`, `logs`, `playwright`.
   - `internal/spec` depends only on the `PrimitiveExecutor` interface so spec parsing, validation, and testing stay decoupled from runtime adapters.
3. **Declarative YAML Journey Specs (`*.journey.yaml`, schema `kb.journey-spec/v1`)**
   - Linear, readable scenarios modeled after GitHub Actions workflows.
   - Every scenario MUST claim at least one product case ID (`cases: [S-###.n|PC-###.n]`).
   - Executes through `internal/cases.Suite`, automatically producing strict `kb.qa-case-run/v3` claims and failure bundles.
4. **Composite Reusable Steps (`steps/*.step.yaml`, schema `kb.journey-step/v1`)**
   - Reusable, typed building blocks called from a scenario via `uses: steps/<name>` with `with: { ... }`.
   - Declare typed `inputs` (`string`, `int`, `bool`, `list`), explicit `outputs` (`value: "${{ steps.<id>.out.<k> }}"`), and primitive-only `steps`.
   - Starter composite steps live in [`steps/`](./steps/):
     - [`steps/auth-login.step.yaml`](./steps/auth-login.step.yaml)
     - [`steps/install-plugin.step.yaml`](./steps/install-plugin.step.yaml)
     - [`steps/create-foreign-repo.step.yaml`](./steps/create-foreign-repo.step.yaml)

## The Hard 70/30 Rule

| Use declarative YAML (`*.journey.yaml` + `steps/*.step.yaml`) — ~70% | Use Go suites (`suites/**/*.go`) — ~30% |
| --- | --- |
| Linear multi-step user journeys | PTY edge cases and interactive terminal state |
| Setup/login/install/repo creation flows | `SIGKILL` / crash recovery and restart loops |
| HTTP, CLI (direct argv), Git, FS, MCP, log checks | Concurrency, races, and parallel load |
| Typed assertions (`exitCode`, `status`, `contains`, `notContains`, `equals`, `jsonPath`, `noSecret`) | Fault-injection state machines and retries |
| Reusing common flows via `uses: steps/<name>` | Cryptography, provenance, and custom binary protocols |

If a scenario does not fit cleanly into a straight line of primitive calls and reusable composite steps, it belongs in Go.

## Hard Anti-Turing-Complete Guardrails

Every `*.journey.yaml` and `*.step.yaml` file is validated against strict structural and security boundaries before execution:

1. **Strict schema decoding**: `yaml.Decoder.KnownFields(true)` rejects unknown keys immediately with file/line/field context. Multi-document YAML, anchors, aliases, merge keys (`<<`), and duplicate keys are rejected.
2. **Closed primitive vocabulary**: Each step declares `id` (optional unless referenced), `name`, optional `cases`, optional `auth` (`{role, mode}`), optional `expect`, and **exact one** action key from:
   `cli`, `http`, `mcp`, `pty`, `auth`, `host`, `git`, `fs`, `logs`, `playwright`, `uses`.
   (`with:` is only permitted alongside `uses:`.)
3. **Forbidden keys at any AST depth**:
   `if`, `else`, `elif`, `for`, `foreach`, `while`, `loop`, `switch`, `case`, `match`, `eval`, `exec`, `script`, `expr`, `shell`, `bash`, `sh`, `sleep`, `delay`, `wait_ms`, `goto`, `return`, `function`, `fn`, `macro`, `template`, `matrix_expr`.
   *(Note: plural `cases` for mandatory claim IDs is allowed; singular `case` is forbidden.)*
4. **No raw shell execution**: `cli` steps must invoke binaries directly as argv arrays. Binaries whose basename is `sh`, `bash`, `zsh`, `dash`, `fish`, `powershell`, or `cmd` are rejected both statically during validation and dynamically after interpolation.
5. **Zero-expression `${{ ... }}` interpolation**: Only exact references are allowed:
   - `${{ vars.<ident> }}`
   - `${{ inputs.<ident> }}` (inside `*.step.yaml` only)
   - `${{ steps.<step-id>.out.<key> }}` (earlier step ID in the same scope only)
   - `${{ auth.<field> }}` (`role`, `mode`, `token`, `cookie`, `email`, `tenantId`, `origin`, `storageStatePath`)
   - `${{ env.<VAR_NAME> }}`
   All operators, functions, brackets, pipes, ternaries, backticks, `$()`, and forward references are rejected.
6. **Max `uses` nesting depth = `1`**: A scenario may call `uses: steps/<name>`, and a `*.step.yaml` file may **never** contain `uses:`.
7. **Mandatory case claims**: Every scenario in `*.journey.yaml` must have a non-empty `cases` array matching `^(S|PC)-\d+(\.\d+)?$`.

## Anti-Goals & Escalation Rule

**Never add `if`, `for`, loops, conditionals, expressions, template functions, sleeps, or shell escapes to YAML specs.**

When a future test or agent needs branching, polling loops, dynamic retries, fault injection, or shell-like scripting:

1. **Stop** — do not extend the YAML schema or weaken `internal/spec/validate.go`.
2. **Escalate to Go** — implement the scenario as a typed Go suite using `internal/cases.Suite` and existing Go primitives.
3. Keep declarative YAML specs strictly linear, auditable, and boring.

## Contract-Derived Fixtures Only

Tests must generate **regenerable, contract-derived fixtures** at runtime via `internal/fixtures` — never commit hand-maintained static JSON snapshots or hardcoded KB Labs version strings/layout paths that rot on version bumps.

- Load live versions and layout paths via `fixtures.LoadContracts(repoRoot)` (reads `tools/kb-create/v2/contracts/platform-layout.json`, `cli/bin/package.json`, and `core/platform/package.json` if present).
- Materialize fresh disposable fixtures into `t.TempDir()` using `WriteForeignRepo`, `WritePluginFixture`, `WriteProjectsRegistry`, and `WriteReleaseIndexFixture` (sealed via `catalog.Seal`).
- Use `fixtures.StripVolatileFields` when comparing runtime outputs so assertions stay **100% strict** on every contract and behavioral field without failing on timestamps, PIDs, correlation/request IDs, or durations.

## CLI Usage

```bash
# Validate a single spec, a single composite step, or a directory
kb-journey validate --spec ./steps
kb-journey validate --spec ./my-flow.journey.yaml --steps-dir ./steps

# Run a declarative spec (requires registered PrimitiveExecutor adapters)
kb-journey run --spec ./my-flow.journey.yaml --steps-dir ./steps --mode local --report-dir ./reports

# Enforce zero silent host errors / dead-lettered jobs / local KB_AUTH_REQUIRED loops
kb-journey run --spec ./my-flow.journey.yaml --steps-dir ./steps --mode local --install-root <root> --assert-host-log-clean
# Negative-path specs can allowlist expected entries:
#   --allow-host-error-code KB_PROJECT_REGISTRY_CORRUPT --allow-host-log-message "expected failure"

# Existing Go suite, Playwright bridge, snapshot, and validation commands remain unchanged
kb-journey list --json
kb-journey run --suite smoke --mode local --report-dir ./reports
kb-journey validate --case-run ./reports/case-run.json --json
```

## Bidirectional Coverage Audit (`kb-journey audit`)

`kb-journey audit` builds a deterministic, sorted `kb.journey-audit/v1` map linking product cases in `docs/qa/scenarios/` to declarative YAML specs (`*.journey.yaml`), composite steps (`steps/*.step.yaml`), and optional legacy Python tests (`e2e/journey/*.py`):

- **Forward (`forward.uncoveredReleaseSteps`)**: active or planned `release: true` case steps (`S-###.n` / `PC-###.n`) with zero `kb-journey` YAML claims.
- **Reverse (`reverse`)**:
  - `staleClaims`: YAML claims pointing to unknown, `deprecated`, or `retired` cases/steps.
  - `unusedSteps`: `*.step.yaml` composite steps not referenced by any `uses:` in `--spec`.
  - `duplicateYamlClaims`: step IDs claimed in more than one YAML scenario.
  - `migratedFromLegacy`: step IDs claimed in both `--legacy-journey-dir` Python files (excluding `test_*.py`) and `*.journey.yaml` specs so retired Python coverage can be removed safely.

```bash
kb-journey audit \
  --spec ./suites \
  --steps-dir ./steps \
  --scenarios-dir ../../docs/qa/scenarios \
  --legacy-journey-dir ../../e2e/journey \
  --fail-on-stale \
  --fail-on-unused-steps \
  --json
```

## Development

```bash
go vet ./internal/spec/... ./cmd/...
go test -v -count=1 ./internal/spec/... ./cmd/...
```

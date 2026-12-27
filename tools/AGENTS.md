# `tools/` — Go Tooling, Installer, DevKit & Journey (`T1` / `T2`)

Extends root [AGENTS.md](../AGENTS.md). See [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md).

## Hard Rules

- **Go module DAG:** `tools/clikit` is the sole shared Go foundation. Do not cross-import sibling Go CLI modules (`kb-create`, `kb-dev`, `kb-devkit`, `kb-deploy`, `kb-monitor`, `kb-env`, `kb-journey`).
- **Process supervision:** All `Setpgid` / `Setsid` / Job Object spawning must go through `github.com/kb-labs/clikit/proc/child` (enforced by `kb-devkit` launchrail).
- **Journey truth (`tools/kb-journey/`):** Zero mocks of KB Labs APIs/UI/WS; assert real JSON payloads, exit codes, error codes, and side effects rather than only HTTP `200` or `noSecret: true`.
- **Agent guidance sync:** After editing any canonical `AGENTS.md`, `.agents/skills/**`, or `.agents/skill-sync.json`, run `go -C tools/kb-devkit run . sync --source agent-guidance` and verify `--check --verbose` reports no drift.
- **No accidental secret matches:** Construct synthetic test tokens dynamically in tests rather than embedding literal secret-like prefixes.

## Testing

- Run targeted module tests with `go -C tools/<module> test ./...`.
- Tag scenario-backed Go tests with `// case: S-###.n` directly above `func TestXxx(t *testing.T)`.
- Validate Journey claim alignment with `node ./cli/bin/dist/bin.js qa cases validate --json`.

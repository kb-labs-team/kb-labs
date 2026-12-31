---
id: S-485
title: Agents — CLI end-to-end workflows, streaming, signals and diagnostic parity
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [cli, api, agent]
---

## User value

As a developer using the terminal or automation pipelines I can run, inspect, manage, compact and diagnose agent sessions through `kb agent` commands with clean JSON contracts, reliable signal/timeout handling, and full continuity with Studio.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] In `local` mode, a deterministic provider and a deterministic mock `codex` executable configured via `plugins.agents.backends.codex.binaryPath`.
- [ ] Separate runs for `local` and `secured` modes where noted.

## Steps

| # | Action | Expected |
|---|---|---|
| S-485.1 | Run `kb agent run` in an interactive TTY and with `--json` / piped stdout across `--task`, `--mode=execute\|plan\|edit\|debug`, `--tool-policy=ask\|auto\|full`, `--tier`, `--reasoning-effort`, and `--budget`. | Interactive TTY streams readable progress cleanly. `--json` emits a valid structured JSON envelope on stdout with zero stray log lines polluting JSON output. Exit code is `0` on completion. |
| S-485.2 | Run `kb agent run --mode=plan --task="Add caching" --complexity=medium`, then repeat with `--approve`, and finally `--approve --execute`. | Plan-only mode outputs the execution plan with zero filesystem side effects. `--approve` approves without executing until `--execute` is explicitly supplied. |
| S-485.3 | Run `kb agent run --backend=codex --worktree --source-ref <valid-ref>`, then test invalid values for `--tool-policy`, `--backend`, and `--source-ref`. | Valid run executes on the selected backend inside an isolated worktree. Invalid flag values exit non-zero with a typed ADR-0049 error code and actionable hint without creating orphaned sessions or worktree directories. |
| S-485.4 | Run `kb agent run --timeout=2` against a long-running deterministic task, and separately send `SIGINT` (`Ctrl+C`) mid-tool-call. | `--timeout=2` aborts cleanly with exit code `124`, marks the session `interrupted`, and leaves zero orphan child processes. `SIGINT` terminates the managed process group cleanly (`clikit/proc/child` / runner stop) and persists `interrupted` status. |
| S-485.5 | Pipe a prompt via stdin (`echo "Summarize README" \| kb agent run --json`), test a large prompt payload, and invoke `kb agent run --json` with neither `--task` nor stdin. | Piped stdin runs normally when `--task` is omitted. Empty input (no `--task`, empty stdin) fails fast with a clear ADR-0049 validation error and non-zero exit code without starting a run. |
| S-485.6 | Run `kb agent backends list --json` and `kb agent backends verify codex --json` across `ready`, `needs_login`, `unavailable`, `timeout`, and `secured` (`403`) states. | Each command returns deterministic status fields and exit codes matching the Studio REST endpoints. In `secured` mode, `list` exposes only `native` with zero host `PATH` probing and `verify` rejects with `403`. |
| S-485.7 | Run `kb agent sessions list [--origin=...] [--status=...] [--archived] [--limit=...] --json`, `show`, `archive`, `restore`, and `delete --session-id <id>` (both without `--yes` and with `--yes`). Also run `kb agent history list --session-id <id> --json`. | Session management commands mirror Studio CRUD and enforce `409` on active runs and `403` on protected automation sessions for `developer`. `delete` without `--yes` requires confirmation (or fails closed non-interactively). `kb agent history list` continues to return file-change history unchanged. |
| S-485.8 | Run `kb agent slash run --command /help --json`, then `kb agent slash run --command "/compact preserve paths" --session-id <id> --json`, followed by `--proposal-id <pid> --decision decline` and `--decision apply`. | `/help` lists available commands in JSON. `/compact` produces a reviewable proposal without mutating context; `decline` preserves context unchanged; `apply` compacts context and updates session usage matching Studio's compaction lifecycle. |
| S-485.9 | Run `kb agent trace stats show`, `list`, `iteration show`, `context show`, and `doctor` (`--task-id <id> --json`), plus `kb agent quality report show --session-id <id> --json` on both Native and Codex CLI runs. | All trace and quality commands succeed against the new no-legacy session schema with valid JSON output, accurate token/timing/tool metrics, and zero legacy schema errors. |

## References

- [ADR-0049](../../adr/0049-unified-error-envelope-and-catalog.md)
- [ADR-0073](../../adr/0073-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-475](./S-475-agent-harness-onboarding-and-cli-backends.md), [S-476](./S-476-agent-session-ownership-origin-and-deletion.md), [S-477](./S-477-agent-session-net-diff-and-worktree-handoff.md)

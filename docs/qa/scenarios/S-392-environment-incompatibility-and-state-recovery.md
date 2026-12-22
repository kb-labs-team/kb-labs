---
id: S-392
title: Environment incompatibility detection, interrupted state recovery, and plugin shadowing diagnostics
persona: platform-operator
area: install
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Users running KB Labs on unsupported toolchains, restricted or unusual filesystem paths, conflicting CLI shims, crashed installs, stale locks, corrupt registry indexes, shadowed workspace plugins, or missing secrets receive clear, secret-free diagnostics and deterministic self-healing via `kb-create doctor --fix`.

## Prerequisites

- [ ] Node.js 22+ and Go toolchain for exercising `kb-create` launcher and discovery tests in isolated temporary `HOME`, `XDG_DATA_HOME`, and project directories.
- [ ] Fixtures simulating incompatible Node/pnpm shims, foreign `~/.local/bin/kb` binaries, read-only state roots, corrupt JSON state files, and duplicate plugin IDs across workspace and platform roots.

## Steps

| # | Action | Expected |
|---|---|---|
| S-392.1 | Run `kb-create install --json` and `kb-create doctor --json` with (a) Node `<22` on `PATH`, (b) Node `24` with Corepack enabled but no active `pnpm` binary, and (c) `pnpm` absent from `PATH`. | Each run fails fast before mutating the platform root with `KB_INSTALL_TOOLCHAIN_UNSUPPORTED`, non-zero exit code, exact detected binary/version details, and an actionable hint naming the required Node version or `pnpm` installation/activation step. No raw stack trace or partial receipt is written. |
| S-392.2 | Place a foreign executable or broken symlink at `~/.local/bin/kb` (not owned by the active `kb-create` installation), then run `kb-create install --json` and `kb-create doctor --fix --json`. | `kb-create` refuses to silently overwrite or delete a foreign `~/.local/bin/kb` shim, reports the conflicting path and ownership mismatch clearly with remediation guidance, and only replaces or repairs a broken shim owned by the target installation root. |
| S-392.3 | Run `kb-create install --json` and workspace CLI discovery against (a) a read-only `$HOME` or `$XDG_DATA_HOME`, (b) a project path containing spaces and Unicode characters (for example `My Project — тест`), and (c) a macOS symlinked temp path such as `/var/folders/...` resolving to `/private/var/folders/...`. | Case (a) exits non-zero with `KB_HOST_STATE_DIR_UNWRITABLE` (or equivalent typed filesystem error) naming the unwritable path and hint without crashing or creating corrupt partial state. Cases (b) and (c) normalize canonical real paths consistently across receipts, `gateway-roots.json`, project registry, and host startup without double-registration, broken shell quoting, or path-comparison mismatches. |
| S-392.4 | Send `SIGKILL` to `kb-create install` or `kb-create update` mid-operation (leaving an incomplete journal, lock, or staged directory), then run `kb-create doctor --json` followed by `kb-create doctor --fix --yes --json`. | `kb-create doctor` detects the interrupted operation and reports the exact recovery plan without fabricating secrets or masking a still-running host (`KB_INSTALL_RECOVERY_HOST_RUNNING`). `kb-create doctor --fix --yes` cleans or rolls back incomplete state cleanly, restores a consistent receipt, and leaves the installation healthy or cleanly ready for retry. |
| S-392.5 | Corrupt or truncate `$XDG_DATA_HOME/kb-create/gateway-roots.json`, leave an orphaned `operation.lock` with no live owner, and leave a stale `host.pid` referencing a dead process PID; then run `kb-create doctor --json` and `kb-create doctor --fix --yes --json`. | Diagnostics explicitly distinguish corrupt `gateway-roots.json` (`KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE`), stale/unsupported `operation.lock` (`KB_INSTALL_OPERATION_IN_PROGRESS` or `KB_HOST_OPERATION_LOCK_UNSUPPORTED`), and dead `host.pid` (`KB_HOST_PROCESS_IDENTITY_STALE`). `doctor --fix --yes` quarantines or repairs the corrupt registry, clears verified-stale lock/PID metadata safely, and never kills an unrelated reused PID. |
| S-392.6 | Register a workspace project containing a built plugin `dist/` with the same plugin ID as an already-installed platform plugin, then run plugin discovery / Studio host startup and inspect discovery diagnostics. | Discovery emits a typed `ENTITY_CONFLICT` diagnostic identifying the duplicate plugin ID and both source paths (workspace vs platform root) and clearly records which entry won precedence, instead of silently serving stale UI assets or failing with an unexplained runtime crash. |
| S-392.7 | Configure a provider or plugin requiring an environment or SOPS-managed secret (`OPENAI_API_KEY` or SOPS reference) that is missing or unreadable, then run `kb-create doctor --json` and invoke a command/request that depends on the secret. | `doctor` and the failing request report the missing or unreadable secret key name, source (`env` or `sops`), and exact configuration hint (without failing unrelated local providers), and never print any existing or partial secret values, tokens, or decryption keys in stdout, stderr, JSON envelopes, or `host.jsonl`. |

## Dependencies

- [tools/kb-create/v2/contracts/error.go](../../../tools/kb-create/v2/contracts/error.go) defines toolchain, state dir, lock, PID, gateway index, and recovery error codes.
- [tools/kb-create/v2/gateway/registry.go](../../../tools/kb-create/v2/gateway/registry.go) defines `gateway-roots.json` persistence and locking.
- [tools/kb-create/README.md](../../../tools/kb-create/README.md) documents `host.pid`, `supervisor.pid`, `operation.lock`, and recovery layout.
- [core/discovery/src/discovery-manager.ts](../../../core/discovery/src/discovery-manager.ts) emits `ENTITY_CONFLICT` for duplicate plugin IDs.
- [S-390](S-390-agent-secret-leak-guard.md) covers secret redaction rules across repo hooks, CLI, and workflow artifacts.

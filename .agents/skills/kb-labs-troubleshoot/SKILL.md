---
name: kb-labs-troubleshoot
description: Diagnose KB Labs installation, launcher, command discovery, or build failures. Use kb-labs-service-diagnostics for service, request, and plugin execution failures.
user-invocable: true
---

# Troubleshoot KB Labs

Establish the symptom, affected installation or checkout, exact command and error, and what changed. Preserve existing state and inspect evidence before attempting a fix. For installation or launcher issues start with:

```bash
kb-create status
kb-create doctor
```

For missing commands, inspect `kb --help`, the relevant group's help, and `kb marketplace plugins list`; verify registration and build state instead of assuming a stale cache. For service startup, request, plugin execution, or shutdown failures, use `kb-labs-service-diagnostics` if available, or inspect structured logs, and preserve logs before restarting. A workspace checkout may use `pnpm kb` and a machine-local `kb-dev` configuration; follow its local instructions.

For build failures, inspect the reported missing dependency and use the checkout's documented dependency-order build. Inspect existing worktree changes before modifying files. Do not kill unrelated processes, delete configuration or data, reinstall, or run repair options without establishing that the action is appropriate and within the user's authorization. Report evidence, uncertainty, the fix and verification; never expose secrets in diagnostics.

## Distribution, auth, and recovery defaults

- **Platform root and config defaults:** `--platform-root` is optional in `kb-create` (precedence: explicit `--platform-root` → `KB_PLATFORM_ROOT` → sole canonical root in `gateway-roots.json` → `~/kb-platform`; multiple registered roots fail closed). Prefer declarative JSON/YAML `kb-create --config <path>` for `install`, `plan`, `apply`, and `update`.
- **Distribution split (2026-12-20):** platform and adapters install from `https://registry.npmjs.org` (override explicitly with `--marketplace-npm-url` or `--registry`). Plugins route through the KB Labs Marketplace Registry (`kind: "registry"`, no silent fallback to npm).
- **4-plane auth separation:** platform machine credentials (`~/.kb/credentials.json`, origin-keyed), human sessions (`~/.kb/session.json`), registry/API tokens (`~/.kb/tokens.json`, mode `0600`, via `kb hub auth login|status|logout` and `kb auth tokens --gateway-url <url>`), and `KB_REGISTRY_TOKEN` override never cross-fallback between origins. Never print raw tokens during diagnostics.
- **Admin recovery & execution backend:** use `kb-create doctor --recover` for local installs, or offline `kb-gateway-recover` (bundled with `@kb-labs/gateway-app`) for Docker Compose / VPS deployments. Note that the `subprocess` execution backend is retired; one-shot CLI runs through `workerPool`.

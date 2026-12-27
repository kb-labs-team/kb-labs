# Architecture Boundaries

> Canonical reference updated 2026-12-27. Supersedes the 2026-03-17 multi-package plugin snapshot.

The KB Labs monorepo enforces strict downward dependencies across layers `L0..L7`, `T1`, and `T2`. Full rules live in the three canonical standards documents:

- [Architecture Layers and Dependencies (`L0..L7`, `T1`, `T2`)](./standards/architecture-layers-and-dependencies.md)
- [Code Anatomy, Readability, UI Kit & i18n Standards](./standards/code-anatomy-and-readability.md)
- [Protective Testing and Zero-Mock E2E](./standards/protective-testing-and-zero-mock-e2e.md)

## Current Boundary Model

| Category | Rule |
|---|---|
| `core/*` (`L0`, `L1a`, `L1b`) | Foundation contracts, runtime subsystems, and sole assembly owner (`core/runtime`). Zero `@kb-labs/sdk`, zero `@kb-labs/shared-testing*`, zero upward imports. |
| `sdk/*` (`L2a`) | Public extension SDK (`@kb-labs/sdk`, `@kb-labs/platform-client`). |
| `shared/*` (`L2b`) | Internal runtime helpers for `cli/*` and `services/*`, plus test-only `shared/testing*` (`devDependencies` above `core/*`). |
| `adapters/*` (`L3`) | Dynamic `L0` port implementations declared via `kb.adapter.manifest`. Zero sibling `L3 -> L3` or upward imports. |
| `services/*/*` (`L4a`) | Daemons and HTTP/WS/MCP APIs (`constants -> contracts -> core/engine -> api/runtime -> app/daemon`). |
| `cli/*` (`L4b`) | Platform CLI (`contracts`, `runtime`, `commands`, `scaffold/{contracts,core,entry}`, `bin`). |
| `plugins/<id>` (`L5`) | **One sealed package = one plugin** (`contracts -> core -> { cli, rest, jobs, studio }`). Imports `@kb-labs/sdk` and declared `peerDependencies` only. |
| `services/<domain>/studio` | Formal `Service-Owned Studio Remote` exception (`service-studio-plugin` in `devkit.yaml`, e.g. `services/workflow/studio`, `ADR-0072`). |
| `studio/*` (`L6`) | Studio host (`ui-core -> ui-kit -> { event-bus, hooks } -> { data-client, federation, plugin-tools, devtools } -> app / native`). |
| `sites/*`, `templates/*` (`L7`) | Marketing/docs sites (`defaultBuild: false`) and plugin/product templates. |
| `tools/*` (`T1`) | Go tooling with `tools/clikit` as the sole shared Go foundation. |
| `e2e/*`, `tools/kb-journey/*` (`T2`) | Live zero-mock verification against real KB Labs services. |

## Scoped Agent Instructions

Layer-specific rules are synced from each layer's `AGENTS.md` (with generated `CLAUDE.md` shims via `kb-devkit sync --source agent-guidance`):

- [core/AGENTS.md](../core/AGENTS.md)
- [sdk/AGENTS.md](../sdk/AGENTS.md)
- [adapters/AGENTS.md](../adapters/AGENTS.md)
- [services/AGENTS.md](../services/AGENTS.md)
- [plugins/AGENTS.md](../plugins/AGENTS.md)
- [studio/AGENTS.md](../studio/AGENTS.md)
- [tools/AGENTS.md](../tools/AGENTS.md)
- [e2e/AGENTS.md](../e2e/AGENTS.md)
- [infra/devkit/AGENTS.md](../infra/devkit/AGENTS.md)

## Mechanical Enforcement

Key checks wired in `devkit.yaml` and `scripts/checks/`:

- `plugin-boundaries` (`scripts/checks/check-plugin-boundaries.mjs`) — sealed plugin membership & import direction
- `platform-spawn` (`scripts/checks/check-platform-spawn.mjs`) — blocks `child_process` spawning of KB binaries from services/studio/daemons
- `e2e-zero-mocks` (`scripts/checks/check-e2e-zero-mocks.mjs`) — shrink-only burnlist blocking mocks, UI `fetch()` bypasses, and browser API monkeypatches
- `no-hardcoded-i18n` (`scripts/checks/check-no-hardcoded-i18n.mjs`) — blocks inline `ru ?` / `locale === 'ru' ?` Cyrillic UI strings
- `check-marketplace-lock` (`scripts/checks/check-marketplace-lock.mjs`) — lock hygiene & scope rules
- `new-tests` & `check-test-pyramid` — new-file test coverage & V3 CLI command handler tests

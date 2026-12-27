# `core/` — Foundation (`L0`), Runtime Subsystems (`L1a`), and Sole Assembly (`L1b`)

Extends root [AGENTS.md](../AGENTS.md). See [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md).

## Hard Rules

- **Zero upward dependencies:** `core/*` must never import `@kb-labs/sdk`, `shared/*`, `adapters/*`, `services/*`, `cli/*`, `plugins/*`, or `studio/*`.
- **Zero `@kb-labs/shared-testing*`:** Even in `devDependencies` and tests, never import `@kb-labs/shared-testing*` into any `core/*` package. Use `NoOpLogger` (`@kb-labs/core-platform/noop`), `InMemoryCache` (`@kb-labs/core-platform/inmemory`), and `node:fs` temp dirs.
- **Sole assembly owner:** Only `core/runtime` (`L1b`) may import `@kb-labs/plugin-execution-factory/construct`.
- **Contracts & errors:** Platform errors belong in `core/platform/src/error-envelope/errors.catalog.json` (`KB_*`) with English wire text and structured details (`ADR-0049`). Keep generated error catalogs in sync.
- **Sandbox & env projection:** Never leak host `process.env` secrets into plugin execution contexts or containers.

## Testing

- Unit tests live alongside source (`*.test.ts` / `*.spec.ts`) or under `src/__tests__/`.
- Never use `as any`, `@ts-ignore`, or `as unknown as ILogger`.
- Tag scenario-backed tests with `// case: S-###.n` directly above `it(...)` / `test(...)`.
- Read `.agents/skills/kb-labs-testing/SKILL.md` for Core and contract-test recipes.

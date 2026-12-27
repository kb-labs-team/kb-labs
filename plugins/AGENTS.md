# `plugins/` — Sealed Plugins (`L5`)

Extends root [AGENTS.md](../AGENTS.md). See [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md) and [code-anatomy-and-readability.md](../docs/standards/code-anatomy-and-readability.md).

## Hard Rules

- **1 plugin = 1 sealed package** under `plugins/<id>/`. Import platform capabilities through `@kb-labs/sdk` and declared `peerDependencies` only — never reach into `services/*`, `core/*`, `adapters/*`, or Studio internals.
- **Browser/server boundary:** `src/studio/**` must never import `src/cli/**`, `src/rest/**`, `src/jobs/**`, or Node-only `src/core/**` modules.
- **Error namespaces:** Plugin errors use `<PLUGIN>_*` prefixes inside `src/contracts/errors.ts`. Never define or override `KB_*` codes in plugin code or plugin locale files.
- **UI Kit & i18n:** Plugin Studio pages use `@kb-labs/sdk/studio` / `@kb-labs/studio-ui-kit` components and `usePluginI18n('<plugin-id>')` with paired `locales/{en,ru}.json` (`kb.plugin-i18n/1`). Zero inline `ru ?` / `locale === 'ru'` UI strings.
- **No stale CLI hints:** Reference `kb marketplace bind` (never removed `kb adapter bind`).
- **Config & schemas:** Define `zod` schemas in `src/contracts/` and derive types with `z.infer`. Read settings via `useConfig<T>()`.

## Testing

- Prefer unmocked core tests using `@kb-labs/sdk/testing`, `temp` directories, and real in-memory/SQLite doubles.
- Place CLI/REST/job/core tests under `tests/` mirroring `src/` (both `*.test.ts` and `*.spec.ts` must be picked up by `vitest.config.ts`).
- Tag scenario-backed tests with `// case: S-###.n` directly above `it(...)` / `test(...)`.

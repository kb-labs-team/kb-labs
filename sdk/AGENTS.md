# `sdk/` — Public Extension SDK (`L2a`)

Extends root [AGENTS.md](../AGENTS.md). See [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md).

## Hard Rules

- `@kb-labs/sdk` and `@kb-labs/platform-client` are the **public compatibility surface** for plugins and adapters. Keep breaking changes explicit and documented.
- Do not add new runtime `dependencies` from `sdk/sdk` to `adapters/*`, `services/*`, `cli/*`, `plugins/*`, or `studio/app`.
- Preserve subpath export stability (`./studio`, `./testing`, `./adapters`, `./gateway`, etc.) and check downstream builds with `kb-devkit run build --affected`.
- Prefer re-exporting pure contracts and helpers from `core/*` (`L0`) instead of duplicating types or error codes.

## Testing

- Provide clean, reusable test doubles in `@kb-labs/sdk/testing` rather than letting plugins hand-roll fake contexts.
- Test exported contracts and helpers directly without mocking internal SDK modules.
- Tag scenario-backed tests with `// case: S-###.n` directly above `it(...)` / `test(...)`.

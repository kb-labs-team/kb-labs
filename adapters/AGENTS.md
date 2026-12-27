# `adapters/` — Pluggable Infrastructure Adapters (`L3`)

Extends root [AGENTS.md](../AGENTS.md). See [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md).

## Hard Rules

- Implement `L0` ports cleanly and declare capabilities via `kb.adapter.manifest` (`defaultFor`, `configSchema`, slot names).
- **Zero upward or sibling coupling:** Adapters must never import `services/*`, `cli/*`, `plugins/*`, `studio/*`, or sibling `adapters/*` packages.
- Map invalid adapter configuration to typed `KB_CONFIG_INVALID` / `KB_ADAPTER_*` errors with actionable remediation hints.
- Honor retention, disposal (`close()` / `dispose()` idempotency), and safe SQL/filesystem containment invariants.
- Never silently swallow storage/persistence errors or return fabricated empty data when an adapter is degraded.

## Testing

- Test against real local engines (temp SQLite DBs, temp directories, `InMemoryCache`, loopback HTTP servers) rather than mocking the underlying driver.
- Verify persistence across close/reopen restart cycles for durable adapters (e.g., `analytics-sqlite`).
- Tag scenario-backed tests with `// case: S-###.n` directly above `it(...)` / `test(...)`.
- Read `.agents/skills/kb-labs-testing/SKILL.md` for adapter contract-test recipes.

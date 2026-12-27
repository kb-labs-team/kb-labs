# `services/` — Control & Execution Services (`L4a`)

Extends root [AGENTS.md](../AGENTS.md). See [architecture-layers-and-dependencies.md](../docs/standards/architecture-layers-and-dependencies.md).

## Hard Rules

- **Internal sub-DAG:** `constants` → `contracts` → `core` / `engine` → `api` / `runtime` → `app` / `daemon`. Lower packages never import `app` or `api`.
- **No direct adapter imports in `core`/`api`:** Resolve adapters through platform container / assembly hooks (`makeAssemblyHook` in `core/runtime`).
- **Gateway is the single public edge:** Internal daemons bind `127.0.0.1` (ephemeral where host-managed) and reject unauthenticated or forged cross-project requests fail-closed.
- **Error envelopes:** All HTTP/REST/MCP error responses conform to `ADR-0049` (`KB_*` catalog codes, structured details, English wire messages, zero stack traces).
- **Service-Owned Studio Remotes:** `services/<domain>/studio` (e.g. `services/workflow/studio`, `ADR-0072`) follows UI-Kit-First and i18n rules (`no-hardcoded-i18n`, 1:1 `en`/`ru` dictionaries) and may import only sibling `constants`/`contracts` plus browser-safe SDK packages.

## Testing

- Test Fastify routes via real `app.inject()` (or loopback `127.0.0.1:0` HTTP servers) backed by `createInMemoryDocumentDatabase()`, `InMemoryCache`, and `NoOpLogger`.
- Assert exact HTTP status codes, `error.code`, `error.hint`, and **zero side effects** on rejected mutations.
- Never run Vitest concurrently with `kb-devkit run build`.
- Tag scenario-backed tests with `// case: S-###.n` directly above `it(...)` / `test(...)`.

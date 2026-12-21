---
id: S-382
title: Platform-owned transparent ExecutionScope governance across plugin adapters
persona: security-engineer
area: platform
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Ensure the platform — not individual plugins or Platform Apps — owns transparent multi-tenant, project, user, and principal scoping (`ExecutionScope`) across `cache`, `ctx.api.state`, `storage`, `documentDatabase`, `kvStore`, `vectorStore`, `eventBus`, `llm`, and `logs` (`ADR-0061`, `INV-14`, `INV-15`).

## Prerequisites

- [ ] `@kb-labs/plugin-runtime` and `@kb-labs/plugin-contracts` unit test harness.

## Steps

| # | Action | Expected |
|---|---|---|
| S-382.1 | Normalize `ExecutionScope` in `local` mode with missing fields and in `secured` mode with empty `tenantId`, overly long segments (`> 128` chars), control characters, or reserved `principalId` (`sys__*`, `auth:*`); verify `PluginContextDescriptor` carries `mode` and `userId` across REST, SSE, WS, Webhook, Workflow, and MCP hosts. | `local` mode defaults to `tenantId: 'local'`, `userId: 'local-admin'`, `projectId: '_platform'`. `secured` mode fails closed with `PermissionError` when `tenantId` is empty, segments exceed length limits, or reserved identifiers are supplied. `context-factory.ts` honors `descriptor.mode`/`descriptor.userId` (and fails closed when `securedMode` is active without identity). |
| S-382.2 | Read/write/clear `wrapCache` and `ctx.api.state` with an active `ExecutionScope`, including `{ scope: 'user' }`, reserved keys (`auth:token`, `sys__meta`), missing `cache`/`state` permissions, and ReDoS-like wildcard `clear('*a*a*a*b')` patterns. | Keys are transparently prefixed with `v1/t:<enc>/p:<enc>/pl:<enc>/` (and `/u:<enc>/` for opt-in user scope, which fails closed in secured mode without a real user). Reserved keys are rejected with `PermissionError`. `ctx.api.state` requires explicit `platform.cache` or `state.namespaces` permission. `cache.clear()` uses non-backtracking linear glob matching within the caller's scoped prefix. |
| S-382.3 | Call `wrapStorage` with traversal paths (`../secret`, `/allowed/../secret`, `a/./b`, `a\b`, `a\0b`), empty file keys on write/read (`'/'`), sibling-prefix paths (`public-secret/x` against `paths: ['public']`), extglob characters (`!(x)`), and valid logical paths under an active `ExecutionScope`, then call `list()`. | Traversal, `.`, empty file keys, sibling-prefix, backslash, and null-byte paths are rejected with `PermissionError`. `encodeScopeSegment` encodes `!`, `(`, `)`, `'`, `~` and `fast-glob` escapes prefixes. Valid paths are transparently scoped under `v1/t_<enc>/p_<enc>/pl_<enc>/`, and `list()` strips the platform prefix cleanly. |
| S-382.4 | Access `wrapDocumentDatabase` and `wrapKVStore` from collision-prone `(tenantId, projectId, pluginId)` pairs (`acme--p` vs `acme`, `@a/b` vs `_a_b`, UUIDs `> 63` bytes), run `kv.scan()`, call `db.close()` / `kv.close()`, and invoke `POST /platform/v1/:adapter/:method` as non-app `user`/`api-token`/`machine` principals in `secured` mode. | Scoped SQL table/collection names use bounded collision-free `s_<sha256_32>` identifiers (`<= 55` bytes, safe for Postgres/Mongo/SQLite) with no `__` delimiter collisions. Cross-plugin `access` grants resolve only within `(tenantId, projectId)`. `kv.scan()` strips the prefix and blocks `auth:*`/`sys:*`. Governed `close()` is a safe no-op. In `secured` mode, non-app callers on `/platform/v1/:adapter/:method` are governed by `ExecutionScope`, raw `machine` JWTs are denied on `ADMIN_ONLY_ADAPTERS`, and mutations require `PLATFORM_SETTINGS_WRITE`. |
| S-382.5 | Call `wrapLlm` (`complete`/`stream`/`chatWithTools`) with an omitted or disallowed model, `wrapVectorStore` with `collections: ['pl:victim:']` / colliding names / `count()`, `wrapEventBus` with `sys.*`, `wrapLogs` across two tenants, and send raw `processExecutor`, spoofed `activityScope`/`analyticsReadScope`, ungranted `config`/`invoke`, or cross-user `u:<other>/state:` cache keys over `StdioExecutionTransport` / `runInSubprocess` / `UnixSocketPlatformTransportFactory` IPC. | `wrapLlm` pins or rejects omitted `model` when `models` allowlist is set (and rejects `[]`). `wrapVectorStore` uses distinct injective `col:<enc>` vs `pl:<enc>` physical namespaces across `search`/`upsert`/`delete`/`count` (plus `adapter-call.ts` `vectorStore.search`). `wrapEventBus` blocks `sys.*`/`internal.*` and prefixes topics. `wrapLogs` filters by `(tenantId, projectId)`. Host-side `StdioExecutionTransport`, `runInSubprocess`, and `UnixSocketPlatformTransportFactory` enforce `applyPluginGovernance` + `ExecutionScope` and `allowedAdapters`, pinning `activityScope`/`analyticsReadScope`, wrapping `config`/`invoke`, narrowing `stateOnlyCache` to `'state:'` + concrete `'u:<userId>/state:'`, and never exposing host `processExecutor` over IPC. |

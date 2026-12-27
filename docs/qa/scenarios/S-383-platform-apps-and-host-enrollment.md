---
id: S-383
title: Platform App registration (kbl_app_*) and single-use Host Runner enrollment (kbl_host_*)
persona: platform-operator
area: auth
priority: P0
status: active
release: false
modes: [local, secured]
surfaces: [api, cli]
---

## Goal

Enforce strict separation between Human Browser Sessions, Personal Access Tokens (`kbl_pat_*`), Platform Apps (`kbl_app_*` governed by `PermissionSpec` + `ExecutionScope`), and Host Runners (`kbl_host_*` enrolled via authenticated admin or single-use `kbl_enroll_*` tokens) (`ADR-0061`, `INV-15`).

## Prerequisites

- [ ] Gateway auth test harness with in-memory `IDocumentDatabase` and `ICache`.
- [ ] `GATEWAY_INTERNAL_SECRET` set for secured-mode checks.

## Steps

| # | Action | Expected |
|---|---|---|
| S-383.1 | Send unauthenticated `POST /hosts/register` from a non-loopback/proxied request, a loopback request carrying `Sec-Fetch-*`/`Referer`, or an unprivileged `tenant-member`/`kbl_pat_*`; then issue a single-use `kbl_enroll_*` token via `POST /hosts/enrollments`, register with mismatched `namespaceId`, and race two parallel registrations with the same valid token. | Unauthenticated remote, proxied, or browser-originated registration returns HTTP 401 `KB_AUTH_REQUIRED`; unprivileged members and `api-token` callers return HTTP 403 `KB_AUTH_FORBIDDEN`. Namespace mismatch fails with `403` without prematurely corrupting state, and atomic `consumeEnrollmentToken` allows exactly one parallel registration to succeed (`kbl_host_*`). |
| S-383.2 | Use a `kbl_host_*` credential against platform APIs, `/execute`, `/api/v1/llm/*`, `/api/v1/marketplace/*`, `/api/v1/workflows/*`, `/api/v1/plugins/:id/ask`, `/clients/connect` WS, project WS, `/auth/apps`, `GET /hosts`, and `DELETE /hosts/<otherHostId>`, and call `POST /api/v1/internal/adapter-call` with traversal keys. | `kbl_host_*` follows a **strict allowlist**: allowed only on own `(GET|DELETE) /hosts/:ownHostId`, self-filtered `GET /hosts`, and `/api/v1/projects/:id/mcp*` (which returns `401 KB_AUTH_MCP_CREDENTIAL_REQUIRED` per `S-045.10`); all other HTTP routes and `/clients/connect` / project WS are denied with HTTP 403 `KB_AUTH_FORBIDDEN`. `adapter-call` validates `x-internal-secret` in constant time and scopes `cache`, `storage`, and `vectorStore.search` by `(namespaceId, hostId)`. |
| S-383.3 | Manage Platform Apps via `POST /auth/apps`, `GET /auth/apps`, and `POST /auth/apps/:appId/revoke` using (a) a human session with `PLATFORM_SETTINGS_WRITE`, (b) a `kbl_pat_*` API token, and (c) a `kbl_app_*` token; also submit an invalid cross-plugin database grant and check `PlatformAppsStore.findActiveById` on revoked/expired records. | Human session creates the app (returning one-time `kbl_app_*` token, storing only SHA-256 hash), lists apps without hashes, and revokes it. `kbl_pat_*` and `kbl_app_*` are denied with HTTP 403 `KB_AUTH_FORBIDDEN`. Invalid database grants return HTTP 400 `KB_RUNTIME_INPUT_INVALID`. `findActiveById` returns `null` for revoked or expired apps. |
| S-383.4 | Call `POST /platform/v1/:adapter/:method` and `POST /telemetry/v1/ingest` using a `kbl_app_*` token declaring scoped permissions, then call an undeclared adapter/method, send spoofed `_tenantId` to `analytics.track`, fire 20 concurrent LLM requests exceeding per-tenant/global daily caps, and fire 20 parallel login attempts against `/auth/login`. | Allowed adapter calls execute through `applyPluginGovernance` with `ExecutionScope({ mode: 'secured', tenantId, projectId, actorType: 'app', principalId: appId })`. Undeclared adapters/methods and ungranted `/telemetry/v1/ingest` return HTTP 403 `KB_AUTH_FORBIDDEN`; `analytics.track` overwrites `_tenantId`/`_projectId`/`_principalId`. Atomic LLM budget guard enforces `max_tokens`, per-tenant RPM/daily caps, and global daily spend/token circuit breaker (`429`). Atomic login attempt limiting gates concurrent `bcrypt.compare` bursts and self-heals missing TTLs. |
| S-383.5 | Register a Host Runner via `HostRegistry` + `HostStore`, inspect stored `host_tokens` documents and hot cache keys, attempt to resolve both newly issued `kbl_host_*` tokens, legacy plaintext `host_tokens` rows / cache entries, and pass-the-hash `sha256:<hex>` inputs, and then call `DELETE /hosts/:hostId` (or `HostRegistry.deregister`) while the host's token is warm in cache and its WebSocket + active execution are registered in `HostCallDispatcher` and `ExecutionRegistry`. | `HostStore` persists only `sha256:<hex>` verifiers in `host_tokens` (never plaintext `kbl_host_*`) and `HostRegistry` / `tokens.ts` key hot token cache entries strictly by `host:token:sha256:<hex>`. Legacy plaintext rows/cache entries and `sha256:<hex>` pass-the-hash inputs fail closed (`null` / `401`) without migration. Deregistering a host immediately evicts its cached token keys, clears pending reconnect grace timers, closes any active host WebSocket connection (`1008`) in `HostCallDispatcher`, cancels in-flight executions for `(hostId, namespaceId)` in `ExecutionRegistry`, and rejects subsequent HTTP/WS calls with that `kbl_host_*` token (`401`). |

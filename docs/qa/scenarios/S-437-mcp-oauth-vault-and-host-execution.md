---
id: S-437
title: Platform — MCP OAuth 2.1, encrypted Host token vault, and Host-side execution
persona: platform-admin
area: platform
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a user or administrator I can authorize OAuth 2.1 MCP servers (per-user by default, or an explicit admin service-account grant for shared servers) while keeping all OAuth tokens and dynamic client secrets encrypted inside the Host process — never exposed to `project-runtime` or plugins.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Persists `.kb/mcp-vault.key` (`0600`) when neither key nor vault exists; fails closed if vault exists without key. |
| `secured` | supported | Requires explicit `KB_MCP_VAULT_KEY`; enforces HTTPS, DNS pinning, no redirects, session-bound `state`, PKCE `S256`, and CSRF/Origin checks. |

## Prerequisites

- [ ] A registered project with an OAuth-enabled remote HTTP MCP server and a local mock OAuth 2.1 authorization server (PKCE `S256`, RFC 9728/8414 metadata, token & refresh endpoints).
- [ ] A Host master key (`KB_MCP_VAULT_KEY`) configured for encryption tests.

## Steps

| # | Action | Expected |
|---|---|---|
| S-437.1 | Start OAuth via `POST /api/v1/platform/mcp/oauth/start`, complete authorization at the AS, and invoke `GET /api/v1/platform/mcp/oauth/callback` with matching session and `state`; then replay the same `state` or send a mismatched session/issuer. | First callback exchanges PKCE code with canonical `resource`, stores AES-256-GCM encrypted grant with AAD scope binding, and redirects to the allowlisted Studio path with `oauth=connected`. Replayed `state`, wrong session, or mismatched `iss` fails closed without storing tokens. Pending OAuth states are bounded per actor, per tenant, and total; once a cap is reached, `start` fails closed with `KB_MCP_OAUTH_RATE_LIMITED` / HTTP `429` (`KB_RUNTIME_RATE_LIMITED`) before outbound discovery until expired states prune. |
| S-437.2 | Encrypt a grant with `keyId: "v1"`, rotate to `v2` keeping `v1` in `KB_MCP_VAULT_KEY_PREVIOUS`, read/decrypt the grant, and separately open an existing vault with the key missing or altered AAD scope. | Rotation decrypts cleanly; missing key fails closed without silently regenerating a key; altered AAD (`tenantId`, `projectId`, `userId`, `serverId`, `issuer`, `resource`) fails GCM authentication. |
| S-437.3 | Run concurrent token refreshes against an expiring grant, and separately disconnect a grant while a refresh is in flight. | Refresh executes under per-grant lock and commits only when revision matches; a disconnected grant is removed immediately and cannot be resurrected by an in-flight refresh. |
| S-437.4 | Call `POST /api/v1/platform/mcp/execute` from a human user with a personal grant, from a delegated PAT when only a personal grant exists vs when a shared `service-account` grant exists, and inspect `createChildProcessLauncher` env. | Human receives sanitized MCP tool output (no tokens/headers). Delegated PAT is denied when only a personal grant exists and permitted when an explicit `service-account` grant exists. `launcher.ts` strips all `KB_MCP_VAULT_*` variables from `project-runtime`. |

## References

- [ADR-0070](../../adr/0070-marketplace-mcp-catalog-and-oauth.md)
- [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [S-428](./S-428-platform-outbound-mcp-sdk-capability.md), [S-430](./S-430-user-scoped-personal-mcp-connections.md)

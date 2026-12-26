# ADR-0069: Marketplace MCP Server Catalog, OAuth 2.1 Host Token Vault, and `mcp.json` Import

- **Status:** Accepted
- **Date:** 2026-12-26
- **Related ADRs:** ADR-0050, ADR-0061, ADR-0063, ADR-0065, ADR-0066, ADR-0067, ADR-0068
- **Related Cases:** S-374, S-413, S-428, S-429, S-430, S-436, S-437, S-438

## Context

ADR-0067 and ADR-0068 established the platform-owned MCP server registry, strict SSRF target policy, governed `useMcp()` / `IMcpClient` SDK capability, Host-owned proposals via Activity Center, and additive personal (`user`) connections.

Connecting real-world external MCP services (such as Figma, Linear, GitHub, Notion, Sentry, Cloudflare, and Context7) still required manual form entry, lacked native OAuth 2.1 authorization, had no encrypted Host token vault, and could not import existing Cursor/Claude/VS Code `mcp.json` configurations.

## Decision

### 1. Descriptor-only Marketplace MCP Server Catalog (`kind: 'mcp-server'`, S-436)

- Extend Marketplace discovery in Studio and Host (`GET /api/v1/platform/mcp/catalog`) with `kind: 'mcp-server'`. Entries are **remote descriptors only** — never npm packages installed on disk.
- Combine a built-in curated catalog (`CURATED_MCP_CATALOG`: Figma, Linear, GitHub, Notion, Sentry, Cloudflare, Context7) with optional external feeds (including the official MCP Registry `https://registry.modelcontextprotocol.io/v0/servers` and admin-configured JSON feeds), cached briefly and resilient to partial feed failures.
- Enforce `mcp-target-policy.ts` SSRF checks (HTTPS-only in `secured` mode, no loopback/private/link-local/NAT64/metadata IPs, DNS pinning, no redirects) on every feed fetch and connected server URL.
- Extend `McpPolicyConfig` with `allowSharedOAuthGrants`, `allowedRemoteDomains`, `allowedCatalogSources`, and `catalogFeeds` so administrators in `secured` mode can constrain allowed domains and catalog sources without blocking trusted registries.
- Reuse existing RBAC permissions:
  - `platform-settings:write` for `platform` scope,
  - `plugins:write` for `project` scope,
  - `mcpPolicy.allowUserMcpServers` for personal `user` scope.
- Users without write permission for a project/platform can click **Request for project**, creating an ADR-0068 proposal (`POST /api/v1/platform/mcp/proposals`).

### 2. MCP OAuth 2.1 + Encrypted Host Token Vault + Host-Side Execution (S-437)

- **Ownership model:** Shared `platform` and `project` OAuth MCP servers default to **per-user OAuth grants** (each user authorizes with their own account). Administrators with write permission may also explicitly opt in to a **shared service-account OAuth grant** (`grantKind: 'service-account'`) when permitted by `mcpPolicy.allowSharedOAuthGrants`. Sharing a server definition never implicitly shares anyone's personal OAuth credentials.
- **Zero raw tokens in `project-runtime`:** OAuth tokens and dynamic client secrets reside strictly inside Host's encrypted vault (`McpTokenVault`, `<platformRoot>/.kb/mcp-oauth-vault.enc.json`, mode `0600`). `services/host/app/src/project-runtime/launcher.ts` strips `KB_MCP_VAULT_*` environment variables from every child runtime.
- **Host-side execution RPC:** When `server.auth?.type === 'oauth'`, `PlatformMcpClient` delegates `searchTools` / `callTool` to Host (`POST /api/v1/platform/mcp/execute`). Host independently re-verifies auth/permissions/enabled state/`allowedTools`, resolves the appropriate OAuth grant (per-user first for non-delegated humans, fallback to `service-account`; delegated PAT/machine/automation callers may use ONLY a `service-account` grant), executes the outbound MCP JSON-RPC call with DNS pinning and no redirects, and returns sanitized tool results.
- **Vault cryptography & fail-closed key handling:**
  - AES-256-GCM with unique 96-bit random nonces per write and versioned key IDs (`KB_MCP_VAULT_KEY`, `KB_MCP_VAULT_KEY_ID`, `KB_MCP_VAULT_KEY_PREVIOUS`).
  - Additional Authenticated Data (AAD) binds canonical `{ tenantId, scope, projectId, userId, serverId, issuer, resource }`.
  - In `secured` mode, `KB_MCP_VAULT_KEY` is mandatory (fail closed). In `local` mode, a random key is persisted at `.kb/mcp-vault.key` (`0600`) only when neither the key file nor the vault file exists; if the vault file exists without a key, startup/access fails closed and never silently regenerates a key.
  - Per-grant refresh locking re-reads the current grant revision after acquiring the lock and commits rotated tokens only if the revision matches, so a concurrent Disconnect/revoke cannot be resurrected.
- **OAuth 2.1 (2026 MCP Authorization spec):**
  - Discovery order: RFC 9728 protected-resource metadata → RFC 8414 authorization-server metadata → OIDC discovery fallback.
  - Client registration priority: pre-registered client → Client ID Metadata Document (`/api/v1/platform/mcp/oauth/client-metadata.json`) → RFC 7591 DCR fallback.
  - Mandatory PKCE `S256`, canonical `resource` parameter in authorization and token requests, fixed callback URI, single-use expiring `state` bound to `(session hash, actorId, tenantId, scope, projectId, serverId, serverRevision, grantKind, issuer, resource)`, issuer verification on callback, and strict allowlisted relative `returnPath`.
  - Every outbound discovery, registration, token, refresh, and revocation HTTP request runs through `resolveAndValidateMcpUrl` with DNS pinning and redirects disabled.

### 3. `mcp.json` Import & Secret Hygiene (S-438)

- Provide `parseMcpJsonImport` (`@kb-labs/core-config`) plus Host preview/import endpoints (`POST /api/v1/platform/mcp/import/preview`, `POST /api/v1/platform/mcp/import`) and a Studio **Import from `mcp.json`** drawer.
- Accept both Cursor/Claude (`{ mcpServers: ... }`) and VS Code (`{ servers: ... }`) formats.
- Reject plaintext secrets in `headers`, `env`, `args`, or `url` **without ever echoing the secret value** in error messages.
- Preserve ADR-0068 boundaries: reject `stdio` and non-HTTPS URLs in `secured` mode, enforce `allowedRemoteDomains`, and forbid Host `${KB_MCP_*}` references in `user` scope.

## Consequences

- Teams can discover and connect external MCP servers in a few clicks from Marketplace or import existing `mcp.json` configs cleanly.
- OAuth credentials are isolated inside Host with authenticated encryption and cannot leak into plugin subprocesses or `project-runtime`.
- Administrators retain explicit domain, catalog source, and shared-grant governance without introducing a separate RBAC permission hierarchy.

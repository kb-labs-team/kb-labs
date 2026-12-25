# ADR-0067: Platform-Owned MCP Server Registry & External MCP Connect

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related ADRs:** ADR-0050, ADR-0052, ADR-0058, ADR-0061, ADR-0063, ADR-0065, ADR-0066, ADR-0068
- **Related Cases:** S-374, S-384, S-413

## Architectural Principle

> **MCP is a platform-owned integration capability.** The platform owns server definitions, connection policy, credentials, execution authorization, and change approvals. Plugins may expose their own capabilities through inbound MCP, consume approved outbound MCP tools through the governed SDK, and propose changes to MCP connections. Plugins cannot independently grant themselves access to platform-managed connections or credentials.

Acceptance test: **uninstall `@kb-labs/agents`**. Users must still be able to configure MCP servers, connect external coding agents (Codex, Claude Code, Gemini CLI, AGY, Cursor) to KB Labs, approve connection proposals, and execute approved external tools from workflows and other plugins. `@kb-labs/agents` is the first consumer adding conversational UX, LLM tool-definition budgeting (`>32` tools), and inline approval cards.

Inbound (`services/mcp/`, KB Labs acting as MCP server) and outbound (platform-owned MCP client runtime, KB Labs calling external MCP servers) share governance principles and management UI but keep separate execution lifecycles so disabling inbound MCP never disables outbound integrations and avoids recursive routing.

## Context

Previously, both outbound MCP server configuration (`McpSettings`) and inbound external MCP client onboarding (`ExternalMcpConnect`) lived inside `@kb-labs/agents` (`/p/agent?view=settings`).

That created two architectural leaks:

1. **Plugin reaching into platform internals:** `ExternalMcpConnect.tsx` read `document.cookie` (`kb_csrf`) directly, fetched `/api/auth/token-profiles` and `/api/v1/admin/rbac/catalog`, and minted PAT tokens — duplicating Studio's platform token screen (`/account/tokens`).
2. **Wrong ownership boundary:** Connecting external agents (Claude Code, Codex CLI, Gemini CLI, AGY, Cursor) and managing shared outbound MCP server definitions are platform/project capabilities useful across tools, not internals of a single chat plugin.

## Decision

1. **Platform-owned MCP store (`@kb-labs/core-config`):**
   - `core/config/src/mcp-servers-store.ts` defines the canonical `McpServerConfig`, `McpDiscovery`, `BuiltinMcpEndpoint`, `McpScope` (`'platform' | 'project'`), Zod v4 validation (`${KB_MCP_[A-Z0-9_]+}` secret references only, strict transport fields, no credentials/query/fragment in URLs, no secret-shaped `args`), atomic file writes with per-file mutex, and `mergePlatformAndProjectMcpServers()` (project overrides platform by `id`).
   - Platform defaults live at `<platformRoot>/.kb/mcp-servers.json`.
   - Project overrides reuse `<projectStateDir>/agents/mcp-servers.json` for zero-migration backwards compatibility.

2. **Host-owned MCP API (`@kb-labs/host-app`):**
   - `services/host/app/src/platform-mcp-routes.ts` exposes:
     - `GET /api/v1/platform/mcp/servers?scope=platform|project&projectId=...`
     - `PUT /api/v1/platform/mcp/servers`
     - `DELETE /api/v1/platform/mcp/servers/:id?scope=platform|project&projectId=...`
     - `POST /api/v1/platform/mcp/test`
   - Security: `scope: 'platform'` requires `platform-settings:read` on GET and `platform-settings:write` + human `browser-operator` + same-origin/CSRF on mutations/test. `scope: 'project'` requires `projects:read` + (`plugins:write` or `platform-settings:write`) on GET and human `browser-operator` + same-origin/CSRF + (`plugins:write` or `platform-settings:write`) on mutations/test.
   - `POST /api/v1/platform/mcp/test` runs a pure TypeScript JSON-RPC 2.0 discovery client (`http`, `sse`, and local-only `stdio` — no `@modelcontextprotocol/sdk` dependency added to `@kb-labs/host-app`). In `securedMode`, `stdio` and loopback/private/link-local targets are blocked before connection (`S-384.1`).

3. **Studio Shell UI (`/admin/platform/mcp`):**
   - Owned by Studio Shell (`studio/app/src/modules/admin/platform-mcp-page.tsx`) with two tabs:
     - **MCP servers (`servers`):** Scope switch (`Platform` / `Project: <name>`), `L1` hairline panels, explicit confirmation for *Connect built-in KB Labs MCP* (`S-374.9`) and *Test connection* (`S-374.3`), clipboard fallback, search/pagination for large catalogs, and inherited platform provenance notes.
     - **Connect external agent (`connect`):** Uses Studio's own `authClient` and `useAuth()` (zero raw `document.cookie` parsing in plugins), client snippets for Gemini CLI, Claude Code, Codex CLI, AGY, and Cursor, and project-scoped PAT minting (`S-413.2`).

4. **Clean `@kb-labs/agents` boundary:**
   - Backend `ProjectMcpService.list()` merges platform servers from `<KB_PLATFORM_ROOT>/.kb/mcp-servers.json` with project overrides so agent runs inherit platform defaults automatically.
   - `McpProposals` remains in `AgentsPage.tsx` for in-chat approval cards (`S-374.4`).
   - `ExternalMcpConnect.tsx`, `McpSettings.tsx`, and `external-mcp-config.ts` are removed from `plugins/agents/src/studio/`.
   - `AgentProjectSettings.tsx` retains only agent-domain tabs (`Skills`, `Instructions`, `Command permissions`) plus a concise link panel pointing to `/admin/platform/mcp` and `/admin/platform/mcp?tab=connect`.

## Phasing (ADR-0067 Phase 1 vs ADR-0068 Phase 2)

- **Phase 1 (this ADR):** Authoritative platform/project MCP registry with cross-process advisory locking, normalized state shape preserving `proposals`/`discoveries`, shared outbound SSRF/env target policy (`core/config/src/mcp-target-policy.ts`), pure-TS paginated discovery connector in Host, resource-specific PDP authorization, Studio Shell `/admin/platform/mcp` (`servers` + `connect` tabs), and retirement of legacy `/settings/mcp/servers` & `/settings/mcp/test` routes in `@kb-labs/agents`. In-chat `McpProposals` temporarily stays compatible with project state until Phase 2.
- **Phase 2 (ADR-0068):** Governed outbound `IMcpClient` / `useMcp()` SDK capability with `permissions.platform.mcp`, Host-owned durable `McpServerProposalService` backed by Activity Center `operatorOnly` approvals + inbound `kb_mcp_propose_server`, and additive `user`-scoped personal MCP connections with `mcpPolicy.allowUserMcpServers` and `/account/connections`.

## Consequences

- Zero plugins touch `kb_csrf`, `/api/auth/*`, or `/api/v1/admin/rbac/catalog`.
- Platform administrators configure shared MCP servers once and project overrides layer cleanly on top.
- Host and project-runtime coordinate safely on the shared registry file via advisory file locking and normalized JSON shapes.
- `S-374.4` in-chat proposal safety and `S-374.9` explicit activation confirmation remain fully enforced.

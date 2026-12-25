# ADR-0068: Governed Outbound MCP Capabilities, Platform-Owned Proposals, and Personal Connections

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related ADRs:** ADR-0050, ADR-0052, ADR-0058, ADR-0061, ADR-0063, ADR-0064, ADR-0065, ADR-0067
- **Related Cases:** S-374, S-384, S-413, S-416, S-428, S-429, S-430

## Context

ADR-0067 moved MCP server definitions, target security policy, discovery, and external coding agent onboarding out of `@kb-labs/agents` into `@kb-labs/core-config`, `@kb-labs/host-app`, and Studio Shell (`/admin/platform/mcp`).

Three gaps remain to make MCP a complete platform capability that survives uninstalling `@kb-labs/agents`:

1. **Outbound consumption:** Only `@kb-labs/agents` could invoke outbound MCP servers directly through `MCPToolPack` and `@modelcontextprotocol/sdk`. Other plugins (`review`, `commit`, `workflows`, third-party plugins) had no governed SDK capability.
2. **Proposals & approvals:** In-chat MCP server change proposals (`S-374.4`) still lived in a private `proposals` array inside project state with approval routes owned by `@kb-labs/agents` instead of Host + Activity Center `operatorOnly` approvals (`S-416`).
3. **Personal connections (`user` scope):** Developers could not connect personal MCP servers (e.g., personal Notion/Figma/Linear) additively without altering shared project definitions for teammates.

## Decision

### 1. Governed outbound MCP capability (`IMcpClient` + `useMcp()`, S-428)

- `core/plugin-contracts` adds `McpPlatformPermission` (`{ discover?: boolean; call?: boolean | Array<{ serverId: string; tools?: string[] }>; propose?: boolean }`) to `PermissionSpec.platform.mcp` and DTO contracts (`McpServerSummary`, `McpToolPage`, `McpToolCallInput`, `McpToolCallResult`, `McpChangeProposalInput`, `McpProposalReceipt`).
- `core/platform` exports `IMcpClient` and adds optional `mcp?: IMcpClient` to `IPlatformAdapters`.
- `core/runtime` provides the first-party governed `PlatformMcpClient` reusing `@kb-labs/core-config` registry, `mcp-target-policy.ts`, cursor-paginated JSON-RPC discovery/call transport, per-call authorization & revocation re-check, and audit logging.
- `core/plugin-runtime` binds execution-scoped `mcp` in-process and over governed IPC (`computeAllowedIpcAdapters` adds `'mcp'` only when `permissions.platform?.mcp` is declared). Subprocesses cannot spoof identity or widen permissions.
- Effective authorization is always the intersection: `plugin manifest grant ∩ caller RBAC / execution scope ∩ platform & project policy ∩ server tool allowlist`.
- `@kb-labs/sdk` exports `useMcp()` (mirroring `useActivity()` / `useConfig()`).
- `@kb-labs/agents` declares `permissions.platform.mcp` and preserves only agent-specific behavior (`>32` tool search/call context budgeting, `PackedTool` adaptation, and isolated worktree omission).

### 2. Platform-owned MCP server proposals & Activity Center approval (S-429)

- `services/host/app/src/mcp-server-proposals.ts` introduces `McpServerProposalService`, modeled directly on `PluginEnableProposalService` (`S-416`):
  - Durable store (`host_mcp_server_proposals_v1` in doc DB with safe file fallback) recording `proposalId`, `scope`, `projectId`, `tenantId`, `requestedByActorId`, `operation`, `serverId`, validated immutable `config`, `expectedRevision`, `activityId`, `interactionId`, `status`, `applied`, and `receiptId`.
  - Opens an Activity Center `operatorOnly: true` interaction (`choices: ['approve', 'reject']`) under dedicated owner identity `host:mcp-server-approvals` (which lacks `activity.answer`).
  - Host exposes `GET /api/v1/platform/mcp/proposals`, `POST /api/v1/platform/mcp/proposals`, `POST /api/v1/platform/mcp/proposals/:id/approve`, and `POST /api/v1/platform/mcp/proposals/:id/decline`.
  - Reconciles Activity Center answers idempotently with human `browser-operator`, target-scope PDP authorization, target SSRF policy, and `expectedRevision` conflict checks.
- `services/mcp/app/src/mcp/mcp-propose-server.ts` exposes the built-in inbound MCP tool `kb_mcp_propose_server` (same strict auth-header forwarding and project pinning as `kb_plugin_propose_enable`).
- `@kb-labs/agents` routes `mcp_add`, `mcp_update`, `mcp_remove` and `McpProposals.tsx` through the platform proposal API and retires legacy `/settings/mcp/proposals*` routes and private proposal mutations.

### 3. Additive `user`-scoped personal MCP connections (S-430)

- `core/config/src/mcp-servers-store.ts` extends `McpScope` to `'platform' | 'project' | 'user'`, adds tenant/project/user-isolated storage (`<projectStateDir>/users/<tenant-user-hash>/mcp-servers.json`), and adds `McpPolicyConfig` (`allowUserMcpServers?: boolean`).
- Resolution is strictly additive: shared servers (`platform` overridden by `project`) plus personal `user` servers scoped to `(tenantId, projectId, userId)`. Personal servers **cannot** shadow shared platform or project server IDs (`409 KB_MCP_ID_CONFLICT`).
- Default policy: `allowUserMcpServers` defaults to `true` in `local` mode and `false` in `secured` mode (requiring explicit admin opt-in via platform config / Studio toggle).
- Even when enabled in `secured` mode, `stdio` and private/loopback/NAT64/metadata targets remain strictly forbidden. Delegated PATs and background automations (cron/webhook) never implicitly inherit personal MCP servers.
- Studio adds **My connections** (`/account/connections`) under Settings → Account and surfaces pending MCP proposals directly on `/admin/platform/mcp` in addition to Activity Center and chat.

## Consequences

- Uninstalling `@kb-labs/agents` leaves full outbound MCP configuration, consumption, proposals/approvals, external agent onboarding, and personal connections operational.
- Plugins never need `@modelcontextprotocol/sdk`, config file paths, CSRF cookies, or secret resolution.
- Shared server definitions and personal connections stay cleanly isolated across tenants, projects, and users.

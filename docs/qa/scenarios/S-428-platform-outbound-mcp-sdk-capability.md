---
id: S-428
title: Platform — governed outbound MCP SDK capability (useMcp)
persona: plugin-developer
area: platform
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [api, cli]
---

## User value

As a plugin or workflow author I can discover and call approved outbound MCP tools through `useMcp()` without importing `@modelcontextprotocol/sdk`, knowing file paths or transport details, or touching credentials — and plugins without an explicit manifest grant fail closed.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | In-process and IPC governed execution against local/remote approved servers with `permissions.platform.mcp` grant. |
| `secured` | supported | Same grant intersection plus strict SSRF/NAT64/no-stdio policy and tenant/project/caller RBAC enforcement. |

## Prerequisites

- [ ] A registered project with at least one enabled outbound MCP server exposing multiple tools.
- [ ] One plugin declaring `permissions.platform.mcp` (`discover`, `call`, `propose`) and one plugin without it.

## Steps

| # | Action | Expected |
|---|---|---|
| S-428.1 | A plugin declaring `permissions.platform.mcp` calls `useMcp()` (`listServers`, `searchTools`, `callTool`) in-process. | Approved server metadata, paginated tool search results, and tool call output are returned without exposing transport config, file paths, or resolved `${KB_MCP_*}` secret values. |
| S-428.2 | A subprocess plugin invokes `useMcp()` over governed IPC; separately, a plugin without `permissions.platform.mcp` attempts to call `mcp`. | Governed IPC exposes `'mcp'` only when `permissions.platform.mcp` is declared and enforces execution scope server-side (caller cannot spoof `tenantId`, `projectId`, `userId`, or widen grants). The ungranted plugin fails closed with `KB_PERMISSION_DENIED`. |
| S-428.3 | Configure a server allowlist of `['tool_a']` while the plugin requests `['tool_a', 'tool_b']`; call `tool_a`, then disable or remove `tool_a` from the server allowlist and call `tool_a` again. | Only the intersection (`tool_a`) succeeds. Immediately after the server is disabled or `tool_a` is revoked, the next `callTool` is rejected without restarting the runtime. |
| S-428.4 | Invoke outbound MCP through `@kb-labs/agents` (with >32 tools and in an isolated worktree) and through a second non-agents platform consumer (`PlatformMcpClient` directly) with `@kb-labs/agents` absent. | Agents preserves `>32` tool search/call context budgeting and omits project MCP in isolated worktrees. The non-agents consumer discovers and calls approved outbound MCP tools successfully even without `@kb-labs/agents` installed. |

## References

- [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [ADR-0067](../../adr/0066-platform-owned-mcp-registry-and-external-connect.md)
- [S-374](./S-374-agent-project-settings.md), [S-384](./S-384-agent-mcp-ipc-and-secret-boundaries.md)

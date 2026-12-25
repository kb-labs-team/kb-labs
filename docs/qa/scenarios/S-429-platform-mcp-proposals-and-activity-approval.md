---
id: S-429
title: Platform — Host-owned MCP server proposals and Activity Center approval
persona: project-admin
area: platform
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api, agent]
---

## User value

As a user asking an internal or external agent to connect an MCP server, I can review and approve or decline the proposal in Studio Activity Center, Platform MCP settings, or inline in chat — backed by a single durable Host-owned approval record that cannot be bypassed or self-approved by delegated tokens.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Local operator can propose, approve, or decline via Host API, Activity Center, `/admin/platform/mcp`, or chat. |
| `secured` | supported | Only verified human `browser-operator` with target-scope write permission can approve/decline; PAT/machine callers fail closed with `403`. |

## Prerequisites

- [ ] A registered project with Host MCP routes mounted and Activity Service enabled.
- [ ] For secured tests: a human `browser-operator` session and a delegated `kbl_pat_*` token.

## Steps

| # | Action | Expected |
|---|---|---|
| S-429.1 | Call `POST /api/v1/platform/mcp/proposals` (or `useMcp().proposeChange(...)`) with a valid `add`, `update`, or `remove` payload. | Host returns the pending proposal record with `proposalId`, `status: "pending"`, `activityId`, and `interactionId`, opens an `operatorOnly: true` Activity Center approval interaction (`approve` / `reject`), and does not mutate the MCP server registry. |
| S-429.2 | Invoke built-in inbound MCP tool `kb_mcp_propose_server` from an external MCP client (Claude Code / Codex) with project pinning. | The tool forwards only caller `authorization`, `cookie`, and `x-csrf-token` headers to `POST /api/v1/platform/mcp/proposals`, rejects mismatched session `projectId` values, and returns the created pending proposal without mutating the registry. |
| S-429.3 | Attempt to approve as a delegated `kbl_pat_*` / machine caller, then approve or decline as a human `browser-operator` from Activity Center, `/admin/platform/mcp`, or inline chat (`McpProposals.tsx`). Repeat approval on an already-resolved proposal. | Delegated/machine approval fails closed with `403 KB_AUTH_FORBIDDEN`. Declining leaves the registry untouched. Approving applies the immutable validated config once (checking SSRF policy and target revision). Re-approving is idempotent or rejected without applying twice. |
| S-429.4 | Inspect `@kb-labs/agents` manifest routes and proposal UI after migration. | Legacy `/settings/mcp/proposals*` routes are removed from `@kb-labs/agents`. `McpProposals.tsx` and `mcp_add`/`mcp_update`/`mcp_remove` target the platform-owned proposal API. |

## References

- [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [S-374](./S-374-agent-project-settings.md), [S-416](./S-416-agent-propose-plugin-enable-activity-approval.md)

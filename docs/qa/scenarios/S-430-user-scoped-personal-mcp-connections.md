---
id: S-430
title: Platform — additive user-scoped personal MCP connections
persona: developer
area: platform
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer I can connect my own personal MCP servers (for example Notion, Figma, or Linear) for my account within a project without altering shared platform or project definitions for teammates, and without shadowing shared server IDs or weakening admin security policy.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | `mcpPolicy.allowUserMcpServers` defaults to `true`; personal connections are isolated by `(tenantId, projectId, userId)`. |
| `secured` | supported | `mcpPolicy.allowUserMcpServers` defaults to `false` until explicitly enabled by a platform admin; `stdio` and private/loopback/NAT64/metadata URLs remain strictly forbidden. |

## Prerequisites

- [ ] A registered project with at least one shared platform or project MCP server (e.g. `linear`).
- [ ] Two distinct users (`alice`, `bob`) in `secured` mode plus a delegated `kbl_pat_*` token.

## Steps

| # | Action | Expected |
|---|---|---|
| S-430.1 | As `alice`, save a personal MCP server `my-notion` with `scope: "user"`, list effective servers for `alice` and `bob`, then try saving a personal server with ID `linear` (matching a shared platform/project server). | `my-notion` appears only for `alice` with `source: "user"` alongside shared servers; `bob` does not see `my-notion`. Attempting to shadow shared ID `linear` fails with `409` conflict without modifying shared config. |
| S-430.2 | In `secured` mode with `allowUserMcpServers` unset (`false`), request `GET`/`PUT` with `scope: "user"`; then enable `allowUserMcpServers: true` as platform admin and attempt saving a `stdio` or loopback URL as `alice`. | When disabled, user MCP calls fail closed with `403 KB_AUTH_FORBIDDEN` and Studio displays a clear policy notice. When enabled, HTTPS public personal servers succeed while `stdio` and private/loopback/NAT64/metadata targets remain blocked with `403`. |
| S-430.3 | Query personal MCP servers with a delegated `kbl_pat_*` token, machine principal, or automation execution (cron/webhook). | Personal MCP servers are not returned or mutated for delegated PATs, machine principals, or background automations without explicit delegation. |
| S-430.4 | Open **Settings → Account → My connections** (`/account/connections`) in Studio across desktop, tablet, and mobile in EN and RU. | The page uses `L1` hairline panels, shows clear policy/disabled messaging when unavailable, supports adding/editing/testing (with confirmation modal)/removing personal MCP servers, and keeps shared server IDs read-only/unshadowable. |

## References

- [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [ADR-0064](../../adr/0064-execution-scoped-plugin-settings-and-user-preferences.md)
- [S-374](./S-374-agent-project-settings.md), [S-384](./S-384-agent-mcp-ipc-and-secret-boundaries.md)

---
id: S-438
title: Platform — mcp.json import and secret hygiene
persona: developer
area: platform
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer or admin I can paste or upload an existing Cursor, Claude, or VS Code `mcp.json` file to preview and import remote/local MCP servers in one step, while plaintext secrets and policy-violating targets are rejected safely without echoing secret values.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Accepts `mcpServers` (Cursor/Claude) and `servers` (VS Code) schemas including `stdio`, `http`, `sse`. |
| `secured` | supported | Rejects `stdio`, non-HTTPS URLs, and domains outside `allowedRemoteDomains`; rejects Host `${KB_MCP_*}` refs in `user` scope. |

## Prerequisites

- [ ] A registered project and authenticated user with access to `/admin/platform/mcp` or `/account/connections`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-438.1 | Preview and import valid Cursor/Claude `{ "mcpServers": ... }` and VS Code `{ "servers": ... }` JSON payloads containing remote HTTP/SSE servers (mapping `streamable-http` to `http`). | Preview detects format and lists normalized entries cleanly; import persists valid servers into the selected scope (`platform`, `project`, or `user`). Payloads exceeding 256 KiB, JSON nesting depth 32, or 128 servers fail closed with `PAYLOAD_TOO_LARGE`, `NESTING_TOO_DEEP`, or `TOO_MANY_SERVERS` without echoing payload contents (size and depth checks run before `JSON.parse`). |
| S-438.2 | Submit an `mcp.json` payload containing a literal bearer token / API key in `headers`, `env`, `args`, or embedded URL credentials. | Parser rejects the offending entry with a clear field-level issue that **never echoes** the literal secret value. |
| S-438.3 | Submit a `stdio` server or `http://` URL in `secured` mode, or Host `${KB_MCP_*}` env/header refs in `user` scope. | Each policy-violating entry is blocked with a clear reason and never persisted. |

## References

- [ADR-0070](../../adr/0070-marketplace-mcp-catalog-and-oauth.md)
- [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [S-430](./S-430-user-scoped-personal-mcp-connections.md)

---
id: S-436
title: Marketplace — MCP server catalog and 1-click connect or request
persona: developer
area: platform
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As an administrator or developer I can browse curated and external MCP servers directly in Marketplace (`kind: 'mcp-server'`), connect them to a project, platform, or my personal account in a couple of clicks (or request them for a project when I lack write permissions), without installing npm packages or hand-authoring transport config.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Curated catalog and optional external feeds enabled; `platform`, `project`, and `user` scopes available. |
| `secured` | supported | SSRF policy enforced on feeds and target URLs; optional `allowedRemoteDomains` and `allowedCatalogSources` restrict allowed sources and domains. |

## Prerequisites

- [ ] A registered project and authenticated users with admin (`plugins:write` / `platform-settings:write`) and member (`projects:read` only) permissions.
- [ ] Marketplace catalog accessible via `GET /api/v1/platform/mcp/catalog`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-436.1 | Open Marketplace → Discover and filter by `MCP servers` (`kind: 'mcp-server'`). | Curated remote MCP server descriptors (Figma, Linear, GitHub, Notion, Sentry, Cloudflare, Context7) render with name, publisher, description, and transport/OAuth badges. No npm package installation is triggered. |
| S-436.2 | Configure an external MCP Registry / JSON feed URL (including one unreachable feed and one unsafe private/metadata IP feed) in `mcpPolicy.catalogFeeds` and fetch the catalog. | Valid entries merge cleanly alongside curated servers; the unreachable feed fails gracefully without breaking the catalog; private/metadata/non-HTTPS feed URLs in `secured` mode are rejected by SSRF policy. |
| S-436.3 | Set `mcpPolicy.allowedRemoteDomains: ["mcp.figma.com"]` in `secured` mode and attempt to save/connect a server on `mcp.linear.app` vs `mcp.figma.com`. | `mcp.linear.app` is rejected with `403 KB_AUTH_FORBIDDEN`, while `mcp.figma.com` is permitted. |
| S-436.4 | As an admin, click **Connect** on a catalog MCP server and select `project` or `platform` scope (or `user` scope when allowed); as a member without write permission, click **Request for project**. | Admin connection persists the server descriptor cleanly (and offers immediate OAuth authorization when `auth.type === 'oauth'`). Member request creates a pending ADR-0068 proposal via `POST /api/v1/platform/mcp/proposals` instead of writing directly. |

## References

- [ADR-0069](../../adr/0069-marketplace-mcp-catalog-and-oauth.md)
- [ADR-0068](../../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md)
- [S-429](./S-429-platform-mcp-proposals-and-activity-approval.md), [S-430](./S-430-user-scoped-personal-mcp-connections.md)

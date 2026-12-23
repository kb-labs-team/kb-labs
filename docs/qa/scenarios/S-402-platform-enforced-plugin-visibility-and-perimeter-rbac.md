---
id: S-402
title: Plugins — enforce platform-level plugin visibility and execution perimeter across all planes and automations
persona: team-admin
area: security
priority: P0
status: planned
release: false
modes: [secured]
surfaces: [studio, cli, api, agent]
---

## Goal

For any plugin — even one with zero RBAC code — the platform synthesizes `plugin:<pluginId>:access`, exposes an `Enabled / Hidden` toggle per role, and enforces it across Studio registries/widgets/UI, REST/SSE/WebSocket (`101`) endpoints, `/commands/execute` and `/api/v1/execute`, global `/clients/connect` execution streams, MCP tools, and background workflows/cron/webhooks.

## Prerequisites

- [ ] Secured platform with two projects (`project-alpha`, `project-beta`) and an installed RBAC-unaware plugin `@kb-labs/demo-plain` declaring a Studio V2 page/menu, `GET` and `POST` REST routes, an SSE stream, a WebSocket channel, and CLI command `demo-plain hello` (exposed in MCP as `kb-labs-demo-plain__demo-plain_hello`).
- [ ] User `dev-alice` holds `developer` on `project-alpha` (`plugin:@kb-labs/demo-plain:access` **enabled**) and `restricted-dev` on `project-beta` (`plugin:@kb-labs/demo-plain:access` **disabled**, while still holding `workflows:write` on `project-beta`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-402.1 | Open Studio `/admin/roles` and request `GET /api/v1/admin/rbac/catalog` | `@kb-labs/demo-plain` automatically appears with an `Enabled / Hidden` toggle (`plugin:@kb-labs/demo-plain:access`) despite declaring no `rbac` block in `ManifestV3`. |
| S-402.2 | Signed in as `dev-alice`, open Studio in `project-alpha` (allowed), then switch active project to `project-beta` (denied) and navigate directly to `/p/demo-plain` in `project-beta` | In `project-alpha`, `@kb-labs/demo-plain` renders in sidebar, command palette, and page (`GET` and `POST` succeed). Switching to `project-beta` clears prior state: `/api/v1/projects/project-beta/rest/studio/registry` omits `@kb-labs/demo-plain`, sidebar and command palette hide it, `/p/demo-plain` renders `<ForbiddenPage />` (403), and widget `.js` requests under `project-beta` return HTTP 403 `KB_AUTH_FORBIDDEN`. |
| S-402.3 | Using `dev-alice`'s credentials, invoke `@kb-labs/demo-plain`'s `GET` and `POST` REST routes, SSE stream, and WebSocket upgrade under `project-alpha` (positive control) and under `project-beta`; then revoke `plugin:@kb-labs/demo-plain:access` on `project-alpha` while SSE and WS connections are open | Under `project-alpha`, REST and SSE return HTTP 200 and WebSocket upgrade succeeds with HTTP **101 Switching Protocols**. Under `project-beta`, REST, SSE, and WS upgrade all fail before handler execution with HTTP 403 `KB_AUTH_FORBIDDEN`. Revoking access on `project-alpha` terminates the open SSE and WS streams immediately. |
| S-402.4 | Signed in to CLI as `dev-alice`, run `kb demo-plain hello --json` in `project-alpha` and in `project-beta` | `project-alpha` exits 0 with plugin output; `project-beta` exits non-zero with `KB_AUTH_FORBIDDEN` and zero handler executions. |
| S-402.5 | Connect an MCP client as `dev-alice` to `project-alpha` and `project-beta` MCP endpoints (`POST /api/v1/projects/<id>/mcp`), run `tools/list`, and invoke `tools/call` on `kb-labs-demo-plain__demo-plain_hello` | `project-alpha` lists and executes `kb-labs-demo-plain__demo-plain_hello`. `project-beta` omits `kb-labs-demo-plain__*` from `tools/list` and rejects direct `tools/call` with `KB_AUTH_FORBIDDEN`. |
| S-402.6 | Call generic `POST /api/v1/execute` for `@kb-labs/demo-plain` with (a) omitted `projectId`, (b) conflicting/unregistered `handlerRef`, (c) `projectId: "project-beta"`, and (d) `projectId: "project-alpha"` | Cases (a), (b), and (c) fail closed (`400`/`403 KB_AUTH_PROJECT_SCOPE_REQUIRED` or `KB_AUTH_FORBIDDEN`) prior to host dispatch or NDJSON execution allocation; case (d) succeeds against `project-alpha`'s runtime. |
| S-402.7 | As `dev-alice` on `project-beta` (who holds `workflows:write` but lacks `plugin:@kb-labs/demo-plain:access`), trigger an interactive workflow step invoking `@kb-labs/demo-plain`, and separately trigger a cron/webhook automation on `project-beta` whose `AutomationGrant` excludes `@kb-labs/demo-plain` | Both the interactive workflow step and the ungranted cron/webhook step fail closed before running `@kb-labs/demo-plain` (`403 KB_AUTH_FORBIDDEN`); `workflows:write` or `_system` cannot bypass `plugin:<id>:access`. |
| S-402.8 | On global WebSocket `/clients/connect` and `POST /api/v1/execute/:id/cancel`, attempt as `dev-alice` to subscribe to output or cancel an active execution running in `project-beta` (or an inaccessible private project in the same tenant) | Subscription and cancellation are rejected with `KB_AUTH_FORBIDDEN` because execution records bind and check `(tenantId, projectId, pluginId)` rather than tenant namespace alone. |
| S-402.9 | Request `/studio/registry`, plugin discovery endpoints, `remoteEntry.js`, chunks, and `/plugins/@kb-labs/demo-plain/widgets/*` using (a) unauthenticated `GET` and `HEAD`, (b) project-less URLs in `secured` mode, and (c) `dev-alice` immediately after access revocation | Unauthenticated `GET`/`HEAD` and project-less widget URLs are denied (`401`/`403`), responses carry `Cache-Control: private, no-store`, and post-revocation asset/registry fetches fail immediately. |

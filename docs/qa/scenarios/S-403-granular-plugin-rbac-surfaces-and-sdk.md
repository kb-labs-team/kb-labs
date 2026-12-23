---
id: S-403
title: Plugins — enforce custom plugin RBAC capabilities across surfaces, streams, IPC handlers, async workflows, and Studio UI
persona: plugin-author
area: plugins
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, cli, api, agent]
---

## Goal

An enterprise or author plugin declares custom capabilities (`ManifestV3.rbac.permissions`), gates commands, REST routes, SSE streams, WebSocket channels, MCP tools, and Studio pages/menus/panels declaratively (`requiredPermissions`), preserves originating credential constraints across asynchronous workflows, and enforces fine-grained sub-feature checks through IPC-safe `ctx.caller` and race-free `usePermissions()`.

## Prerequisites

- [ ] Installed plugin fixture `@acme/release-pro` declaring `rbac.permissions`: `approve-prod` (`defaultGrant: "admin"`) and `force-push` (`defaultGrant: "admin"`), plus:
  - CLI command `release-pro plan` (MCP tool `acme-release-pro__release-pro_plan`, requires only `plugin:@acme/release-pro:access`),
  - CLI command `release-pro approve` (MCP tool `acme-release-pro__release-pro_approve`, `requiredPermissions: ["approve-prod"]`),
  - CLI command & REST route `release-pro publish` (checks `ctx.caller.requirePermission("force-push")` when `--force` / `{"force":true}` is passed),
  - SSE stream `/events/prod-approvals` (`requiredPermissions: ["approve-prod"]`) and WebSocket channel `/ws/release-control` (`requiredPermissions: ["force-push"]`),
  - Studio page, nested menu, and `StudioPanelEntry` rendering `<ForcePushToggle />` and `<ApproveButton />` via `usePermissions()` from `@kb-labs/sdk/studio`.
- [ ] Second installed plugin `@acme/audit-helper` also declaring slug `approve-prod` (`plugin:@acme/audit-helper:approve-prod`) to verify namespace isolation.
- [ ] In `secured` mode: `dev-alice` holds `developer` (`plugin:@acme/release-pro:access` only) and `lead-dana` holds `tech-lead` (`plugin:@acme/release-pro:access` + `plugin:@acme/release-pro:approve-prod` + `plugin:@acme/release-pro:force-push`) on `project-alpha`, and only `developer` on `project-beta`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-403.1 | Request `GET /api/v1/admin/rbac/catalog` and open Studio `/admin/roles` | `@acme/release-pro` displays its master `Enabled / Hidden` toggle and nested capabilities `plugin:@acme/release-pro:approve-prod` and `plugin:@acme/release-pro:force-push` independently of `@acme/audit-helper`'s `plugin:@acme/audit-helper:approve-prod`. Any manifest attempting to register a reserved platform permission (`users:write`) or foreign plugin prefix fails validation. |
| S-403.2 | As `dev-alice`, run `kb release-pro plan --json`, run `kb release-pro approve --json`, and test MCP `tools/list` + `tools/call` for `acme-release-pro__release-pro_plan` and `acme-release-pro__release-pro_approve`; repeat as `lead-dana` | For `dev-alice`, `release-pro plan` and `acme-release-pro__release-pro_plan` succeed, while `release-pro approve` fails before handler execution (`403 KB_AUTH_FORBIDDEN`) and `acme-release-pro__release-pro_approve` is omitted from `tools/list` and rejected on direct `tools/call`. For `lead-dana`, both commands and MCP tools are listed and succeed. |
| S-403.3 | As `dev-alice`, run `kb release-pro publish --json` and `POST .../release-pro/publish` (`{"force":false}`), then invoke `--force` / `{"force":true}` with spoofed ingress header `x-kb-auth-permissions: ["*"]`; repeat `--force` as `lead-dana`, and test `ctx.caller.hasPermission("plugin:@acme/audit-helper:approve-prod")` inside `@acme/release-pro` | Non-force publish succeeds for `dev-alice` across CLI and REST (spoofed `x-kb-auth-*` headers are stripped at ingress and absent from `ctx.hostContext.headers`). Passing `--force` fails for `dev-alice` via `ctx.caller.requirePermission("force-push")` (`403 KB_AUTH_FORBIDDEN`) and succeeds for `lead-dana`. Cross-plugin namespace checks throw `KB_RUNTIME_INPUT_INVALID`. |
| S-403.4 | Open `@acme/release-pro`'s Studio page, gated submenu, and context panel as `dev-alice` and as `lead-dana` on `project-alpha`, then rapidly switch Studio between `project-alpha` and `project-beta` with delayed permission responses | `PluginPageV2` and `PluginContextPanel` resolve short capability slugs (`hasPermission("force-push")`) against `@acme/release-pro`: `dev-alice` never sees `<ForcePushToggle />`, `<ApproveButton />`, or gated submenus/panels; `lead-dana` sees them on `project-alpha`, and rapid switching to `project-beta` cancels stale requests and clears privileged controls before rendering `project-beta`. |
| S-403.5 | In a real `local` solo installation (`access.mode: "local"`), open `@acme/release-pro` in a live browser and invoke CLI/REST `--force`, then configure `policy.localSimulatePermissions: ["plugin:@acme/release-pro:access"]` and re-verify both Studio browser UI and CLI/REST | Default `local` mode grants wildcard `*` so Studio `usePermissions().hasPermission("force-push")` renders `<ForcePushToggle />` and backend `ctx.caller.hasPermission("force-push")` succeeds; under `localSimulatePermissions`, the live browser hides `<ForcePushToggle />` and backend `--force` returns `403 KB_AUTH_FORBIDDEN`. |
| S-403.6 | Test `@acme/release-pro`'s capability-gated SSE (`/events/prod-approvals`) and WebSocket (`/ws/release-control`) as `dev-alice` (who has plugin access but lacks capabilities) and as `lead-dana` (who has both), revoke `force-push` from `lead-dana` while retaining `plugin:@acme/release-pro:access`, and execute `@acme/release-pro` across `in-process` and `worker-pool` IPC backends (including an undeclared platform adapter call as `Owner`) | `dev-alice` is denied on `/events/prod-approvals` and `/ws/release-control` (`403 KB_AUTH_FORBIDDEN`) while ordinary plugin routes still work; `lead-dana` connects (`200` SSE, `101` WS), and revoking `force-push` closes `/ws/release-control` within `<= 1s` without breaking `lead-dana`'s base plugin access. IPC `PluginCallerDescriptor` behaves identically across `in-process` and `worker-pool`, while `Owner`'s `*` never bypasses Axis A `PermissionSpec` governance (`INV-14`). |
| S-403.7 | As `lead-dana` (who holds `force-push`), mint a narrower PAT (`workflows:write` + `plugin:@acme/release-pro:access`, **excluding** `force-push`) and start an interactive workflow running `release-pro plan` then `release-pro publish --force` (and a child workflow); separately pause a valid PAT-initiated workflow, revoke that PAT, and attempt resume/retry; also test a durable cron/webhook `AutomationGrant` lacking `force-push` | `InitiatingPrincipalRef` preserves the PAT's constraints rather than collapsing to `lead-dana`'s `userId`: `release-pro plan` runs, while `publish --force` and child escalation fail (`403 KB_AUTH_FORBIDDEN`) despite `lead-dana` personally holding `force-push`. Revoking the PAT blocks paused workflow resume/retry immediately, and cron/webhook runs without `force-push` in `AutomationGrant` fail closed. |
| S-403.8 | Revoke `plugin:@acme/release-pro:approve-prod` from `tech-lead`, then upgrade `@acme/release-pro` to a newer version that still declares `defaultGrant: "admin"` and adds a new capability `rollback-prod`, and attempt to load a conflicting plugin with a colliding normalized MCP tool name | Upgrading preserves the revocation of `approve-prod` (`defaultGrantApplied: true` is never re-applied), applies `defaultGrant` only to new `rollback-prod`, and MCP rejects colliding normalized tool names at registration time. |

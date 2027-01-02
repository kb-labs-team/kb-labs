---
id: S-483
title: Agents — Negative RBAC, split proposal gates and cross-project isolation
persona: team-member
area: agents
priority: P0
status: active
release: true
modes: [local, secured]
surfaces: [studio, cli, api]
---

## User value

As a security owner I can rely on strict enforcement of built-in and custom RBAC roles, split approval authorities, principal isolation and cross-project boundaries across Studio, CLI and API.

## Prerequisites

- [ ] Two registered projects (`A` and `B`) in `secured` mode with `owner`, `org-admin`, `project-admin`, `developer`, `viewer`, and a custom role granting only `plugin:@kb-labs/agents:access` + `projects:read` + `plugin:@kb-labs/agents:sessions-delete`.
- [ ] Local mode instance with a scoped `kbl_pat_*` token and `kbl_app_*` token.

## Steps

| # | Action | Expected |
|---|---|---|
| S-483.1 | Sign in as `viewer` in project `A`. Open `/p/agent`, inspect history/diff, attempt `POST /v1/plugins/agents/run`, attempt `POST /v1/plugins/agents/backends/codex/verify`, and update own `scope: "user"` preference via `PATCH /api/v1/plugins/settings`. | UI renders read-only with disabled composer and clear role explanation. `POST /run` and `verify` fail closed with `403`. `scope: "user"` preference update succeeds strictly for own `userId` and `userOverridable` scalar paths (`ADR-0065 §9`), while `scope: "project"` returns `403`. |
| S-483.2 | Test **MCP server** proposal/mutation authorization (`ADR-0067:38`) across `developer`, `project-admin`, `org-admin`, and `owner` on both `project` and `platform` scopes. | `platform` scope requires `platform-settings:write` + human operator + same-origin/CSRF + owner step-up. `project` scope requires `projects:read` + (`plugins:write` ∨ `platform-settings:write`) + human operator + same-origin/CSRF. `developer` is rejected with `403` on both scopes. |
| S-483.3 | Test **trigger** proposal approval (`ADR-0071`) and interactive **tool confirmation** (`ToolApprovals`) separately. | Trigger approval requires `activity:answer` + `project:automations:manage` and applies subscription + grant atomically. Tool confirmation requires `activity:answer` bound to the active `runId`/`sessionId` and grants no project-wide permissions. |
| S-483.4 | Attempt human-only operations (`verify`, MCP approval, trigger approval, local plugin trust grant) using `kbl_pat_*`, `kbl_app_*`, and `AutomationPrincipal`. | Every call fails closed with `403 KB_AUTH_FORBIDDEN` before mutating state or spawning a process. |
| S-483.5 | Access project `B`'s session ID, `net-diff`, `workspace-context`, or surface descriptor while scoped to project `A`, and inspect `@kb-labs/agents` for cross-plugin permission checks. | Cross-project requests fail with `403`/`404` without leaking session names, branches, counts or diffs. `@kb-labs/agents` never checks `plugin:<otherPluginId>:*` (`S-403.3`); Studio Host enforces target plugin access via `canOpenPluginSurface()`. |
| S-483.6 | Inspect `GET /v1/plugins/agents/backends` and `kb agent backends list --json` in `secured` mode with stripped env. | Only `native` is exposed; zero host `PATH` probing occurs and CLI execution attempts reject with `403` before spawn (`S-413.4`). |
| S-483.7 | Test (a) a custom role with `plugin:@kb-labs/agents:access` + `projects:read` + `plugin:@kb-labs/agents:sessions-delete` (without `run`), (b) a custom role with `access` + `run` (without `sessions-delete`), and (c) `org-member` / `guest` without project membership. | Role (a) can read and delete permitted sessions via `DELETE /sessions/:id` but gets `403` on `POST /run`. Role (b) can run chats but cannot delete others' sessions. `org-member`/`guest` without project role gets `403` across REST, WS, and Studio routes with zero project metadata leakage. |
| S-483.8 | Set sensitive environment variables (`OPENAI_API_KEY`, `KB_TOKEN`, `kbl_pat_*`) in a project under a deep host path. Inspect `GET /workspace-context`, `GET /backends`, `GET /sessions/:id/net-diff`, `SurfaceFallbackCard`, and `kb agent run --json` / `--debug` error output. | Zero secret values, auth headers, OAuth tokens, or unredacted host home paths appear in any API response, UI DOM, or non-debug CLI stdout/stderr. |
| S-483.9 | Send cross-origin `POST /backends/codex/verify`, `DELETE /sessions/:id`, `POST /run`, and MCP/trigger proposal approvals without valid same-origin / CSRF headers. | Every mutation fails closed with `403` before invoking any backend binary, runner, or database write. |
| S-483.10 | In `secured` mode, invoke session/run/diff read routes and the session WebSocket with (a) a `viewer` carrying `plugin:@kb-labs/agents:read` (`defaultGrant: 'member'`) and (b) a zero-permission caller. Attempt `POST/PATCH/DELETE /sessions/:id/queue*` as a `viewer` or non-owner user against an active developer session, and attempt `POST /sessions/:id/rollback` without `plugin:@kb-labs/agents:fs-write`. | `plugin:@kb-labs/agents:read` governs read routes and the WS channel (`viewer` succeeds; zero-permission caller receives `403 KB_AUTH_FORBIDDEN`). `queue*` mutations enforce `plugin:@kb-labs/agents:run` and session ownership (or `plugins:write`) so a `viewer` or non-owner receives `403 KB_AUTH_FORBIDDEN` and cannot inject prompts into another user's active run. `rollback` enforces human operator + `run` + `fs-write`. |
| S-483.11 | Inspect the `@kb-labs/agents` manifest routes and call `GET /sessions/:id/runs/:agentId` with (a) a missing session ID, (b) a missing run ID, (c) a path-traversal ID (`../etc`), and (d) a vendor-style ID containing `.` and `:`. | Legacy pre-ADR-0067 `/settings/mcp/*` routes are absent from `@kb-labs/agents` manifest. Missing session/run returns HTTP `404` with `KB_RUNTIME_RESOURCE_NOT_FOUND` (never `500`), invalid traversal ID returns HTTP `400` with `KB_RUNTIME_INPUT_INVALID`, and vendor IDs containing `.` and `:` are accepted cleanly. |

## References

- [ADR-0061](../../adr/0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [ADR-0065](../../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md)
- [ADR-0067](../../adr/0067-platform-owned-mcp-registry-and-external-connect.md)
- [ADR-0071](../../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md)
- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)

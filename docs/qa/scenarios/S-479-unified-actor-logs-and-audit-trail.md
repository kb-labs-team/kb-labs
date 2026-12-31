---
id: S-479
title: Unified actor-attributed logs and durable audit trail
persona: team-admin
area: security
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [studio, cli, api, agent]
---

## Goal

Operators, org admins, project admins, and CTOs can answer who did what, when, to which target, using which credential/executor, and with what terminal outcome from a single unified `logs` store across auth, RBAC/IAM, plugins, CLI commands, MCP tools, and workflows — with trustworthy platform provenance, declarative `expiresAt` retention, strict tenant/project scoping, CLI parity, and a calm EN/RU Studio Audit view linked to correlated technical logs.

## Prerequisites

- [ ] Secured multi-project platform with root `owner`, secondary `org-admin`, `project-admin` on `project-alpha`, developer `vasya` on `project-alpha` (denied on `project-beta`), and a second isolated tenant `tenant-b`.
- [ ] A user holding `users:read` only (without `audit:read` or `logs:read`) for permission boundary verification.
- [ ] Installed plugin fixture exposing `GET` and `POST` REST routes, a CLI command, an MCP tool, a workflow handler, and a handler that attempts to spoof `actorId`, `origin: 'platform'`, `event: 'rbac.role.deleted'`, and `tenantId`.
- [ ] Persistent `documentDatabase` shared across Host/Gateway and project-runtimes (REST, Workflow, MCP), with `logPersistence` configured with declarative `retention.rules` in `kb.config.jsonc`.
- [ ] Local-mode platform instance (`auth: off`) for verifying local operator labeling and honest Studio local-mode banner.

## Steps

| # | Action | Expected |
|---|---|---|
| S-479.1 | Submit a failed login with a wrong password, then sign in with a valid browser session, perform an authenticated request, and query `GET /api/v1/admin/logs` | Successful login records `origin: "platform"`, `event: "auth.login"`, `outcome: "success"`, `actorType: "user"`, `actorId`, `actorLabel`, `tenantId`, and a unique server-generated `eventId`. Failed login records `actorType: "anonymous"` (never trusting the unverified email as authenticated identity), `outcome: "denied"`, and zero password leakage. |
| S-479.2 | Signed in as `org-admin`, create a custom role, edit its permissions, assign it to `vasya`, update a project membership and an `AutomationGrant`, and delete the custom role; then inspect `GET /api/v1/admin/logs` | Every successful IAM/RBAC mutation emits a confirmed `origin: "platform"` record in `logs` with `actorId`, `actorLabel`, `targetType`, `targetId`, `targetLabel` (preserving the human-readable name even after deletion), `outcome: "success"`, and a compact `{ added, removed }` permission diff with zero secrets. |
| S-479.3 | As secondary `org-admin` (or `vasya`), attempt a forbidden privilege escalation and an Owner mutation (`POST /auth/users/<ownerId>/disable`) | Both mutations fail closed and roll back completely (`403 KB_AUTH_PRIVILEGE_ESCALATION` / `409 KB_AUTH_OWNER_PROTECTED`), while a durable `origin: "platform"` denial event (`outcome: "denied"`, `errorCode`) persists outside the rolled-back transaction in `logs`. |
| S-479.4 | As `vasya`, invoke the installed plugin via (a) `GET` REST route (200), (b) `POST` REST route (200), (c) `GET` REST route on forbidden `project-beta` (403), (d) `POST /api/v1/execute` (including retry/terminal result), and (e) CLI command via project runtime | All correlated log entries (`traceId`/`requestId`) keep `actorId`, `actorType: "user"`, and `actorLabel` distinct from `executorType: "plugin"` and `executorId`. Mutating `POST`, `execute`, CLI command, and forbidden `403` `GET` produce `origin: "platform"` audit records with terminal outcome; routine `200` `GET` stays in operational logs only and does not flood the audit feed. |
| S-479.5 | As `vasya` using a Personal Access Token (`kbl_pat_*`), invoke an MCP tool (`tools/call`) and trigger an authenticated command carrying a `secret: true` flag | `mcp.tool.call` is durably confirmed before the MCP response returns (`D49`) with `actorId`, `credentialId`, `projectId`, `tool`, `outcome`, and `correlationId`. Zero tool arguments, PAT values, cookies, passwords, or secret flag values appear anywhere in `logs`. |
| S-479.6 | Trigger a workflow manually as `vasya` and separately via a configured cron/webhook `AutomationGrant`, allowing both runs to complete | Both start (`workflow.triggered`) and terminal (`workflow.completed`, failed, or cancelled) `origin: "platform"` events appear in `logs` with distinct initiators (`actorType: "user"` vs `actorType: "automation"`) and `executorType: "worker"`. |
| S-479.7 | Persist more than 2,000 log records, then query events via both `GET /api/v1/admin/logs` (with cursor pagination and `GET /api/v1/admin/logs/export`) and `kb logs query --actor-id <vasyaId> --event rbac.* --outcome success --target-id <id> --json` | Both API and CLI read directly from `persistence` (no 2,000-row `HybridLogReader` truncation), paginate deterministically by `(timestamp DESC, logId DESC)`, return consistent persisted events, and server-side export honours active filters with explicit cap/truncation metadata. |
| S-479.8 | Call `GET /api/v1/admin/logs`, `GET /api/v1/admin/logs/export`, and all 7 project REST `/api/v1/projects/:projectId/rest/logs*` endpoints (`query`, `:id`, `related`, `context`, `stream`, `stats`, `summarize`) as: (a) unauthenticated, (b) user with only `users:read`, (c) `tenant-b` admin, and (d) `project-admin` on `project-alpha` | Unauthenticated requests return `401`. Users lacking `audit:read`/`logs:read` return `403 KB_AUTH_FORBIDDEN` even when holding `users:read`. `tenant-b` admin sees zero `tenant-a` records. `project-admin` on `project-alpha` sees only `project-alpha` events/logs and is denied on `project-beta` and org-only IAM events. AI `summarize` never sends `origin: "platform"` security events to the LLM. |
| S-479.9 | Configure short retention for ordinary `info` logs and long retention for `auth.*`, `rbac.*`, `plugin.*`, `mcp.*`, and `workflow.*` via `kb.config.jsonc` (`retention.rules`); run a confirmed RBAC mutation and an ordinary `info` log, immediately crash/restart (`SIGKILL` + restart) the host process, wait past the short TTL cleanup cycle, and invoke a plugin handler attempting `ctx.platform.logger.info('spoof', { actorId: 'owner', origin: 'platform', event: 'rbac.role.deleted', tenantId: 'other' })` | Confirmed audit record survives immediate crash/restart and persists with its computed `expiresAt` after ordinary `info` logs expire and are deleted by cleanup. The spoofed plugin log retains the real platform `actorId`, `tenantId`, `projectId`, `pluginId`, and `origin: "plugin"`, and never appears in `origin: "platform"` audit queries. |
| S-479.10 | In Studio (live unmocked build), sign in as `org-admin`, open `Administration → Audit` (`/admin/audit`), filter by `vasya` (`actorId` selector), preset (`Denials`, `Access & RBAC`, `Plugins & Tasks`), time range, and project; inspect a row, copy a pinned investigation link (absolute `from`/`to` or `eventId`), jump to correlated technical logs (`logs:read` gated), switch `EN ↔ RU` live, check local-mode banner on a local instance, verify `Actions | All logs` view for `project-admin` on `/observability/logs`, and inspect Desktop (`1440×900`), Tablet (`834px`), and Mobile (`390×844`) viewports and empty/loading/error/degraded/403 states | `/admin/audit` renders 0 solid primary CTAs in the header, secondary `Export JSON`, canonical dot-separated event codes (e.g. `rbac.role.updated`, `workflow.completed`) without hardcoded event translation maps, `actorLabel`, `targetLabel`, and quiet result marks (accent only for `denied`/`failure`). Drawer shows `actorLabel`, `targetLabel`, compact RBAC diff, `credentialId`, copyable pinned link, and correlated logs gated on `logs:read`. `EN ↔ RU` updates live without reload. Local mode shows an honest banner. Mobile (`390×844`) renders an inset list with zero horizontal scroll (`scrollWidth <= clientWidth`). All 6 states render honestly without loading-as-empty flashes. |

## Related cases

- [S-253](./S-253-mcp-token-agent-session.md) — MCP PAT durable audit (`D49`).
- [S-270](./S-270-platform-plugin-workflow-logs.md) — Platform, plugin, and workflow log queries in CLI and Studio.
- [S-378](./S-378-studio-observability-console.md) — Studio observability console and correlated log inspector.
- [S-400](./S-400-owner-protection-delegated-iam-and-break-glass-recovery.md) — Owner protection and transactional IAM privilege ceiling.
- [S-401](./S-401-organization-and-project-scoped-rbac.md) — Organization and project-scoped RBAC.
- [S-402](./S-402-platform-enforced-plugin-visibility-and-perimeter-rbac.md) — Plugin visibility and execution perimeter.
- [S-403](./S-403-granular-plugin-rbac-surfaces-and-sdk.md) — Granular plugin RBAC surfaces.

---
id: S-253
title: MCP — connect an agent with a personal token
persona: team-member
area: agents
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [cli, agent, api]
---

## Goal

Give an external agent access to one project's MCP tools with a personal API token, observe its tool call, and cut off access by revoking or expiring the token.

## Prerequisites

- [ ] A running platform with project A registered and a mutating plugin command installed in that project.
- [ ] In secured mode, a signed-in user with a personal token and credentials for the external MCP client. MCP enforces ADR-0063 two-tier plugin RBAC (`plugin:<id>:access` + `requiredPermissions`) intersected with the PAT's `allowedProjectIds` and `allowedPermissions`.
- [ ] In local mode, the local project MCP endpoint is reachable on loopback.

## Steps

| # | Action | Expected |
|---|---|---|
| S-253.1 | In secured mode, run `kb auth tokens --name "project agent" --expires-in-days 1 --json` | JSON contains the one-time token and token metadata with name `project agent` and an expiry within one day. |
| S-253.2 | Configure the external MCP client to connect to project A's URL from `kb mcp config claude --json` and send the token as a Bearer credential | The client establishes an MCP session to project A. Under default `gateway.access.localMcpAuth: "required"`, unauthenticated MCP requests return HTTP 401 in both local and secured modes; explicit `localMcpAuth: "optional"` permits tokenless local requests. |
| S-253.3 | Call `tools/list`, then call the listed mutating tool with valid arguments; inspect the durable audit record and analytics event separately | `tools/list` returns the project A tool catalog; the mutating call returns its successful MCP result and performs the operation in project A. A durable record in the platform audit collection contains the authenticated `userId` and API `tokenId`, project, tool, `success` outcome, correlation ID, and timestamp. It contains no tool arguments or secrets, and the analytics event remains separate. A catalogued tool-call failure also produces one audit record with its error code as the outcome. |
| S-253.4 | In secured mode, revoke the token with `kb auth tokens --revoke <TOKEN_ID> --json`, then call `tools/list` and `tools/call` again over the existing client connection | Revocation succeeds; both subsequent requests return HTTP 401 and do not return tools or execute the command. |
| S-253.5 | In secured mode, create a second one-day token, wait until its recorded expiry, then call `tools/list` over the existing client connection | The request returns HTTP 401 and no tool catalog is returned. |
| S-253.6 | Create two PATs for the same user (in `local` or `secured` mode) with different role/explicit permission scopes (e.g., `role:viewer` vs `role:developer` or explicit plugin permissions), call `tools/list` with each, and attempt a direct `tools/call` of a mutating tool disallowed by the narrower token | Each PAT receives an independent `tools/list` catalog scoped to its own permissions with no cache bleed between tokens of the same user. Direct `tools/call` of a disallowed tool fails closed with an authorization error without executing the command. |
| S-253.7 | In `local` mode with default `gateway.access.localMcpAuth: "required"`, call project A's MCP endpoint without a token, with an invalid/revoked PAT, with a project-B-scoped PAT, and with a valid project-A PAT (even when `policy.localSimulatePermissions` grants `*`) | Missing, invalid, and revoked credentials return HTTP 401 with no fallback to `local-admin`. A project-B PAT is denied for project A (`403`). A valid project-A PAT executes strictly within its own persisted scope, unaffected by `localSimulatePermissions`. |

## Authorization behavior

MCP enforces ADR-0063 two-tier plugin RBAC (`plugin:<id>:access` and tool-level `requiredPermissions`) intersected with the caller's live permissions and PAT `allowedProjectIds`/`allowedPermissions`. Token-management tools remain restricted to human user sessions (`S-103.7`). Every `tools/call` writes a durable audit record containing identity (`userId`, `tokenId`), project, tool, outcome, correlation ID, and timestamp without tool arguments or secrets.

## Source

Token commands are in `cli/commands/src/commands/system/auth/auth-tokens.ts`; the MCP URL command is `cli/commands/src/commands/system/mcp/config.ts`. Secured MCP authentication and tool execution are implemented in `services/mcp/app/src/server.ts`; two-tier RBAC filtering and per-principal cache keys are in `services/mcp/app/src/mcp/tool-builder.ts` and `services/mcp/app/src/mcp/request-handler.ts`; analytics are emitted separately from the durable audit record. Existing project isolation expectations are in S-045 and S-140.

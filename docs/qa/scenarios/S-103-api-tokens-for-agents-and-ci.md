---
id: S-103
title: Authentication — create, use, and revoke a personal API token
persona: team-member
area: security
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli, studio, api, agent]
---

## Goal

A user gives an agent or CI a named personal token, then revokes access when it is no longer needed.

## Prerequisites

- [ ] Secured gateway and a signed-in member with project read access.

## Steps

| # | Action | Expected |
|---|---|---|
| S-103.1 | Run `kb auth tokens --name "nightly CI" --expires-in-days 90 --json` from the active platform root | The command uses the Gateway selected for that root (the installed receipt URL for a local root or the saved session URL for a client root). JSON contains `ok: true`, one `token` secret, and `tokenRecord` metadata with name `nightly CI` and expiry within 90 days; the secret is printed only on creation. |
| S-103.2 | Run `kb auth tokens --json` | The token list contains the token ID, name, issue and expiry times, and no token secret. |
| S-103.3 | Send `GET <gateway-url>/auth/me` with `Authorization: Bearer <token>` | HTTP 200 JSON contains the token owner's `email` and `tenantId`. |
| S-103.4 | Run `kb auth tokens --revoke <token-id> --json`, then repeat `GET <gateway-url>/auth/me` with the revoked secret | Revocation JSON reports `ok: true`; the profile request returns HTTP 401. |
| S-103.5 | Run `kb auth tokens --name "local agent" --json` without an expiry option | The new token is usable and its metadata has no expiry. |
| S-103.6 | Using `Authorization: Bearer <token>` (an agent/personal API token with `source: 'api-token'`), call `GET /auth/tokens`, `POST /auth/tokens`, `POST /auth/tokens/:id/revoke`, `GET /auth/sessions`, `POST /auth/sessions/revoke-all`, `POST /auth/sessions/:fam/revoke`, `POST /auth/password/change`, and run `kb auth tokens` | Every token, session, and password management request is rejected with HTTP 403 (`KB_AUTH_FORBIDDEN`) and a hint explaining that API tokens cannot manage account tokens, sessions, or passwords. `GET /auth/me` and `GET /auth/permissions` continue to succeed (`S-103.3`). |
| S-103.7 | List and invoke MCP token management tools (`kb-labs__auth_tokens_list`, `kb-labs__auth_tokens_create`, `kb-labs__auth_tokens_revoke`) once under a human user session (CLI bearer JWT or browser session) and once under an agent API token (`source: 'api-token'`) | Under a human user session, all three tools appear in `tools/list`, forward only the caller's `authorization`/`cookie`/`x-csrf-token` headers to Gateway `/auth/tokens`, and list, create (with optional `expiresInDays`), and revoke tokens. Under an agent API token (`source: 'api-token'`), all three tools are omitted from `tools/list` and direct `tools/call` requests are rejected with `KB_AUTH_FORBIDDEN`. |
| S-103.8 | As a signed-in human user in Studio, open the Account menu, navigate to `/account/tokens`, create a token with optional expiry, verify the one-time secret reveal, and revoke the token | `ApiTokensPage` is reachable from the Account menu at `/account/tokens`, lists owner metadata without secrets, displays a newly created secret once, and revokes the token cleanly. |
| S-103.9 | Create scoped PATs via `POST /auth/tokens` and `kb auth tokens` using `--project`, `--profile` (`all` or `role:<id>` snapshot resolved server-side), `--permissions`, and informational `--purpose` (`ci`, `mcp`, `agent`, `cli`); also send unknown body fields, unknown profiles or removed heuristic presets, conflicting `profile` + `allowedPermissions`, `allowedPermissions: []`, permissions above the caller's authority, and a scoped request when unified PDP is unavailable | Valid scoped requests persist `realm` (`local` or `secured`), `allowedProjectIds`, resolved `allowedPermissions` (`null` for `all`), `profileId`, and informational `purpose` metadata (printed on listing without secrets). Unknown body fields, unknown profiles, removed heuristic presets (`read-only`, `dev`, `ci`), and conflicting `profile` + `allowedPermissions` fail with HTTP 400 (`KB_RUNTIME_INPUT_INVALID`). Permissions exceeding the caller's authority fail with HTTP 403 (`KB_AUTH_PRIVILEGE_ESCALATION`). `allowedPermissions: []` produces zero authority. When unified PDP or principal is unavailable, creation fails closed (`KB_AUTH_FORBIDDEN`) without issuing a token. |
| S-103.10 | As a verified local operator or signed-in human user in Studio `/account/tokens`, switch project scope, load available roles and attenuated catalog permissions via `GET /auth/token-profiles` (optionally scoped by `?projectId=<id>`), select `By role`, `Custom` (grouped searchable `McpPermissionPicker`), or `Full access`, create the token, inspect its metadata tags, and revoke it | `GET /auth/token-profiles` attenuates returned `roles` and `catalog` permissions to the caller's effective PDP ceiling in the requested scope so users never see or pick permissions above their authority (even when `/api/v1/admin/rbac/catalog` is restricted for non-admins). Studio `/account/tokens` uses the unified segmented scope switcher (`By role` / `Custom` / `Full access`) and grouped searchable `McpPermissionPicker`, keeping `Create token` disabled in `Custom` mode until at least one grantable permission is selected. The new secret is shown once, list items display scope/role/purpose tags without secrets, and revoking removes active access cleanly. |
| S-103.11 | In `local` mode (`authEnabled: false`), mint a project-scoped PAT via `POST /auth/tokens` as the verified loopback operator, test cross-origin `Origin` / `Sec-Fetch-Site: cross-site` mutations, send invalid/revoked/expired/wrong-realm `Authorization: Bearer kbl_pat_*` headers and malformed Bearer headers, call `/auth/tokens*` and `/auth/roles*` with a valid PAT, and verify secured mode rejects a local-realm PAT | Verified loopback operator requests succeed with `realm: 'local'`. Foreign `Origin` or `cross-site` browser requests to `/auth/tokens*` and `/auth/roles*` fail with HTTP 403 (`KB_AUTH_FORBIDDEN`). Any invalid, revoked, expired, malformed, or wrong-realm credential returns HTTP 401 and never falls back to `local-admin`. Valid local PATs cannot manage tokens or roles (`403 KB_AUTH_FORBIDDEN`), cannot invoke generic `/platform/v1/*` adapter dispatch (`403`), and are rejected (`401`) if presented to a `secured` Gateway. |

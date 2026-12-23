---
id: S-401
title: Authorization — enforce custom roles, explicit project exclusion overriding IdP sync, private projects, and scoped PAT caches
persona: team-admin
area: security
priority: P0
status: planned
release: false
modes: [secured]
surfaces: [studio, api, cli]
---

## Goal

Administrators manage custom roles and `ProjectMembershipPolicy` (`inherit` vs `explicit` empty exclusion overriding both organization defaults and IdP group synchronization vs additive role union) across organization and project scopes, enforcing private-project isolation, distinct enumeration/decision PAT cache keys, and explicit route-scope checks across Host, Workflow, State, Marketplace, and Registry.

## Prerequisites

- [ ] Secured platform with `Owner`, `dev-alice` (`org-member`), `contractor-bob` (`guest`), and three registered projects: `project-open-a` (`visibility: "organization"`), `project-open-b` (`visibility: "organization"`), and `project-secret` (`visibility: "private"`), each with a deployed test workflow `wf-smoke`.
- [ ] Organization `defaultProjectRole` set to `developer`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-401.1 | In Studio `/admin/roles` (`POST /auth/roles`), create custom project roles `qa-observer` (`projects:read`, `workflows:read`) and `release-duty` (`plugin:@kb-labs/release:access`, `workflows:write`) | HTTP 201 creates both roles and increments `policyRevision`; `/admin/roles` lists built-in and custom roles with their exact permissions. |
| S-401.2 | With default `mode: "inherit"`, query `GET /auth/permissions?projectId=project-open-a` and `GET /api/v1/projects` as `dev-alice` (`org-member`) and as `contractor-bob` (`guest`) | `dev-alice` lists `project-open-a` and `project-open-b` (inheriting `developer`) and omits `project-secret`. `contractor-bob` lists **zero** projects across `GET /api/v1/projects`, `kb project list --json`, and Studio project switcher. |
| S-401.3 | Set `dev-alice` to `mode: "explicit"` with additive manual roles `["developer", "release-duty"]` on `project-open-a`, and `mode: "explicit"` with narrowed manual role `["qa-observer"]` on `project-open-b` | On `project-open-a`, `dev-alice` receives the union of `developer` and `release-duty`. On `project-open-b`, `mode: "explicit"` overrides `defaultProjectRole` so `dev-alice` holds only `qa-observer` (`workflows:write` and `projects:write` absent). |
| S-401.4 | As `dev-alice`, send `POST /api/v1/projects/project-open-b/workflow/workflows/wf-smoke/runs` (where `Owner` succeeds with HTTP 200/201 as positive control), and send Host, REST, Workflow, and MCP requests against `project-secret` | Workflow trigger on `project-open-b` fails with HTTP 403 `KB_AUTH_FORBIDDEN` (`workflows:write`). All requests targeting `project-secret` fail closed (`403`/`404` without leaking private project metadata). |
| S-401.5 | Grant `contractor-bob` `mode: "explicit", roleIds: ["developer"]` on `project-secret` via Studio Project Access (`PUT /api/v1/projects/project-secret/access/members`), then immediately query `GET /api/v1/projects` and Studio as `contractor-bob` without re-login | `policyRevision` advances and `contractor-bob` immediately sees and operates `project-secret` while still seeing neither `project-open-a` nor `project-open-b`. |
| S-401.6 | As `Owner`, mint a project-constrained PAT `PAT_A` (`allowedProjectIds: ["project-open-a"]`, `allowedPermissions: ["workflows:read"]`), then test `GET` workflow runs on `project-open-a`, `POST /api/v1/projects/project-open-a/workflow/workflows/wf-smoke/runs`, `GET` on `project-open-b`, and org-admin `GET /auth/users` | `['workflows:read']` intersected with `Owner`'s `['*']` yields strictly `['workflows:read']`: only `GET` workflow runs on `project-open-a` returns HTTP 200, while `POST` run on `project-open-a`, `GET` on `project-open-b`, and org-level `/auth/users` all return HTTP 403 `KB_AUTH_FORBIDDEN`. |
| S-401.7 | Grant `dev-alice` an active IdP-synchronized `project-admin` mapping on organization-visible `project-open-a`, then as `Owner` explicitly **Exclude** `dev-alice` from `project-open-a` (`mode: "explicit"`, zero manual roles, `blockIdpSync: true`); have `dev-alice` re-authenticate via SSO repeatedly with the mapped IdP group still asserted, test browser, CLI, PAT, `GET /api/v1/projects`, Workflow, and MCP, and finally execute **Restore inheritance** (`mode: "inherit"`, `blockIdpSync: false`) | Explicit empty manual exclusion overrides **both** `defaultProjectRole` and active/re-synced IdP bindings: `project-open-a` disappears from `dev-alice`'s project list, IdP logins do not clear `mode: "explicit"` or `blockIdpSync`, and browser, CLI, PAT, Workflow, and MCP calls all return HTTP 403. Executing **Restore inheritance** immediately restores inherited `developer` unioned with eligible `idp-sync` `project-admin` permissions. |
| S-401.8 | Mint two disjoint PATs for the same user (`PAT_A` on `project-open-a` with `workflows:read` only, `PAT_B` on `project-open-b` with `projects:read` only) and rapidly alternate allowed and denied actions under the **same** token, user, project, and `policyRevision` as well as across `PAT_A` and `PAT_B` over `/auth/permissions`, `/api/v1/projects`, REST, MCP, and WebSocket with warm caches | Enumeration caches (keyed by credential + constraint fingerprint + `policyRevision`) and decision caches (additionally keyed by `action`, complete `resource`, `humanAssurance`, and `catalogRevision`) never cross-contaminate: allowed `workflows:read` on `PAT_A` never causes a subsequent `workflows:write` on `PAT_A` or any call on `PAT_B` to pass. |
| S-401.9 | As `dev-alice` (`qa-observer` lacking `plugins:write` on `project-open-b` and excluded from `project-secret`), call Host `/api/v1/plugins` (`GET`, `enable`, `disable`, `install`, `install-from-registry`, `uninstall`) targeting `project-open-b`, `project-secret`, and with missing `projectId` | Missing `projectId` fails closed (`400`/`403 KB_AUTH_PROJECT_SCOPE_REQUIRED`); `project-secret` denies `GET` and mutations; `project-open-b` denies all plugin mutations (`403 KB_AUTH_FORBIDDEN` requiring `plugins:write`). |
| S-401.10 | Attempt cross-project State Daemon operations (`/api/v1/state/*`), `/platform/v1/:adapter/:method` calls with mismatched or ungranted `projectId`, Marketplace Registry admin mutations without canonical registry admin permission, and execute the static route-scope check against an unclassified route fixture | Every cross-project or under-privileged State, platform-adapter, and Registry administrative call fails closed (`403 KB_AUTH_FORBIDDEN`), and the static `check-route-auth-scope` rail rejects any route missing an explicit `AuthorizationScope` (`INV-07`, `INV-12`). |

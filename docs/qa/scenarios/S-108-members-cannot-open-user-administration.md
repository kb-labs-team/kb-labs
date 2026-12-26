---
id: S-108
title: Studio — members cannot open user administration
persona: team-member
area: studio
priority: P1
status: active
release: false
modes: [secured]
surfaces: [studio]
---

## Goal

Members can use project, plugin, and workflow pages but do not see or open tenant user administration.

## Prerequisites

- [ ] Secured Studio and a signed-in tenant-member account.

## Steps

| # | Action | Expected |
|---|---|---|
| S-108.1 | Inspect the sidebar as a member and open Settings | Personal preferences open without platform permissions. Administration, Users and Invites are absent from navigation. Direct visits to /admin/platform/configuration and /admin/api-routes show 403 without loading platform configuration or the route catalog. The corresponding administration APIs deny the member access. |
| S-108.2 | Open `/admin/users` and `/admin/invites` directly | Each route displays `403 — Forbidden`, `You do not have permission to view this page.`, an accurate breadcrumb (never `Home`), and a `Back to home` action; neither route requests or renders tenant user or invite records. |
| S-108.3 | Open a project, plugin, or workflow page available to the member | The page remains available under the member's project-use permissions. |
| S-108.4 | Browse Settings and `/account/tokens` as a non-admin member while monitoring network requests and console errors | Studio emits zero background `403` SSE retries to `/rest/logs/stream`, and `/account/tokens` hides the `Manage roles` link when the member cannot manage roles. |

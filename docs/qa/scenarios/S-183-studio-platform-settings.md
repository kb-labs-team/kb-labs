---
id: S-183
title: Studio — change a supported platform setting
persona: team-admin
area: studio
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## Goal

An administrator edits supported platform adapter options in Studio, sees the
staged value persist across reload with a pending-restart indicator, receives a
field-level validation error without losing the last valid value, and keeps
low-level core platform sections read-only (ADR-0066).

## Prerequisites

- [ ] A writable installation with an administrator (`org-admin` or `system:owner` in `secured` mode) and a `developer`/`member` account without `platform-settings:write`.
- [ ] At least one bound adapter with declared scalar options in its `configSchema` (for example `llm` bound to `@kb-labs/adapters-openai` or `@kb-labs/adapters-vibeproxy`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-183.1 | Open Studio **Administration → Platform → Configuration** (`/admin/platform/configuration`) and **Adapters** (`/admin/platform/adapters`) as an administrator | `/admin/platform/configuration` remains safely read-only (`generated`, `execution`, `host`, and `core` are not editable here). On a writable installation, `/admin/platform/adapters` exposes editable bindings and declared scalar options for supported adapters. |
| S-183.2 | On `/admin/platform/adapters`, edit a supported scalar adapter option (for example `llm.temperature` or `llm.model`), save, and reload the page | Studio confirms the staged save, preserves the pending value after reload, and displays a **Pending restart** indicator without disrupting the running host. |
| S-183.3 | Edit a second supported scalar adapter option (for example `llm.maxTokens`), save, and reload `/admin/platform/adapters` | Both staged changes persist cleanly without losing the first change or mutating unrelated configuration sections. |
| S-183.4 | Submit an invalid value (such as an out-of-range number or wrong type) for a declared adapter option | The API returns `400 KB_CONFIG_INVALID` naming the offending field path, the form displays the field-level validation error, and the previously saved valid staged value remains intact after reload. |
| S-183.5 | Sign in as a `developer` or `member` without `platform-settings:write`, open personal Settings, then send a direct platform adapter mutation request | Personal Settings remain available independently with no platform write controls; `/admin/platform/adapters` is denied (`403 KB_AUTH_FORBIDDEN`), and the direct mutation request returns `403 KB_AUTH_FORBIDDEN` without modifying configuration. |
| S-183.6 | Inspect `/admin/platform/overview`, `/admin/platform/adapters`, `/admin/platform/nodes`, and `/admin/platform/apps` (secured mode) with configured projects and zero connected nodes | Overview reports honest health and links rows directly to Adapters (omitting `0 ms` latency for in-process checks); empty Adapters drawers link to Marketplace; Execution & Nodes shows at most one primary CTA when zero nodes exist; Platform apps and API tokens display human project names instead of raw `prj_*` or UUID strings. |
| S-183.7 | In secured mode, register a Platform app with 7 capabilities on /admin/platform/apps and mint a scoped API token on /account/tokens, inspect both lists at 1440×900, 834×1194, 520×900, and 390×844 (including modals), then revoke each credential | One-time credentials reveal once; list rows render clean 3-line typography without tag chip soup, showing +4 overflow with a UI-kit tooltip (no native title= attribute or help cursor) listing all capabilities; revoking updates status in place without reload; narrow 520×900 stacks UIPageHeader CTA below the heading and 390×844 pages/modals have zero horizontal overflow. |

## Pass criteria

Personal preferences remain available independently of platform permissions.
Low-level platform configuration stays read-only on `/admin/platform/configuration`,
while supported adapter edits follow the staged activation contract in ADR-0066
(`S-419`, `S-426`, `S-427`). S-362 covers navigation to existing administration
tools.

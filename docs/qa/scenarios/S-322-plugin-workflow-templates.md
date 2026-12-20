---
id: S-322
title: Workflow — discover installed plugin templates
persona: solo-developer
area: workflows
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [api]
---

## Goal

A project user can discover workflow templates contributed by an installed plugin and look one up by its plugin-qualified ID.

## Prerequisites

- [ ] A project is registered with the Workflow service running.
- [ ] `@kb-labs/release` is installed into the project through Marketplace.

## Steps

| # | Action | Expected |
|---|---|---|
| S-322.1 | Request `GET /api/v1/projects/<projectId>/workflow/workflows` from the registered project | The catalog includes `plugin:@kb-labs/release/full-release`, `plugin:@kb-labs/release/hotfix`, and `plugin:@kb-labs/release/dry-run`. The full-release entry has `source: plugin` and a non-empty description. |
| S-322.2 | Request `GET /api/v1/projects/<projectId>/workflow/workflows/plugin%3A%40kb-labs%2Frelease%2Fdry-run` | The service resolves and returns the workflow definition with ID `plugin:@kb-labs/release/dry-run`. |

## Release 1 scope

Part of Release 1 **WOW-5** and the **Foreign-Repo Smoke Gate** (see [stable-release-plan.md](../../product/stable-release-plan.md)): `@kb-labs/release` templates (`dry-run`, `hotfix`, `full-release`) are discoverable in `/p/release` and invoke `kb release ...` on a plain TS/JS package without `scope: platform`, `pnpm kb`, or `kb-devkit`. Remains `status: planned` until promoted after an installed journey PASS on macOS and Linux against the same candidate commit and sealed release index SHA-256.

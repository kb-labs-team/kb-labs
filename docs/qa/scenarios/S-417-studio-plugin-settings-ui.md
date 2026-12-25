---
id: S-417
title: Studio — configure project plugins via custom page reference or schema fallback
persona: project-admin
area: plugins
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## User value

As a project or platform administrator configuring plugins for a project in
Studio, I can open one consistent Settings entry point for every configurable
plugin — navigating to the plugin's own declared Studio page when it reserves
one or using an automatic schema-driven form otherwise — and have changes take
effect live on the warm project runtime without editing state files, restarting
the host, or exposing shared settings to regular project users.

## Prerequisites

- [ ] Two registered projects, Project A and Project B, with clean Git working trees and warm `kb-project-runtime` processes.
- [ ] Three plugins attached to Project A (and the schema-only plugin attached to Project B):
  1. A plugin reserving its own Settings page via `manifest.studio.settings: { pageId, query }` referencing a declared `StudioPageEntry` (for example `@kb-labs/agents` referencing `agent.overview` with `{ view: "settings" }`).
  2. A plugin without `manifest.studio.settings` that declares `manifest.settings` (`schema` and `defaults`, including primitives, a string array, and an array of objects, for example `@kb-labs/commit`).
  3. A plugin declaring neither `manifest.studio.settings` nor `manifest.settings`.
- [ ] A Zod-only schema plugin fixture to verify fallback JSON editing without running plugin code in the browser.
- [ ] In `secured` mode: `project-admin` on Project A (with no admin role on Project B), `developer` and `viewer` on Project A, a `project-admin` whose `plugin:@kb-labs/commit:access` is revoked, and a `kbl_pat_*` token scoped to Project A with `projects:read` and `plugins:read` (missing `plugins:write`).

## Steps

| # | Action | Expected |
|---|---|---|
| S-417.1 | As `project-admin` (or in `local` mode), select Project A in Studio and open **Plugins** (`ProjectPluginsPage`). Inspect Settings actions for all three attached plugins, then open Settings for the custom-UI plugin (`@kb-labs/agents`). | Only the custom-UI plugin and the schema-only plugin show a **Settings** action; the plugin declaring neither shows no Settings action. Opening Settings for `@kb-labs/agents` navigates to its declared `studio.settings.pageId` with `query` (preserving existing chat/draft state per `S-374.1`), with no competing generic form injected by Studio. |
| S-417.2 | Open **Settings** for the schema-only plugin (`@kb-labs/commit`) and separately for the Zod-only plugin fixture on Project A. Inspect controls, defaults, and provenance labels. | Studio fetches `GET /api/v1/plugins/settings?projectId=<id>&pluginId=<pkg>&scope=project` returning schema projection, defaults, effective values, `ownLayer`, `expectedRevision`, and canonical provenance (`manifest`, `generated`, `platform`, `local`, `container`, `project`, or `overlay`). Native controls render for primitives, a tag editor renders for `string[]` (`git.protectedBranches`), and a JSON editor renders for complex fragments (`scope.scopes`) and Zod-only schemas without executing plugin code in the browser. |
| S-417.3 | Change `llm.temperature` and add a branch to `git.protectedBranches`, save, reload, inspect `$KB_HOME/state/<projectA-id>/config.jsonc` and Project A's `git status`, then click **Reset to inherited** on `llm.temperature`. | Save sends one atomic batch `PATCH /api/v1/plugins/settings` (`{ projectId, pluginId, scope: "project", expectedRevision, set, unset }`). A single lock, revision check, and full-object schema validation run before atomic write. Only edited keys are stored (untouched defaults are not materialized), provenance updates to `project`, Git stays clean, and reset (`unset`) removes the override so the field reverts to `platform`/`manifest`. |
| S-417.4 | On a warm `kb-project-runtime` serving an in-flight plugin request, save a change to `@kb-labs/commit` settings via Studio `PATCH`, then invoke the next request (REST handler, CLI, or workflow step) that reads settings via `await useConfig()`. Inspect `kb-host` and `kb-project-runtime` process identity/`bootId`. | The in-flight execution finishes with its initial immutable snapshot. The next execution on the already-warm runtime immediately receives the updated value from canonical `plugins.<configSection>` via `await useConfig()`. Neither `kb-host` nor `kb-project-runtime` restarts. |
| S-417.5 | Submit malformed JSON in `scope.scopes`, an out-of-range value (`llm.temperature = 5`), a stale `expectedRevision` after concurrent `kb config set`, and a save from a form opened before Project A was removed and re-registered; then switch to Project B as an authorized admin of Project B. | Malformed JSON is caught cleanly before validation; schema violations return `400 KB_PLUGIN_SETTINGS_INVALID` naming the offending path while preserving the prior value. Stale `expectedRevision` returns `409 KB_CONFIG_CONFLICT` without overwriting the CLI change. A stale project registration is rejected (`withActiveRegistration`). Project B displays its own independent settings. |
| S-417.6 | In `secured` mode, test shared project plugin settings across: (a) `developer` and `viewer` on Project A (UI, `GET`/`PATCH /api/v1/plugins/settings`, and custom `@kb-labs/agents` project-settings mutation routes), (b) `project-admin` missing `plugin:@kb-labs/commit:access`, (c) Project A's `project-admin` targeting Project B, (d) the `kbl_pat_*` token with `projects:read` + `plugins:read` only, (e) revoking `plugins:write` mid-session, and (f) requests targeting another plugin's `configSection`, a platform key, or a colliding `configSection`. | `developer` and `viewer` see no Settings action and receive `403 KB_AUTH_FORBIDDEN` (`plugins:write`) on generic and custom settings routes alike. Missing `plugin:<id>:access`, wrong project scope, missing `plugins:write` on PAT, and revoked permissions all return `403 KB_AUTH_FORBIDDEN`. Cross-section/platform paths and colliding `configSection` declarations are rejected with typed errors. |

## Dependencies

- [ADR-0064](../../adr/0064-execution-scoped-plugin-settings-and-user-preferences.md) defines the settings contract, ALS runtime snapshot, and RBAC rules.
- [S-204](S-204-project-plugin-settings.md) defines platform-owned per-project storage and CLI parity (ADR-0052).
- [S-374](S-374-agent-project-settings.md) covers `@kb-labs/agents`'s custom settings experience.
- [S-402](S-402-platform-enforced-plugin-visibility-and-perimeter-rbac.md) covers Tier-1 plugin perimeter RBAC (ADR-0063).

---
id: S-418
title: Plugins — isolate user-scoped personal preferences and enforce policy guardrails
persona: solo-developer
area: plugins
priority: P1
status: planned
release: false
modes: [local, secured]
surfaces: [studio, api, cli]
---

## User value

As a developer using a plugin inside a project, I can personalize explicitly
allowed preferences without affecting other project members or weakening
project/platform security policies, while the plugin itself remains unaware of
tenant, project, or user scope.

## Prerequisites

- [ ] Two registered projects (Project A and Project B) with a plugin declaring `settings.userOverridable: ["llm.temperature"]` (for example `@kb-labs/commit`) and a second plugin with its own `configSection`.
- [ ] In `secured` mode: two `developer` accounts (`alice` and `bob`) on Project A (`alice` also has access to Project B), plus a `project-admin` on Project A.
- [ ] Cron/webhook automation execution capability on Project A.

## Steps

| # | Action | Expected |
|---|---|---|
| S-418.1 | As `alice` (`developer`, lacking `plugins:write`), call `GET` and `PATCH /api/v1/plugins/settings` with `scope: "user"` for `llm.temperature` on Project A; then attempt to override a non-allowlisted key (`llm.maxTokens`) and a policy key (`git.protectedBranches`) at `scope: "user"`. | Setting `llm.temperature` succeeds and persists strictly in the user layer for `(tenantId, projectId, pluginId, alice)`. Overriding any key outside `settings.userOverridable` or replacing a parent object fails with `403 KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN` (or `400 KB_PLUGIN_SETTINGS_INVALID`) leaving stored settings unchanged. |
| S-418.2 | Set `alice`'s personal `llm.temperature` to `0.2` and `bob`'s to `0.8` on Project A (leaving `alice` with no override on Project B). Resolve settings via plugin execution on Project A for `alice`, for `bob`, on Project B for `alice`, and inside a cron/webhook automation run on Project A. | Project A resolves `0.2` for `alice` and `0.8` for `bob`. Project B resolves the inherited project/platform/manifest value for `alice` (no cross-project leak). The automation run resolves the project configuration without inheriting `alice`'s or `bob`'s personal preferences. |
| S-418.3 | Inside one warm `kb-project-runtime` process, invoke the same plugin concurrently as `alice` and `bob`, and concurrently invoke two different plugins calling `await useConfig()`. Also attempt `useConfig("platform")` or a foreign `configSection` inside a plugin handler. | Each execution reads its own immutable snapshot from the execution-scoped `platformContext` ALS `platform.config` adapter with zero cross-user or cross-plugin leakage (`globalThis.__KB_CONFIG_SECTION__` race eliminated). Attempts to read `platform` or another plugin's `configSection` are denied/undefined under governed `platform.config`. |
| S-418.4 | On Project A, set `plugins.commit.git.protectedBranches` to include `"custom-protected"` at project scope, verify `pushCommits` blocks force/protected pushes to `"custom-protected"` (alongside mandatory platform branches), and confirm a `developer` cannot remove `"custom-protected"` at `scope: "user"`. | `@kb-labs/commit` enforces `mandatoryPlatformBranches ∪ projectProtectedBranches` from configuration instead of a hardcoded list only, and user preferences cannot weaken branch protection. |
| S-418.5 | Reset `alice`'s personal `llm.temperature` via `PATCH` (`unset: ["llm.temperature"]`), then revoke `alice`'s `plugin:@kb-labs/commit:access` capability and re-request `GET /api/v1/plugins/settings` (`scope: "user"`). | After reset, `alice` receives the inherited project/platform/manifest value with matching provenance. After capability revocation, `GET` and `PATCH` return `403 KB_AUTH_FORBIDDEN` immediately. |

## Dependencies

- [ADR-0064](../../adr/0064-execution-scoped-plugin-settings-and-user-preferences.md) defines the 4-level precedence, `userOverridable` opt-in, ALS snapshot, and separation of config, policy, and entities.
- [S-204](S-204-project-plugin-settings.md) and [S-417](S-417-studio-plugin-settings-ui.md) cover project-scoped plugin settings and Studio UI.

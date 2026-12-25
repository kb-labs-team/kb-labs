# ADR-0065: Execution-Scoped Plugin Settings and Personal Preferences

**Date:** 2026-12-25  
**Status:** Accepted  
**Deciders:** KB Labs Team  
**Tags:** plugins, configuration, studio, rbac, security, runtime

## Context

[ADR-0052](./0052-platform-owned-project-plugin-settings.md) moved project
plugin settings out of consumer repositories into
`$KB_HOME/state/<projectId>/config.jsonc`, and `S-404` on `master` added the
`.kb/kb.config.local.jsonc` (`local`) layer with full provenance tracing.
However, an architectural review revealed several critical gaps before
exposing plugin settings editing in Studio:

1. `loadPlatformConfig()` stores plugin defaults under
   `plugins.<configSection>`, while `useConfig()` (`shared/command-kit`) and
   `ConfigAdapter.getConfig()` (`core/runtime`) still only inspect
   `profiles[].products[id]` and legacy top-level keys.
2. `runInProcess()` mutates `globalThis.__KB_CONFIG_SECTION__` and
   `useConfig()` reads `globalThis.__KB_EFFECTIVE_CONFIG__` directly, creating
   a cross-plugin race under concurrency and bypassing governed `platform.config`
   isolation.
3. A single `kb-project-runtime` process serves multiple concurrent users in
   `secured` mode, so process globals cannot represent user-scoped preferences.
4. `ManifestV3.settings` has no explicit contract separating safe personal
   preferences from project/platform policy or entity collections (such as MCP
   servers and skills).
5. `StudioConfig` lacks a declarative way for a plugin to reserve its own
   existing Studio page as its Settings surface without introducing a parallel
   Module Federation loader.

## Decision

1. **Four-level precedence within project context.** Plugin settings resolve in
   order: `manifest` -> `generated` -> `platform` -> `local` -> `container` ->
   `project` -> `overlay` -> `user` (extending ADR-0052 and `S-404`). The
   `user` layer is scoped strictly to `(tenantId, projectId, pluginId, userId)`
   and never leaks across projects. Global Studio UI preferences (theme,
   locale, navigation) remain in `UserSettings`.

2. **Scope-agnostic plugin contract.** Plugins declare supported settings in
   `manifest.settings` and read them via `await useConfig<T>()` without knowing
   `tenantId`, `projectId`, `userId`, storage paths, or layer provenance. The
   platform owns scope resolution, validation, authorization, provenance, and
   persistence.

3. **Deny-by-default personal preferences (`userOverridable`).**
   `ManifestV3.settings` adds an optional `userOverridable?: readonly string[]`
   listing concrete scalar dotted paths (no wildcards and no parent-object
   replacement). Any path not listed cannot be overridden at `user` scope.
   Platform and project policy may further restrict allowed personal overrides.

4. **Three-way separation: Configuration vs. Policy vs. Entities.**
   - **Configuration (`manifest.settings`):** scalar and simple structured
     settings using ADR-0052 merge rules (objects deep-merge; scalars and arrays
     replace; `unset` restores inheritance).
   - **Policy:** security guardrails (such as `commit.git.protectedBranches`,
     command approvals, and allowed tools) are enforced at operation boundaries
     (`union` for restrictions, `intersection` for grants) and can never be
     weakened at `user` scope.
   - **Entities:** records with independent identity, lifecycle, credentials, or
     approvals (MCP servers, skills, proposals, personal instructions) belong in
     durable entity storage with additive resolution (`project ∪ personal`,
     where personal IDs cannot shadow project IDs and personal credentials never
     read arbitrary host `process.env`). Entities are tracked separately from
     `manifest.settings` JSONC.

5. **Execution-scoped runtime snapshot via existing `platformContext` ALS.**
   Remove plugin-facing dependence on `globalThis.__KB_CONFIG_SECTION__` and
   direct `globalThis.__KB_EFFECTIVE_CONFIG__` reads in `useConfig()`. Each
   execution resolves an immutable `ResolvedPluginSettings` snapshot once at
   execution entry and attaches a governed, execution-bound `platform.config`
   adapter inside the existing `platformContext`
   (`AsyncLocalStorage<PluginServices>`) and mirrors the snapshot on
   `ctx.config`. Canonical resolution reads `plugins.<configSection>` (with
   legacy fallback only for non-plugin sections). In-flight executions retain
   their initial immutable snapshot; subsequent executions on a warm
   `kb-project-runtime` observe updated revisions immediately without restarting
   the host or runtime.

6. **Service and automation principals.** Cron, webhook, and non-user service
   executions resolve project configuration without inheriting any user's
   personal preferences.

7. **Transactional batch settings API.** The host exposes:
   - `GET /api/v1/plugins/settings?projectId=...&pluginId=...&scope=project|user`
   - `PATCH /api/v1/plugins/settings` with body
     `{ projectId, pluginId, scope, expectedRevision, set, unset }`

   Each `PATCH` runs under a single file lock, verifies `expectedRevision`
   (including inherited layer and schema revisions, returning
   `409 KB_CONFIG_CONFLICT` on mismatch), validates the merged plugin settings
   object once (`400 KB_PLUGIN_SETTINGS_INVALID`), writes atomically without
   materializing untouched defaults, and guards project lifecycle via
   `withActiveRegistration`. Colliding `configSection` declarations across
   installed plugins are rejected.

8. **Studio custom page reference vs. schema fallback.** `StudioConfig` adds
   optional `settings?: { pageId: string; query?: Record<string, string> }`
   referencing an already-declared `StudioPageEntry`. When present, Studio
   navigates to that page directly (preserving existing state such as active
   chat drafts per `S-374.1`) without injecting a competing generic form or new
   frontend config hooks. Otherwise, if `manifest.settings` is declared, Studio
   renders a schema-driven form for supported JSON Schema fields (native
   controls for primitives, tag editor for `string[]`, JSON editor fallback for
   complex fragments or Zod-only validators without executing plugin code in the
   browser). Plugins declaring neither expose no Settings action.

9. **Strict RBAC boundaries.**
   - Shared project configuration (`scope: "project"`, Settings action
     visibility, `GET`, and `PATCH`) requires
     `projects:read ∧ plugins:write ∧ plugin:<id>:access` on the authoritative
     `projectId` (`project-admin`, `org-admin`, `system:owner`). `developer` and
     `viewer` cannot view or mutate shared project configuration — enforced on
     both the generic `/api/v1/plugins/settings` API and custom plugin settings
     backends (such as `@kb-labs/agents`).
   - Personal preferences (`scope: "user"`) require
     `projects:read ∧ plugin:<id>:access` and restrict reads/writes strictly to
     `userOverridable` paths for the caller's own `userId`.

10. **Storage parity and lifecycle.** Local installations store project
    settings at `$KB_HOME/state/<projectId>/config.jsonc` and durable user
    preferences at `$KB_HOME/state/<projectId>/users/<userId>/config.jsonc`,
    abstracted behind `PluginSettingsStore` so Cloud/K8s maps cleanly onto a
    tenant/project/plugin/user durable database. Project removal archives both
    layers with deterministic restoration on re-registration, and user deletion
    removes user-scoped preference records cleanly.

## Consequences

### Positive

- Plugins keep the simple `await useConfig<T>()` API with zero scope awareness.
- Concurrent multi-user and multi-plugin executions inside one
  `kb-project-runtime` process are isolated from cross-request leakage.
- Shared project configuration and security policies cannot be viewed or
  weakened by regular users.
- Existing custom settings pages (such as `@kb-labs/agents`) integrate cleanly
  through `StudioConfig.settings` without duplicating Module Federation loaders.

### Negative

- `useConfig()`, `ConfigAdapter`, `runInProcess()`, and plugin governance
  require coordinated updates before Studio UI can be trusted.
- Custom plugin settings backends must align with `plugins:write` instead of
  weaker `assertHumanOperator()` checks.

## References

- [ADR-0043](./0043-host-and-project-runtime-topology.md)
- [ADR-0049](./0049-unified-error-envelope-and-catalog.md)
- [ADR-0052](./0052-platform-owned-project-plugin-settings.md)
- [ADR-0061](./0061-platform-trust-boundaries-and-capability-scoping.md)
- [ADR-0063](./0063-pluggable-auth-adapters-and-project-rbac.md)
- [S-204](../qa/scenarios/S-204-project-plugin-settings.md), [S-374](../qa/scenarios/S-374-agent-project-settings.md), [S-404](../qa/scenarios/S-404-local-config-layer-and-provenance-tracing.md), [S-417](../qa/scenarios/S-417-studio-plugin-settings-ui.md), [S-418](../qa/scenarios/S-418-user-scoped-plugin-preferences.md)

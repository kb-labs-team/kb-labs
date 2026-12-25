---
id: S-420
title: Execution plane workspace contract, fail-closed mount containment, and remote session scoping
persona: platform-engineer
area: runtime
priority: P0
status: active
release: false
modes: [local, secured]
surfaces: [api, cli]
---

## User value

As a platform engineer preparing KB Labs for distributed execution nodes, I want handlers to declare whether they access project files, container mounts to fail closed on unrepresentable wildcard grants while protecting Git/KB metadata, remote agent streaming scopes to isolate projects sharing `/workspace`, and workspace materialization to opt out of automatic `pnpm install`, so remote nodes wake only when needed and run safely without stack-guessing.

## Prerequisites

- [ ] A clean checkout with `@kb-labs/plugin-contracts`, `@kb-labs/plugin-execution-factory`, `@kb-labs/environment-docker`, `@kb-labs/workspace-worktree`, and `@kb-labs/agents` test suites available.

## Steps

| # | Action | Expected |
|---|---|---|
| S-420.1 | Declare `workspace: 'none' \| 'read' \| 'write'` on plugin manifest handlers (even when plugin-wide `permissions.fs` is set) and call `getHandlerWorkspaceMode(manifest, host, id)` and `validateManifest` / `CliCommandDeclSchema.safeParse` | Explicit `workspace` wins over inherited plugin `permissions.fs`; omitted `workspace` derives `'write'` for `fs.write` or non-empty `shell.allow`, `'read'` for `fs.read`, and `'none'` otherwise; invalid values such as `'cloud'` are rejected. |
| S-420.2 | Compile container execution specs with `createContainerExecutionSpec` for leading-wildcard globs (`**/*.php`, `**/.git/**`, `*.json`, `/workspace/*.php`), traversal globs (`src/../**/*.php`), and explicit root grants (`.`, `**/*`, `/workspace`, `/workspace/**`), then start a container with `DockerEnvironmentAdapter.start()` | Leading wildcards throw `Disallowed unrepresentable root wildcard container mount`, traversal throws `Disallowed container mount traversal`, explicit root grants emit `protectedPaths` (`.git`, `.git/config`, `.git/hooks`, `.kb`, narrowed only when explicitly writable), and `DockerEnvironmentAdapter.start()` mounts existing protected subpaths `readonly` after `/workspace` while rejecting symlink escapes. |
| S-420.3 | Compute `sessionScope(ctx)` in `@kb-labs/agents` for two projects sharing `cwd: '/workspace'` under the same `tenantId`, for the same `projectId` across different `cwd` values, and for contexts without a project ID (or `_platform`) | Distinct `projectId` values sharing `/workspace` produce distinct EventBus scopes with zero cross-delivery; identical `(tenantId, projectId)` pairs produce identical scopes regardless of `cwd`; missing or `_platform` project IDs fall back to `resolve(ctx.cwd)`. |
| S-420.4 | Call `WorktreeWorkspaceAdapter.materialize({ ..., installDeps: false })` on an adapter constructed with default `installDeps: true`, and repeat without `request.installDeps` | Passing `request.installDeps: false` skips `pnpm install --frozen-lockfile --ignore-scripts`; omitting `request.installDeps` preserves the adapter default (`pnpm install` runs). |

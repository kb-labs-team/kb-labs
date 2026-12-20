---
id: S-350
title: Commit plugin — install, preview a commit, and remove it locally
persona: solo-developer
area: plugins
priority: P0
status: planned
release: true
modes: [local]
surfaces: [cli]
---

## Goal

A local developer installs the ready-made Commit plugin into a project,
discovers and runs its command to preview useful work, then removes the plugin.

## Prerequisites

- [ ] A running local platform, a registered project with a Git repository, and an isolated KB Labs Marketplace Registry source (or explicit test Marketplace override) that provides `@kb-labs/commit`.
- [ ] The project has a harmless staged fixture change and the deterministic journey LLM fixture adapter is installed and bound through platform configuration. This fixture makes the preview reproducible and is not an OpenAI credential; this case does not claim that a real OpenAI request works without `OPENAI_API_KEY`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-350.1 | From the project root, run `kb marketplace install @kb-labs/commit --scope project --json` | The command exits 0 and its JSON result lists `@kb-labs/commit` as installed in project scope. The project's Marketplace lock records the canonical plugin identity and exact resolved package version. |
| S-350.2 | Run `kb marketplace plugins list --scope project --json` | The project plugin list contains `@kb-labs/commit` with its installed version and enabled state. |
| S-350.3 | Run `kb commit plan show`, then run `kb commit plan show --json` | The human-readable command reports that no plan exists and names the published command `kb commit plan create` as the next action. The JSON command is discovered, exits 0, and returns its documented empty-plan result. Loading the installed handler succeeds. |
| S-350.4 | Run `kb commit commit --dry-run --json` | Stdout contains one JSON result with a generated plan whose `plan.metadata.llmUsed` is `true` and `applied` is `false`. The plan contains the deterministic fixture's commit with type `chore`, scope `e2e`, and message `use deterministic journey plan`. No commit is created, and the index and working tree remain unchanged. |
| S-350.5 | From the project root, run `kb marketplace uninstall @kb-labs/commit`, then run `kb marketplace plugins list --scope project --json` and `kb commit plan show --json` | The project list no longer contains Commit, and the Commit command exits 2 with one ADR-0049 error envelope using `KB_RUNTIME_UNKNOWN_COMMAND`. The project's source files remain unchanged. |
| S-350.6 | After S-350.5, install `@kb-labs/commit@<version from the candidate package tarball>` with `--scope project --json`, then run `kb commit commit --dry-run --json` | The installed result and project lock identify the candidate's exact package and version; the lock integrity matches the candidate tarball's integrity. The installed candidate handler returns the deterministic preview plan with `applied: false`, and project files remain unchanged. |

## Dependencies

- [S-010](S-010-marketplace-install-plugin.md) covers Marketplace installation and plugin discovery details.
- [S-047](S-047-marketplace-install-pin-uninstall.md) covers safe plugin removal while preserving unrelated plugins.
- [S-160](S-160-commit-plugin-deterministic-llm.md) covers the deterministic Commit result and preview-only behavior.
- [S-043](S-043-project-registry-and-isolation.md) covers project-scoped plugin isolation.

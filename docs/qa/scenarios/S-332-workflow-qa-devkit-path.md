---
id: S-332
title: QA — resolve DevKit from the owning project in workflow worktrees
persona: developer
area: quality
priority: P1
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## User value

A developer running QA inside an isolated workflow worktree can use the DevKit
binary and relative configuration belonging to the owning project, even when
ignored local build outputs are absent from the worktree.

## Preconditions

- [ ] A registered project has the QA and workflow plugins and provisions isolated task worktrees.
- [ ] The project has a relative QA `devkitPath` to a built DevKit binary in the owning project, while that ignored binary is absent from the task worktree.
- [ ] The project has a configured `test` task.

## Steps

| # | Action | Expected |
|---|---|---|
| S-332.1 | Run `kb qa run --tasks test --json` from a workflow task worktree without the local binary | QA resolves the relative `devkitPath` against the owning project root and executes the configured DevKit binary. |
| S-332.2 | Configure an absolute `devkitPath` that does not exist and run `kb qa run --tasks test --json` | QA fails with an error naming the configured path; it does not fall back to another binary. |

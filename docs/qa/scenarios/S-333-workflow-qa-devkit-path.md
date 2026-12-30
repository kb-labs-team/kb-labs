---
id: S-333
title: QA — resolve DevKit from the owning project in workflow worktrees
persona: developer
area: quality
priority: P1
status: historical
superseded_by: S-477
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
| S-333.1 | Run `kb qa run --tasks test --json` from a workflow task worktree without the local binary | QA resolves the relative `devkitPath` against the owning project root and executes the configured DevKit binary. |
| S-333.2 | Configure an absolute `devkitPath` that does not exist and run `kb qa run --tasks test --json` | QA fails with an error naming the configured path; it does not fall back to another binary. |
| S-333.3 | Add a second Markdown case file using an ID already present in the QA case catalog, then run `kb qa cases validate --json` | Validation fails with a `duplicate case id` diagnostic that identifies the colliding file and line; catalog output contains the case ID only once. |

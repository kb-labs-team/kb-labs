---
id: S-331
title: QA — exclude isolated worktrees from source claim scans
persona: platform-team
area: quality
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli]
---

## User value

QA claim inventory reports source files from the current project without
mistaking files in isolated Git worktrees for additional project sources.

## Preconditions

- [ ] A project has QA case claim scanning enabled.
- [ ] The project has an isolated worktree under `.worktrees/` containing source files with case claims.

## Steps

| # | Action | Expected |
|---|---|---|
| S-331.1 | Run `kb qa cases inventory show --json` from the project root when an isolated worktree contains an unknown case claim | The scan does not report the isolated worktree's claim or diagnose its unknown case. |

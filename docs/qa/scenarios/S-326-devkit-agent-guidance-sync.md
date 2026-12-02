---
id: S-326
title: DevKit synchronizes workspace agent guidance
persona: developer
area: devkit
priority: P2
status: active
release: false
modes: [local]
surfaces: [cli]
---

## Goal

As a workspace contributor, I can edit the shared agent guidance once and use
DevKit to keep Claude Code's entry points in sync.

## Steps

| # | Action | Expected |
|---|---|---|
| S-326.1 | Run `kb-devkit sync --source agent-guidance` in the workspace. | DevKit derives Claude entry points from local `AGENTS.md` files and the selected canonical `.agents/skills/` entries. Repeating the command leaves current files untouched. |
| S-326.2 | Change a selected skill description or remove a generated entry point, then run `kb-devkit sync --source agent-guidance --check --verbose`. | DevKit lists the stale or missing output and exits with a nonzero status without writing. After synchronization the check exits successfully. |
| S-326.3 | Remove a skill from the Claude selection and preview with `kb-devkit sync --source agent-guidance --dry-run --verbose`, then synchronize. | DevKit previews and removes the retired generated skill wrapper. It leaves manually maintained files untouched and rejects an unowned destination before applying changes. |

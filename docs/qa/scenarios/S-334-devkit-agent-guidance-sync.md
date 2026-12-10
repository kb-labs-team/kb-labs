---
id: S-334
title: DevKit synchronizes workspace agent guidance
persona: developer
area: devkit
priority: P2
status: planned
release: false
modes: [local]
surfaces: [cli]
---

## User value

As a workspace contributor, I can edit shared agent guidance once and use
DevKit to keep Claude Code's entry points in sync.

## Steps

| # | Action | Expected |
|---|---|---|
| S-334.1 | Run `kb-devkit sync --source agent-guidance --dry-run --verbose`, then run `kb-devkit sync --source agent-guidance` in the workspace. Repeat the synchronization. | The preview lists the generated root and scoped `CLAUDE.md` imports and selected skill wrappers without writing. Synchronization creates those entry points from `AGENTS.md`, scoped `AGENTS.md` files, and selected canonical `.agents/skills/<name>/SKILL.md` files. Repeating it leaves current files untouched. |
| S-334.2 | Change a selected skill description or remove a generated entry point, then run `kb-devkit sync --source agent-guidance --check --verbose`. Inspect the PR workspace check after the change. | DevKit lists the stale or missing output and exits nonzero without writing. The `Quality / Shared agent guidance` PR check runs the same drift check and fails with the output paths. Full CI and Nightly workspace checks enforce the same check. After synchronization, the check exits successfully. |
| S-334.3 | Remove a skill from the Claude selection and preview with `kb-devkit sync --source agent-guidance --dry-run --verbose`, then synchronize. | The preview identifies the retired generated wrapper and synchronization removes it. Handwritten files remain untouched, and an unowned destination is rejected before any output is written. |
| S-334.4 | Select a canonical skill for DevKit distribution and synchronize. Change its source and run the check. | The distributable Claude skill contains the canonical instructions and metadata; the check reports drift until it is regenerated. An unowned destination can be adopted only when its configured SHA-256 matches its current contents. |
| S-334.5 | Open the workspace with Codex or a Gemini CLI version supporting `.agents/skills/`, and inspect the project guidance. | Both clients discover the canonical skills directly; Gemini imports the applicable `AGENTS.md` through `GEMINI.md`. |

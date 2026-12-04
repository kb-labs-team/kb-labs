---
name: agent-guidance
description: Maintain shared repository instructions and skills. Use when editing AGENTS.md, creating or migrating a skill, configuring a vendor adapter, or fixing instruction drift.
---

# Maintain shared agent guidance

- Put repository-wide rules in [AGENTS.md](../../../AGENTS.md) and directory-specific rules in that directory's `AGENTS.md`. Keep task procedures in `.agents/skills/<name>/SKILL.md`.
- Give a new skill a matching folder and frontmatter `name`, plus a single-line `description` that explains when to use it. Keep detailed references, scripts, and assets beside the canonical skill and link to them from its entrypoint.
- Use [skill-sync.json](../../skill-sync.json) to select skills exposed in Claude Code and to set its optional `paths` filters. Codex loads the canonical skills directly. Claude wrappers point at the same instructions and assets under `.agents/skills/`. Use `claudeInstructionDirs` for directories with local `AGENTS.md` rules that Claude should load.
- Add or update vendor adapters only for client-specific discovery or activation. Keep personal settings and externally managed skills outside the synchronizer's scope. When migrating a legacy skill, carry over its useful guidance and update references before removing the old copy.

From the repository root, regenerate the adapters and verify the resulting diff:

```bash
kb-devkit sync --source agent-guidance
kb-devkit sync --source agent-guidance --check --verbose
git status --short
```

The check reports missing or changed adapters and stale skill wrappers without writing. When removing a directory from `claudeInstructionDirs`, remove its generated `CLAUDE.md` in the same change. If the synchronizer reports an unmanaged file in a destination, inspect it and migrate its content before explicitly replacing it. The workspace checks job runs the same command in PR CI.

# KB Labs workspace

## Non-negotiable rules

- Product cases in `docs/qa/scenarios/` are the product truth (ADR-0050). Work is case-first TDD: first write or edit the case (user expectation, exact steps, observable outcomes), then tests top-down (e2e claiming `S-###.n`, then integration, then unit), and only then code. Never change user-visible behavior without a case change; when code or docs disagree with a case, the case wins. Follow the `intent-flow` skill (`.agents/skills/intent-flow/SKILL.md`) and check `docs/product/decisions.md` for the product decisions that bound a change.
- Keep dependency direction: `core` → `sdk`/`shared`/`core/plugin-*` → `cli`/`adapters` → `plugins` → `studio`.
- Internal dependencies use `workspace:*` only; never use `link:` or pinned internal versions.
- Treat every directory in `plugins/` as a plugin. Plugin pages use only `@kb-labs/sdk` and contracts, not Studio internals.
- Use `ILogger`/`ICache` from `@kb-labs/core-platform`; use `platform.logger` for a no-op logger. Do not use `as any`, `@ts-ignore`, duplicate types, or stub files to hide a problem.
- Do not alter `devservices.yaml` port assignments, `devkit.yaml` categories/presets, or `pnpm-workspace.yaml` globs without a task-specific reason.
- Do not push or amend commits unless the user explicitly asks.

## Work safely

- Search before changing unfamiliar code. Prefer `rg`; use `pnpm kb mind ask --text "…" --agent` when semantic discovery is useful, but do not make it a mandatory gate for a small, well-scoped edit.
- When choosing, diagnosing, or changing GitHub CI checks, use [kb-labs-ci](.agents/skills/kb-labs-ci/SKILL.md). Use ordinary PR branches for routine work. A push under `verify/**` or `batch/**` starts hosted verification independently of PR CI.
- Use the workspace CLI with `pnpm -s kb <command>`. For JSON or pipelines, use `node ./cli/bin/dist/bin.js <command> --json` when built. The `kb` on PATH may target the installed platform. Keep workspace builds out of the installed CLI location.
- Build in dependency order: `kb-devkit run build` (or `pnpm build`). For incremental verification use `kb-devkit run build --affected`. Never use `pnpm -r run build`.
- Start local services through `kb-dev`; do not invoke service entry points with `node`. The repository hook requires `--config <path>` and `--net-offset <N>` for `start`, `restart`, and `ensure`. Runtime config under `.kb/` is machine-local and may be absent in a fresh checkout. Development configuration is in `.kb/kb.config.json`. Inspect the available config, keep the selected runtime mode unless the task calls for changing it, and use a network offset for port conflicts.
- A bug fix needs a focused regression test when a practical test boundary exists. Do not add a test merely to satisfy a rule when the change is configuration or documentation only.

## Release and logging

- Release, publication and tag operations require explicit authorization. Use the repository’s [release-prepare workflow](.kb/workflows/release-prepare.yml) with the requested flow. Use its review and approval gates for normal releases, including any tag or publish step. Emergency prepare fallbacks require explicit authorization.
- Platform processes use `IContextLogger` from `@kb-labs/core-platform`. Create root context in the launcher and derive component, operation and plugin scopes. Keep logs structured and secret-free. [Log context contract](docs/adr/0036-platform-log-context-contract.md)

## Useful locations

- Cross-cutting ADRs: `docs/adr/`; module ADRs: `<module>/docs/adr/`.
- Shared rules live in `AGENTS.md`. Shared skills live in `.agents/skills/`. Use [agent-guidance](.agents/skills/agent-guidance/SKILL.md) when editing instructions, migrating skills or regenerating vendor files.
- Claude Code reads the generated `CLAUDE.md` and skill wrappers. Legacy playbooks and DevKit-managed skills under `.claude/skills/` retain their existing maintenance paths until migrated.
- Documentation writing: follow `.agents/skills/docs-authoring/SKILL.md` for Markdown/MDX edits; use `.agents/skills/docs-source-sync/SKILL.md` for source maps and generated examples.

## Common commands

```bash
pnpm build
pnpm check
kb-devkit run build --affected
pnpm --filter <package> test
kb-dev status
```

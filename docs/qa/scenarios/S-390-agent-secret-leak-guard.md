---
id: S-390
title: Repository, commit plugin, and agent workflow guards block accidental secret publication
persona: platform-operator
area: security
priority: P0
status: active
release: false
modes: [local]
surfaces: [cli, agent]
---

## Goal

Prevent accidental publication of provider tokens, private keys, credentialed URLs, and forbidden runtime artifacts to the public repository through Git hooks, the `@kb-labs/commit` plugin, Claude Code tool hooks, autonomous workflow scripts, and pull-request CI scanning.

## Prerequisites

- [ ] A local Git checkout or linked worktree with Node.js 24 and repository hooks configured (`core.hooksPath=.githooks`).
- [ ] Optional `gitleaks` binary installed locally for defense-in-depth scanning alongside the built-in Node.js secret guard.

## Steps

| # | Action | Expected |
|---|---|---|
| S-390.1 | Run `node scripts/security/secret-guard.mjs --staged` or `node scripts/security/secret-guard.mjs --pre-push` against changes containing a forbidden path (`.env`, `.env.production`, private key file, `.kb/run-artifacts/**`, `.kb/ai-review/**`, `.kb/qa/snapshots/**`, `.kb/v2/secret-state.json`, `.claude/settings.local.json`, `PLAN.md`), a non-empty `env` value inside `.claude/settings.json`, or an added secret payload (GitHub token, OpenAI `sk-proj-*`, Anthropic `sk-ant-*`, AWS `AKIA*`, SOPS `AGE-SECRET-KEY-1*`, KB Labs `kb_app_*`, PEM private key, JWT, or credentialed database/broker URL) | The command exits non-zero, reports the offending rule and file/line using only `[REDACTED]` markers (never echoing the raw secret value), and allows benign fixtures, `.env.example`, and placeholder URLs. |
| S-390.2 | Run `node scripts/security/secret-guard.mjs --check-claude-hook` with a Claude Code `PreToolUse` JSON payload representing either a hook-bypass command (`git commit --no-verify`, `git commit -n`, `git merge -n`, `git am -n`, `git push --no-verify`, `-c core.hooksPath=...`, `KB_SKIP_SECRET_GUARD=1`) or a mutating `gh pr/issue/release/gist/api` command carrying an unredacted secret inline or in `--body-file` / `--notes-file` / `-f field=@path` | The hook prints a `permissionDecision: "deny"` JSON response with a redacted reason and exits 0. Benign commands such as `git log -n 5`, `git clean -n`, `git commit -m "clean"`, and clean `gh pr comment` calls produce no deny decision. |
| S-390.3 | Invoke `applyCommitPlan` from `@kb-labs/commit` with a plan containing a forbidden path, a non-empty `.claude/settings.json` `env` entry, or an added secret payload | `applyCommitPlan` returns `success: false` with a redacted error message, unstages the offending files, and creates no Git commit. Clean commits and `.env.example` succeed. |
| S-390.4 | Invoke autonomous workflow helpers (`.kb/workflows/scripts/lib/kb.mjs` `sanitizeSecrets`, `open-draft-pr.mjs`, `prepare-task.mjs`, `agent-plans.mjs`, `architect-review.mjs`, `architect-rerun.mjs`, `adversarial-qa.mjs`, `qa-rerun.mjs`, `ai-review.mjs`, `ai-review-rerun.mjs`, `functional-verification.mjs`, `review-doc-threads.mjs`, `commit-push.mjs`) | Provider and non-provider secrets are redacted before writing artifacts or calling `gh`, `open-draft-pr.mjs` never force-adds `PLAN.md` to Git, and `commit-push.mjs` unstages forbidden runtime artifact paths and runs `secret-guard.mjs --staged` before committing. |

## Dependencies

- [.gitleaks.toml](../../../.gitleaks.toml) defines repository-wide gitleaks rules and fixture allowlists.
- [.github/workflows/secret-scan-pr.yml](../../../.github/workflows/secret-scan-pr.yml) enforces range scanning on pull requests and merge groups.

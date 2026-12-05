---
id: S-325
title: Markdown plan draft PRs skip unrelated preparation
persona: maintainer
area: quality
priority: P2
status: planned
release: false
modes: [local, secured]
surfaces: [cli]
---

## User value

As a repository maintainer, I want edits to internal plan drafts to get a fast, trustworthy PR result without installing or building workspace packages that the change cannot affect.

## Steps

| # | Action | Expected |
|---|---|---|
| S-325.1 | Open an ordinary pull request that only adds, edits, renames, or deletes regular `.md` files directly inside `docs/plans/agents/`. Inspect its GitHub Actions checks. Repeat with a mixed source change, a rename across the directory boundary, `full-ci` or `candidate` labels, and a `master` merge-group run. | For the ordinary draft-only pull request, `Quality / Workspace dependencies` reports the docs-only route after its dependency-free router check; it skips pnpm setup, the root workspace installation and dependency lint, and the optional warm TypeScript build. Docs Bot still runs its separate documentation checks. `PR gate / Affected` still verifies the tested merge and base SHAs and reports the normal fast affected scope. `E2E / Test plan`, its PR comment, and `CI evidence` still run. A mixed diff, path or file-mode change outside regular direct-child Markdown, a rename out of the directory, unavailable or mismatched diff provenance, either verification label, and every merge-group run use the normal route. |

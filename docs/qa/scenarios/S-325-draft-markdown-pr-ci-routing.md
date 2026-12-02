---
id: S-325
title: Markdown draft PRs use lightweight CI
persona: developer
area: quality
priority: P2
status: active
release: false
modes: [local, secured]
surfaces: [cli]
---

## User value

A contributor editing internal plan drafts gets feedback from documentation checks without waiting for workspace builds that the change cannot affect.

## Steps

| # | Action | Expected |
|---|---|---|
| S-325.1 | Open an ordinary PR that only adds, edits, renames or deletes regular Markdown files directly in `docs/plans/agents/`. Repeat with a source change, a rename out of that directory, and with the `full-ci` or `candidate` label. | For the draft-only diff, PR CI publishes the test plan and identifies the lightweight route. Workspace dependency installation, release packaging, Go and TypeScript builds, unit tests and workspace checks are skipped. Documentation checks and the required Journey baseline check still run. Mixed diffs, renames across the boundary, requested verification labels and unverified diff provenance use the ordinary PR CI route. Explicit batch and manual workflows remain available for intentional runs. |

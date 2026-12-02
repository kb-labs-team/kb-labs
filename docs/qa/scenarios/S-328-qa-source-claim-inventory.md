---
id: S-328
title: QA — inventory source claims across supported test annotations
persona: platform-team
area: qa
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli]
---

## Goal

As a QA maintainer, I can inventory supported E2E and unit-test claim annotations, so source extension or a comma-separated list does not silently omit test ownership.

## Prerequisites

- [ ] The case catalog and source tree are available.
- [ ] The source tree contains test declarations using supported direct tags or `// case:` comments.

## Steps

| # | Action | Expected |
|---|---|---|
| S-328.1 | Run `kb qa cases inventory --json` with a tagged `*.spec.mjs` file under `e2e/` | The inventory contains the referenced step claim with kind `e2e`, its source file and line. A test title that mentions a step ID without the `@` tag does not create a claim. |
| S-328.2 | Run `kb qa cases inventory --json` when a tagged spec or `// case:` comment contains unknown or malformed case-step IDs | The command returns a validation diagnostic naming the source file and line; malformed comment lists fail as a whole and do not emit partial claims. |
| S-328.3 | Run `kb qa cases inventory --json` with one Go `// case:` comment containing multiple comma-separated valid IDs | Each ID appears as a separate `unit` claim for the test function and its source line. |
| S-328.4 | Run `kb qa cases inventory --json` with consecutive Go or TypeScript `// case:` comments directly above one test | Every adjacent annotation is retained as a separate `unit` claim for that test declaration. |

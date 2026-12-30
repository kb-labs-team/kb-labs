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
| S-328.1 | Run `kb qa cases inventory show --json` with a tagged `*.spec.mjs` file under `e2e/` | The inventory contains the referenced step claim with kind `e2e`, its source file and line. A test title that mentions a step ID without the `@` tag does not create a claim. |
| S-328.2 | Run `kb qa cases inventory show --json` with a tagged spec containing an unknown or malformed case-step tag, or a unit-test `// case:` list containing an invalid token | The command returns a diagnostic with the source file and line for each bad tag or reference; a malformed comment list fails as a whole and emits no partial claims. |
| S-328.3 | Run `kb qa cases inventory show --json` with one Go `// case:` comment containing multiple comma-separated valid IDs | Each ID appears as a separate `unit` claim for the test function and its source line. |
| S-328.4 | Run `kb qa cases inventory show --json` with consecutive Go or TypeScript `// case:` comments directly above one test | Every adjacent annotation is retained as a separate `unit` claim for that test declaration. |
| S-328.5 | Add a second Markdown case file using an ID already present in the QA case catalog, then run `kb qa cases validate --json` | Validation fails with a `duplicate case id` diagnostic that identifies the colliding file and line; catalog output contains the case ID only once. |

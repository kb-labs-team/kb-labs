---
name: intent-flow
description: Turn a product intent ("users should be able to…", a bug report, a feature idea) into a change through product cases first — case, then tests top-down, then code. Use at the start of any task that changes user-visible behavior of KB Labs.
---

# Intent flow: intent → case → tests → code

The case catalog in `docs/qa/scenarios/` is the product specification ([ADR-0050](../../../docs/adr/0050-product-cases-are-the-specification.md)). A task starts from an intent, not from a plan or from code. Follow these steps in order, and don't skip ahead.

## 1. Restate the intent as user value

Write one sentence: who the user is (persona), what they want to achieve, and why it matters. If the intent has no user-visible outcome (a pure refactor or build change), no case change is needed. Say so explicitly and go to step 4 with the existing claims as the safety net.

Check `docs/product/decisions.md` for decisions that bound the intent: release scope, supported OS, roles, adapter defaults, scheduling model. If the intent contradicts a recorded decision, stop and ask the owner. Don't silently override a decision.

## 2. Find or write the case

1. Search the catalog: `node ./cli/bin/dist/bin.js qa cases list --json` and `rg -l '<keyword>' docs/qa/scenarios`.
2. If a case covers the capability, edit it: change the step's Expected, add a step with the next free id, or split a case that has grown two goals. Never renumber existing step ids; claims reference them.
3. Otherwise, add a case using the next free `S-###` id and the frontmatter in `docs/qa/README.md`. Set `status: planned` until it is implemented, and set `release: true` when the case gates releases, in accordance with the product decisions and ADR-0050.
4. Every step is `Action → observable Expected`: a command, click or request, and what the user can see (output, exit code, page state, file, HTTP status, typed error `code` and hint). Verify each command, flag, route, field and UI selector against source.
5. Validate: `node ./cli/bin/dist/bin.js qa cases validate --json` must report no diagnostics.

Keep the case change identifiable as the first stage. Create commits only when authorized by the user or applicable repository instructions.

## 3. Write failing tests, top-down

| Level | Where | Claim syntax | Counts for release |
|---|---|---|---|
| Journey (declarative YAML spec) | `tools/kb-journey/suites/**/*.journey.yaml` | `cases: [S-###.n]` on the scenario/step | yes |
| Journey (binary-backed Go suite) | `tools/kb-journey/suites/**/*_test.go` | `suite.Flow(..., []string{"S-###.n"})` | yes |
| Journey (legacy Python) | `e2e/journey/` step modules | `cases=["S-###.n"]` on the step | yes |
| Studio e2e | `e2e/studio/` Playwright specs wired into the journey runner | `@S-###.n` in the test title | yes |
| Integration and unit | package `__tests__`, Go `_test.go` | `// case: S-###.n` above the test | no (fast feedback only) |

Start with the journey or Playwright step that proves the user outcome, then add the integration and unit tests that pin the mechanics. Run them and confirm they fail for the right reason. For `tools/kb-journey` specs and suites, follow [kb-labs-journey](../kb-labs-journey/SKILL.md) and run `kb-journey audit` (from `tools/kb-journey`: `kb-journey audit --spec ./suites --steps-dir ./steps --scenarios-dir ../../docs/qa/scenarios --fail-on-stale --fail-on-unused-steps --json`). Legacy Journey unit tests run with `python3 -m unittest discover -s e2e/journey -p 'test_*.py'`. The full legacy journey needs the local gate (`scripts/local-gate.sh batch`).

When a case needs live workspace services for E2E or manual verification, use the [local development stand](../kb-labs-dev-stand/SKILL.md). Its `scripts/dev-stand.sh` launcher uses `.kb/devservices.stand.yaml` and an explicit `--net-offset`; starting the stand is only needed for checks that require live services.

Keep the tests identifiable as the second stage.

## 4. Implement

Write the smallest change that turns the tests green. User-facing failures use the ADR-0049 error envelope (`code`, `message`, `hint`). Build in dependency order with `kb-devkit run build --affected` (or `pnpm build`), then run the relevant type-check and tests. Use the [local development stand](../kb-labs-dev-stand/SKILL.md) only when the verification needs live workspace services. No legacy aliases or compatibility readers: the product has one consumer, so breaks are clean.

When the case's steps pass, change `status: planned` to `active`. The implementation is the third stage.

## 5. Update derived artifacts

- **Docs:** update the user docs the change affects (follow `docs-authoring`). Docs describe what the cases promise, not more.
- **Decisions:** if you made a product call, add a dated entry to `docs/product/decisions.md` naming the cases it affects.
- **Coverage:** `node ./cli/bin/dist/bin.js qa coverage show --level release --json` shows PASS, FAIL, NOT RUN or NOT COVERED per step, and `kb-journey audit` checks bidirectional case ↔ YAML spec coverage. Validate Journey evidence strictly with `kb-journey validate --case-run <file.json> --json` (`kb.qa-case-run/v3`). A release case isn't done until its steps are PASS in a journey run.

## Report

Describe the stages in order (case → tests → code → docs), the steps each test claims, the verification output, what the full gate still has to confirm, and any product decision you made, with your recommendation for the owner. List commits if they were authorized and created.

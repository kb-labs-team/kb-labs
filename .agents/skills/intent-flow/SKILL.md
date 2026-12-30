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
3. Otherwise, add a case using the next free `S-###` id and the frontmatter in `docs/qa/README.md`. Set `status: planned` until it is implemented. **Every new `P0` user-facing scenario MUST set `release: true`** (enforced by `qa-release-truth` and the shrink-only `scripts/checks/qa-release-false-baseline.json` ratchet). Never default new customer-facing promises to `release: false` to evade `kb-journey audit`.
4. Every step is `Action → observable Expected`: a command, click or request, and what the user can see (output, exit code, page state, file, HTTP status, typed error `code` and hint). Verify each command, flag, route, field and UI selector against source.
5. Validate: `node ./cli/bin/dist/bin.js qa cases validate --json` must report no diagnostics.

Keep the case change identifiable as the first stage. Create commits only when authorized by the user or applicable repository instructions.

## 3. Write failing tests, top-down

Choose the test layer using this decision table:

| Layer | Where | What belongs here | What does NOT belong here |
|---|---|---|---|
| **Unit & In-Process Integration** | `<pkg>/__tests__`, Go `*_test.go`, `services/host/app/src/__tests__/secured-host-smoke.integration.test.ts` | Pure logic, parsers, schemas, security unit checks, single-service & in-process host perimeter smoke (<10s, runs on every PR). | Full browser UI flows, Docker compose stacks, `kb-create install` from tarball/registry. |
| **Domain E2E** | `e2e/<domain>/` (Playwright against pre-booted secured Docker platform) | Single-domain HTTP/WS/SSE/MCP/UI **contracts, edge cases, status codes (`400`/`401`/`403`/`404`/`409`/`429`), RBAC/permissions, multi-tenant isolation, CSRF/OAuth/cookies, Studio widget rendering**. | `kb-create` install/upgrade/rollback, fresh-machine bootstrap, cross-release compatibility. |
| **User Journeys (canonical)** | `tools/kb-journey/suites/**/*.journey.yaml` & Go suites | **End-to-end user lifecycle from a clean machine** (`S-###` release cases): `kb-create install` (local & secured), upgrade/rollback/doctor, `kb marketplace install/sync`, authoring/linking a local plugin, real CLI + Studio chains (`commit`, `workflow`, `mind`, `ops`) across Linux & macOS. | Exhaustive HTTP status-code matrices or low-level API edge cases (those live in Domain E2E or integration tests). |
| **Legacy Python Journey** | `e2e/journey/` | **FROZEN** — keep existing cases passing until Stage 3 Go `kb-journey` cutover deletes it. | **NO new tests, fixtures, or step modules ever.** |

Claim syntax and release counting:

| Level | Where | Claim syntax | Counts for release |
|---|---|---|---|
| Journey (declarative YAML spec) | `tools/kb-journey/suites/**/*.journey.yaml` | `cases: [S-###.n]` on the scenario/step | yes |
| Journey (binary-backed Go suite) | `tools/kb-journey/suites/**/*_test.go` | `suite.Flow(..., []string{"S-###.n"})` | yes |
| Journey (legacy Python, **FROZEN**) | `e2e/journey/` step modules | `cases=["S-###.n"]` on the step | yes (existing only — no new code) |
| Studio e2e | `e2e/studio/` Playwright specs wired into the journey runner | `@S-###.n` in the test title | yes |
| Integration and unit | package `__tests__`, Go `_test.go` | `// case: S-###.n` above the test | no (fast feedback only) |

Start with the journey or Playwright step that proves the user outcome, then add the integration and unit tests that pin the mechanics. **No Potemkin Journeys:** every Journey spec claiming product steps must verify real end-to-end user outcomes plus at least one failure or negative path on the real platform — never `--help`, `/health`, or empty `GET 200`-only smoke checks (enforced by `tools/kb-journey/internal/guard`). Follow [kb-labs-testing](../kb-labs-testing/SKILL.md) and [protective-testing-and-zero-mock-e2e.md](../../../docs/standards/protective-testing-and-zero-mock-e2e.md): **zero mocks in `e2e/**` and `tools/kb-journey/**`**, **zero UI-button `fetch()` bypasses**, **strict protocol doubles for external 3rd-party services**, **exact status/error-code assertions** (no `expect(true).toBe(true)` or `status() < 500`), and **sabotage-check** that breaking the target handler makes the test fail RED before implementing the fix. Run them and confirm they fail for the right reason. For `tools/kb-journey` specs and suites, follow [kb-labs-journey](../kb-labs-journey/SKILL.md) and run `kb-journey audit` (from `tools/kb-journey`: `kb-journey audit --spec ./suites --steps-dir ./steps --scenarios-dir ../../docs/qa/scenarios --fail-on-stale --fail-on-unused-steps --json`). Legacy Journey unit tests run with `python3 -m unittest discover -s e2e/journey -p 'test_*.py'`. The full legacy journey needs the local gate (`scripts/local-gate.sh batch`).

When a case needs live workspace services for E2E or manual verification, use the [local development stand](../kb-labs-dev-stand/SKILL.md). Its `scripts/dev-stand.sh` launcher uses `.kb/devservices.stand.yaml` and an explicit `--net-offset`; starting the stand is only needed for checks that require live services.

Keep the tests identifiable as the second stage.

## 4. Implement

Write the smallest change that turns the tests green. User-facing failures use the ADR-0049 error envelope (`code`, `message`, `hint`). Build in dependency order with `kb-devkit run build --affected` (or `pnpm build`), then run the relevant type-check and tests. Use the [local development stand](../kb-labs-dev-stand/SKILL.md) only when the verification needs live workspace services. No legacy aliases or compatibility readers: the product has one consumer, so breaks are clean.

When the case's steps pass, change `status: planned` to `active`. The implementation is the third stage.

## 5. Update derived artifacts

- **Docs:** update the user docs the change affects (follow `docs-authoring`). Docs describe what the cases promise, not more.
- **Decisions:** if you made a product call, add a dated entry to `docs/product/decisions.md` naming the cases it affects.
- **Coverage & Live Acceptance Gate:** `node ./cli/bin/dist/bin.js qa coverage show --level release --json` shows PASS, FAIL, NOT RUN or NOT COVERED per step, and `kb-journey audit` checks bidirectional case ↔ YAML spec coverage. Validate Journey evidence strictly with `kb-journey validate --case-run <file.json> --json` (`kb.qa-case-run/v3`). **No user-facing feature is accepted or mergeable based on unit or synthetic tests alone:** before marking done or merging, run it live against real services/binaries (plus `tools/kb-testservices` for external 3rd-party protocols such as `llm`, `github`, `s3`, `telegram`, `netproxy`, `releases`), add or update a real-data Journey verifying post-action liveness (not just `/health 200`), and record both in the PR's `## Live Verification & Real-Data Journey` section.

## Report

Describe the stages in order (case → tests → code → docs), the steps each test claims, the verification output, what the full gate still has to confirm, and any product decision you made, with your recommendation for the owner. List commits if they were authorized and created.

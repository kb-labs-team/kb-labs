---
name: intent-flow
description: Turn a product intent ("users should be able to…", a bug report, a feature idea) into a change product-first (JTBD, deployment modes, role model), then product cases with doc_targets, UI/UX design, architecture, zero-mock full-path TDD, Case-to-Doc projection, and 5-gate acceptance. Use at the start of any task that changes user-visible behavior of KB Labs.
---

# Intent flow: product/JTBD + roles → case (`doc_targets`) → UI/UX → architecture → tests → code & docs → 5-gate acceptance

The case catalog in `docs/qa/scenarios/` is the product specification ([ADR-0050](../../../docs/adr/0050-product-cases-are-the-specification.md)). Documentation is a derived, mechanically verified projection of product cases — never an optional afterthought. A task starts from product value and user roles, not from a plan, UI mockup, or code. Follow these steps in order, and don't skip ahead.

## 1. Product discovery, JTBD & role model (first)

Before writing cases, UI, or architecture:

1. **Formulate Jobs-To-Be-Done (JTBD):** *"When `<situation>`, `<persona>` wants to `<motivation>`, so they can `<expected outcome>`."* State the target audience, core problem, explicit non-goals, and observable success criteria. If the intent has no user-visible outcome (a pure refactor or build change), say so explicitly and go to step 5/6 with the existing claims as the safety net.
2. **Check product decisions & deployment modes:** Inspect `docs/product/decisions.md` for decisions that bound the intent: release scope, official plugin tiers (Core 4 default bundle vs Official 3 add-ons), supported OS, roles, adapter defaults, maturity labels (`stable` vs `beta`), and scheduling model. If the intent contradicts a recorded decision, stop and ask the owner — don't silently override a decision. Map which modes apply (`local`, `secured`, `team/cloud`) and mark each cell **supported**, **degraded/fallback**, **not applicable**, **planned**, or **unknown** with evidence.
3. **Audit the role & permission model (RBAC & principals):** For any feature touching access, data scope, configuration, adapters, secrets, lifecycle/restart, IAM, or privileged plugin/project mutations, audit against `core/contracts/src/permissions.ts`, `services/gateway/auth/src/roles-store.ts`, and ADR-0061/0063:
   - Exact read vs. write expectations for built-in roles (`system:owner`, `org-admin`, `project-admin`, `developer`, `viewer`, `org-member`, `guest`).
   - Tier-1 plugin perimeter (`plugin:<id>:access`) and cross-project/tenant isolation.
   - Principal/CSRF constraints (human `browser-operator` vs. delegated `kbl_pat_*` and `kbl_app_*`).
   - `owner-reauthenticated` step-up where sensitive.
   Confirm consequential product or role-policy choices with the owner before locking cases.

## 2. Find or write the case (with `doc_targets` & collision safety)

1. Search the catalog: `node ./cli/bin/dist/bin.js qa cases list --json` and `rg -l '<keyword>' docs/qa/scenarios` (check `origin/master` when online so a newly allocated `S-###` does not collide with recently merged cases, and ensure the filename prefix `S-###-<topic>.md` matches frontmatter `id: S-###`).
2. If an existing case covers the capability, edit it: change the step's Expected, add a step with the next free id, or split a case that has grown two goals. Never renumber existing step ids; claims reference them.
   - **WIP steps on an already-`active` release case (`planned_steps`):** If you add new unimplemented steps `S-###.n` to an already-`active` `release: true` case during Stage-1 TDD, list them in `planned_steps: [S-###.n]` until Step 6 lands the implementation and claims (keeps the release baseline and live doc ledger valid mid-TDD).
3. Otherwise, add a case using the next free `S-###` id and the frontmatter in `docs/qa/README.md`. Set `status: planned` until implemented, and set `release: true` when the case gates releases (`P0` scenarios must set `release: true`).
4. **Declare `doc_targets` right in the case frontmatter (3-tier doc impact classification):**
   - **Tier 0 — Internal / non-user-visible (`scope: internal` or internal invariants):** set `doc_targets: []`.
   - **Tier 1 — CLI / SDK / config / error contract change:** list affected `reference/*` or guide slugs (from `sites/web/apps/docs/sitemap.config.json`) and/or published package `plugins/<name>/README.md` or `adapters/<name>/README.md`.
   - **Tier 2 — User-facing journey, role, deployment mode, or workflow:** list every affected `use/*`, `deploy/*`, `build/*`, `architecture/*` slug, plus any affected published package `README.md` or `docs/<guide>.md`.
5. Every step is `Action → observable Expected`: a command, click or request, and what the user can see (output, exit code, page state, file, HTTP status, typed error `code` and hint). Include deployment-mode differences, role/permission boundaries (including forbidden/unauthenticated/cross-project negative cases), cancellation, degraded dependencies, retries, and state preservation. Verify each command, flag, route, field and UI selector against source.
6. Validate: `node ./cli/bin/dist/bin.js qa cases validate --json` must report no diagnostics.

Keep the case change identifiable as the first stage. Create commits only when authorized by the user or applicable repository instructions.

## 3. UI/UX design (before architecture)

Skip only for changes with zero user-visible Studio, web, or CLI surface.

- Follow [kb-labs-studio-visual](../kb-labs-studio-visual/SKILL.md) (3-second scan test, 4-tier hierarchy pyramid, accent budget, composition before components, public `@kb-labs/sdk/studio` surface only) and [kb-labs-product-ux-review](../kb-labs-product-ux-review/SKILL.md) (7 lenses).
- Specify information architecture (IA), reading order, primary/secondary actions (max 1 solid inverse primary CTA per decision region), all **6 UI states** (`populated`, `loading`, `empty`, `partial failure`, `unconfigured/blocked`, `error`), Desktop/Tablet/Mobile layout parity, and natural EN/RU copy before designing technical plumbing.

## 4. Architecture & technical design (after product, roles, cases, and UI/UX)

Only once JTBD, deployment modes, role model, product cases, and UI/UX are settled:

- Design contracts, package/layer boundaries (`core` → `sdk`/`shared`/`core/plugin-*` → `cli`/`adapters` → `plugins` → `studio`), error envelopes (ADR-0049), caching/invalidation, persistence, and failure modes to serve the agreed UX and cases.
- Avoid over-engineering; justify every new abstraction by a concrete current requirement.
- For non-trivial architecture or security-sensitive changes, run an early architecture critique with a strong model (e.g., Codex CLI `gpt-6.3-astra`) before implementing.

## 5. Write failing tests, top-down (zero mocks on full path)

Choose the test layer using this decision table:

| Layer | Where | What belongs here | What does NOT belong here |
|---|---|---|---|
| **Unit & In-Process Integration** | `<pkg>/__tests__`, Go `*_test.go`, `services/host/app/src/__tests__/secured-host-smoke.integration.test.ts` | Pure logic, parsers, schemas, security unit checks, single-service & in-process host perimeter smoke (<10s, runs on every PR). | Full browser UI flows, Docker compose stacks, `kb-create` install from tarball/registry. |
| **Domain E2E** | `e2e/<domain>/` (Playwright against pre-booted secured Docker platform) | Single-domain HTTP/WS/SSE/MCP/UI **contracts, edge cases, status codes (`400`/`401`/`403`/`404`/`409`/`429`), RBAC/permissions, multi-tenant isolation, CSRF/OAuth/cookies, Studio widget rendering**. | `kb-create` install/upgrade/rollback, fresh-machine bootstrap, cross-release compatibility. |
| **User Journeys (canonical)** | `tools/kb-journey/suites/**/*.journey.yaml` & Go suites | **End-to-end user lifecycle from a clean machine** (`S-###` release cases): `kb-create install` (local & secured), upgrade/rollback/doctor, `kb marketplace install/sync`, authoring/linking a local plugin, real CLI + Studio chains (`workflow`, `mind`, `ops`, `agents`) across Linux & macOS. | Exhaustive HTTP status-code matrices or low-level API edge cases (those live in Domain E2E or integration tests). |
| **Legacy Python Journey** | `e2e/journey/` | **FROZEN** — keep existing cases passing until Stage 3 Go `kb-journey` cutover deletes it. | **NO new tests, fixtures, or step modules ever.** |

**Strict Zero-Mock Full-Path Rule:** Full-path Journey (`tools/kb-journey/suites/`) and E2E (`e2e/<domain>/`, `e2e/studio/`) tests MUST exercise the real platform stack, real routes/handlers, real auth/RBAC perimeter, and real UI/binaries. NEVER mock backend routes, bypass authentication, or stub core execution on the full path. Unit and in-process integration tests are fast feedback only and never count as full-path acceptance.

Claim syntax and release counting:

| Level | Where | Claim syntax | Counts for release |
|---|---|---|---|
| Journey (declarative YAML spec) | `tools/kb-journey/suites/**/*.journey.yaml` | `cases: [S-###.n]` on the scenario/step | yes |
| Journey (binary-backed Go suite) | `tools/kb-journey/suites/**/*_test.go` | `suite.Flow(..., []string{"S-###.n"})` | yes |
| Journey (legacy Python, **FROZEN**) | `e2e/journey/` step modules | `cases=["S-###.n"]` on the step | yes (existing only — no new code) |
| Studio e2e | `e2e/studio/` Playwright specs wired into the journey runner | `@S-###.n` in the test title | yes |
| Integration and unit | package `__tests__`, Go `_test.go` | `// case: S-###.n` above the test | no (fast feedback only) |

Start with the journey or Playwright step that proves the user outcome, then add the integration and unit tests that pin the mechanics. Run them and confirm they fail for the right reason. For `tools/kb-journey` specs and suites, follow [kb-labs-journey](../kb-labs-journey/SKILL.md) and run `kb-journey audit` (from `tools/kb-journey`: `kb-journey audit --spec ./suites --steps-dir ./steps --scenarios-dir ../../docs/qa/scenarios --fail-on-stale --fail-on-unused-steps --json`). When a case needs live workspace services for E2E or manual verification, use the [local development stand](../kb-labs-dev-stand/SKILL.md).

Keep the tests identifiable as the second stage.

## 6. Implement & project product truth into documentation

Write the smallest change that turns the tests green. User-facing failures use the ADR-0049 error envelope (`code`, `message`, `hint`). Build in dependency order with `kb-devkit run build --affected` (or `pnpm build`), then run the relevant type-check and tests. No legacy aliases or compatibility readers: the product has one consumer, so breaks are clean.

When the case's steps pass, remove those step IDs from `planned_steps` (if used) and change `status: planned` to `active`. Then project the updated case truth into documentation in the same change:

- **Docs & Compiled Snippets (`doc_targets`):** Follow [docs-authoring](../docs-authoring/SKILL.md), [docs-source-sync](../docs-source-sync/SKILL.md), and [kb-labs-product-copy](../kb-labs-product-copy/SKILL.md):
  1. Refresh source snapshots when CLI, errors, or SDK exports changed: `pnpm --filter @kb-labs/docs-site docs:source-sync`.
  2. Update every target page in `content/en/` and natural transcreated `content/ru/` (including `<ContextPassport />` and `tsc --noEmit`-compiled `<CodeSnippet src="..." />` fixtures under `sites/web/apps/docs/snippets/` whenever teaching plugin/adapter/SDK code — never prose-without-code). Stamp RU `sourceHash` via `pnpm --filter @kb-labs/docs-site docs:ack-ru <slug>` once RU is synced.
  3. Update published `plugins/<name>/README.md` or `adapters/<name>/README.md` when a public extension's commands, settings, permissions, or UI surfaces changed.
  4. Reconcile `caseRefs` and `generated/doc-case-ledger.json`: `pnpm --filter @kb-labs/docs-site docs:case-sync` (also run this after any rebase that renumbers `S-###` so topic-slug pinning migrates `caseRefs` safely without hijacking another branch's `S-###`).
- **Decisions:** if you made a product call, add a dated entry to `docs/product/decisions.md` naming the cases it affects.
- **Coverage:** `node ./cli/bin/dist/bin.js qa coverage show --level release --json` shows PASS, FAIL, NOT RUN or NOT COVERED per step, and `kb-journey audit` checks bidirectional case ↔ YAML spec coverage. Validate Journey evidence strictly with `kb-journey validate --case-run <file.json> --json` (`kb.qa-case-run/v3`). A release case isn't done until its steps are PASS in a journey run.

## 7. Mandatory 5-gate acceptance

Before handoff or merge, verify all five gates:

1. **Product design review:** Confirm the shipped behavior satisfies the JTBD, deployment-mode matrix, RBAC/role model (including denied roles and cross-project isolation), and product cases without drift or over-engineering.
2. **Visual UI/UX review on real screenshots:** For any user-visible UI change, boot a live stand ([kb-labs-dev-stand](../kb-labs-dev-stand/SKILL.md)) and run [kb-labs-product-ux-review](../kb-labs-product-ux-review/SKILL.md) against actual rendered screenshots across Desktop (`1440×900`), Tablet (`834–1024px`), Mobile (`390×844`), Light and Dark themes, EN/RU locales, and all relevant states (`populated`, `loading`, `empty`, `error`, drawers/modals). Fix visual, contrast, layout, and copy defects before handoff.
3. **Unmocked full-path tests (Journey / E2E):** Confirm real Journey (`kb-journey`) and/or live E2E specs pass with zero mocks on the full path, plus green `qa cases validate` / `kb-journey audit`.
4. **Case-to-Doc truth & zero-drift gate:** Verify `pnpm --filter @kb-labs/docs-site docs:source-check`, `pnpm --filter @kb-labs/docs-site docs:case-check`, `node sites/web/apps/docs/scripts/docs-audit.mjs`, `pnpm --filter @kb-labs/docs-site typecheck` (including `tsconfig.snippets.json`), `pnpm --filter @kb-labs/docs-site test`, and `pnpm --filter @kb-labs/docs-site docs:staleness -- --git-diff --summary` all pass (plus `pnpm --filter @kb-labs/docs-site build` whenever MDX structure or docs UI components changed). Only scenarios with explicit `doc_targets: []` (`scope: internal` / pure internal refactor) may report `Docs: N/A (<reason>)`.
5. **Strong-model independent review:** Run an adversarial read-only review with a strong model (e.g., Codex CLI `gpt-6.3-astra`: `codex exec --sandbox read-only -C <worktree> "..."`) checking:
   - P0/P1 functional bugs, RBAC/security holes, spec drift, and over-engineering;
   - **Mandatory Case-to-Doc audit:** compare modified `S-###` steps against `doc_targets` EN/RU `.mdx`, compiled `snippets/*.ts`, and published package `README.md`. Treat missing doc updates for user-visible `S-###` changes, uncompiled pseudocode, prose-without-code when teaching commands/SDK/config, or undocumented RBAC/API-key/mode constraints as a **`P1 BLOCK`**.
   Resolve every P0/P1 finding until explicit `APPROVE`. If the reviewer tool or quota is unavailable, state that explicitly — never fabricate a sign-off.

## Report

Describe the stages in order (product/JTBD & roles → case & `doc_targets` → UI/UX → architecture → tests → code → docs & compiled snippets → 5-gate acceptance), the steps each test claims, screenshot/UX review evidence, docs verification output, strong-model review verdict, what the full gate still has to confirm, and any product decision you made with your recommendation for the owner. List commits if they were authorized and created.

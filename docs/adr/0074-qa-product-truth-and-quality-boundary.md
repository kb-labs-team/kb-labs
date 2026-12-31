# ADR-0074: QA Product Truth Engine, Quality Plugin Boundary, and Asymmetric Case Protection

**Date:** 2026-12-29  
**Status:** Accepted  
**Deciders:** KB Labs Team  
**Tags:** qa, quality, testing, studio, governance, release, rbac

## Context

Historically, `@kb-labs/qa` and `@kb-labs/quality` overlapped around package-level static tasks (`kb-devkit run`, `kb-devkit check`, `kb-devkit stats`, `kb-devkit gate`, and lint/typecheck baselines), leaving four critical gaps:

1. Studio `/p/qa` rendered package-level `kb-devkit` build/lint wrappers with zero visibility into product scenarios (`docs/qa/scenarios/*.md`), out-of-release reasons, unmapped public surfaces, or flaky E2E runs, and falsely rendered green regression banners (`Compared: Invalid Date -> Invalid Date`) when zero run records existed.
2. Static claim scanners counted `@S-###.n` and `suite.Step` tags as covered even when tests skipped at runtime, when Playwright exited non-zero alongside valid JSON output (`tools/kb-journey/internal/playwright/bridge.go`), or when a single flow step claimed unrelated release obligations (`p0_core_suite.go`).
3. `docs/qa/scenarios/S-314-case-evidence-inventory.md` and `plugins/qa/src/core/cases/inventory.ts` still marked `secured` mode as `supplementalNonGatingMode`, contradicting the 2026-12-28 Release 1 decision requiring both `local` solo and `secured` team self-hosted modes.
4. `core/plugin-runtime/src/runtime/fs-shim.ts` blocked filenames matching `/password|credentials/i`, silently hiding valid scenario Markdown files (`S-101`, `S-216`, `S-217`) from sandboxed plugin scans, while `plugins/qa/src/core/cases/catalog.ts` truncated Markdown table cells containing inline `|` pipes.

## Decision

1. **Strict boundary between `@kb-labs/quality` and `@kb-labs/qa`:**
   - **`@kb-labs/quality`** owns codebase engineering health: polyglot LOC and growth deltas, `git churn` hotspots, file modularity budgets, architectural zone boundaries, `kb-devkit` / `knip` static checks, and technical-debt ceilings.
   - **`@kb-labs/qa`** owns product truth and release verification: the product case catalog (`docs/qa/scenarios/`), release profile obligations (`local-linux`, `local-macos`, `secured-linux`), unmapped surface discovery, fail-closed run/flaky evaluation, and the case-change review inbox.
   - All legacy `kb-devkit` wrappers (`qa run`, `qa check run`, `qa stats show`, `qa gate run`, `qa history list`, `qa trends show`, `qa regressions list`, `qa baseline *`, and REST `/v1/plugins/qa/{summary,run,check,stats,gate,history,trends,regressions,baseline*,packages/:name/timeline,tasks}`) are removed cleanly without legacy aliases (`S-326`, `S-330`, and `S-333.1..2` move to historical; `S-329` workflow verification migrates in lockstep).

2. **Standard `kb.config.jsonc` plugin settings (`ADR-0065`) + `documentDatabase` entities — zero extra config files:**
   - **Git-tracked Product Catalog & Baselines:** `docs/qa/scenarios/*.md` and shrink-only baselines (`release-claim-baseline.json`). Read-only inspection never writes files into registered repositories (`S-187`). `failOnSkipped` for required Release 1 profiles is an immutable fail-closed invariant.
   - **Standard Plugin Configuration (`manifest.settings`, `configSection: "qa"` -> `kb.config.jsonc` `plugins.qa`):** No separate `policy.json`, `release-profiles.yaml`, or `.kb/qa/settings.json` files are created. All QA settings (`casesPath`, `profiles`, `executionModels`, `gates`, `historyMaxEntries`, `defaultScope`, `attentionMode`) are declared in `manifest.settings` (`userOverridable: ["defaultScope", "attentionMode"]`), resolved via `await useConfig<QAPluginConfig>()`, and edited in Studio through Host `GET / PATCH /api/v1/plugins/settings` (`scope: "project"` for project admins, `scope: "user"` for personal display preferences).
   - **Platform Durable Entities (`ctx.platform.documentDatabase`):** Case-change proposals (`proposals` collection, mutated via compare-and-swap `updateOne` without IPC `transaction()`) and ingested run/flaky records (`runs` / `flaky` collections).

3. **Both `local` and `secured` gate Release 1 via one Obligation Evaluator:**
   - Canonical Release 1 profiles (`local-linux`, `local-macos`, `secured-linux`, plus step-declared `executionModels`) expand into `candidateDigest x stepId x profileId` obligations.
   - `@kb-labs/qa` owns the pure-Node zero-external-dependency catalog/claims/obligation core (runnable directly under Node 24 in lightweight PR CI without `kb-devkit` or `kb-journey` runtime dependencies per `ADR-0045` / `INV-01`). `kb-journey` acts strictly as an execution/evidence producer.

4. **Fail-closed verification, trust quarantine, and identity-aware asymmetric protection:**
   - Any non-zero Playwright exit, report error, `FAIL`, required `SKIPPED`, `BLOCKED`, `FLAKY`, or missing expected YAML claim fails the parent Journey scenario closed while keeping `kb.qa-case-run/v3` schema compatibility (`PASS | FAIL` only inside v3 claims).
   - Claim-stuffed legacy owners (`p0_core_suite.go`) are quarantined as `claimTrust: "untrusted"` (displayed in Studio UI as `No run evidence` / `Без прогона` to avoid colliding with Marketplace Security `Untrusted`) and cannot satisfy release readiness.
   - Monotonic test additions pass automatically via identity-aware set inclusion (`baseProtected <= currentProtected` over `(caseId, stepId, expectationDigest, requiredProfiles, executionModels, verifierId)`). Any relaxation, expectation edit, or removal of a protected obligation fails `qa verify run` with `QA_REVIEW_REQUIRED` unless covered by a verified human approval receipt (`kb.qa-approval/v1`) or protected GitHub review matching `changeDigest`.

5. **Tier-2 RBAC, browser-only operator decisions, bidirectional Activity Center inbox sync, single-page Studio V2 UX, and verb-last CLI/MCP:**
   - `ManifestV3.rbac.permissions` declares `verify` (`developer`), `propose` (`developer`), `decide` (`admin`), `manage` (`admin`), and `ingest` (`none`, explicit CI grant). Accepting or deferring a proposal (`POST /v1/plugins/qa/proposals/:id/decide`) is absent from CLI/MCP and requires `plugin:@kb-labs/qa:decide` **plus** a verified human `browser-session` (`ADR-0061` / `ADR-0063`), rejecting `api-token` PATs (even with `*`), CLI JWTs, and self-approval in `secured` mode.
   - To avoid fragmenting operator attention across plugin-specific queues, `@kb-labs/qa` integrates with Studio `Activity Center` (`ADR-0056`, `S-354`/`S-355`/`S-359`/`S-429`) exclusively for actionable Case Proposals (`S-477.6`) — emitting zero passive events for `brief`, `cases`, `coverage`, `verify`, or `flaky` commands. Creating a proposal opens a `waiting` Activity record with `activityReferences` (`qa-proposal` → `/p/qa?tab=review&proposal={id}` via `GET /proposals/:proposalId`, `qa-case` → `/p/qa?tab=cases&case={id}` via `GET /cases/:caseId`) and an `operatorOnly: true` choice interaction (`Accept` / `Defer`). Answering in `Activity → For you` reconciles via `pullAnswers` / `acknowledgeInteraction` to issue `kb.qa-approval/v1` (enforcing anti-self-approval in `secured` mode) and complete/cancel the Activity; deciding in `/p/qa?tab=review` or superseding a proposal closes the linked Activity in lockstep.
   - Studio `/p/qa` uses a single-page frame (`<UIPage width="default">` `1360px` with auto-collapsed `50px` rail, matching sibling `/p/quality`), 4 `<UITabs syncUrl="search">` (`Overview` · `Cases` · `Runs` · `Review`), `?view=settings` (`<UIPage width="narrow">` `840px` + `useShellBack`), and headless `panel: { attentionEntry: "./Attention" }` (`StudioPanelEntry.entry` optional).
   - Indexing uses a versioned `QAIndexSnapshot` with in-process deduplication and cross-worker `ctx.platform.cache.setIfNotExists` singleflight leases (`<=150-200ms` warm p95, paginated `/cases`, incomplete-scan fail-closed guard).
   - All CLI/MCP commands follow the closed verb-last vocabulary (`qa brief show`, `qa verify run`, `qa proposal list`, `qa proposal create`, `qa cases list`, `qa cases inventory show`, `qa cases validate`, `qa coverage show`, `qa ci evidence create`, `qa ci evidence update`, `qa ci overview show`, `qa e2e flaky list`, `qa e2e flaky update`) with flag-only MCP inputs and catalog-compliant product error codes (`QA_GATE_FAILED`, `QA_REVIEW_REQUIRED`, `QA_EVIDENCE_INCOMPLETE`, `QA_PROPOSAL_NOT_FOUND`, `QA_PROPOSAL_CONFLICT`, `QA_APPROVAL_STALE`, `QA_POLICY_INVALID`).

## Consequences

### Positive

- Zero duplication and 1:1 Studio visual harmony between `@kb-labs/quality` and `@kb-labs/qa`.
- Agents cannot forge self-approvals via CLI/MCP or PATs, cannot hide skips/non-zero Playwright exits, and never wait on human review when adding new protective tests.
- Portable pure-Node core runs identically in lightweight GitHub PR CI, full workspaces, and installed consumer projects without `kb-devkit` or `kb-journey` binaries.

### Negative

- Legacy `kb qa run/check/stats/gate/history/trends/regressions/baseline` commands and routes are removed; workflow dogfood templates (`S-329`) and CI flaky scripts update in lockstep.

## References

- [ADR-0045](./0045-executables-roles-and-launcher-control-channel.md), [ADR-0050](./0050-product-cases-are-the-specification.md), [ADR-0061](./0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0062](./0062-studio-and-plugin-internationalization.md), [ADR-0063](./0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0065](./0065-execution-scoped-plugin-settings-and-user-preferences.md)
- [S-314](../qa/scenarios/S-314-case-evidence-inventory.md), [S-315](../qa/scenarios/S-315-case-step-evidence-envelope.md), [S-477](../qa/scenarios/S-477-qa-product-truth-runs-review-and-studio-ux.md)

# Protective Testing & Zero-Mock E2E Standard

**Status:** Active (owner policy, 2026-12-27)  
**Scope:** All packages, `e2e/**`, `tools/kb-journey/**`, CI checks, and AI coding agents (Codex, Claude Code, Gemini CLI, Antigravity, autonomous `.kb/workflows/` agents).  
**Related:** [ADR-0050](../adr/0050-product-cases-are-the-specification.md), [QA case catalog](../qa/README.md), [QA and E2E strategy](../qa/TESTING-STRATEGY.md), [decisions.md](../product/decisions.md).

Tests exist to **catch real regressions before a human hits them**, never to produce a green checkmark. This standard codifies the hard rules that separate protective tests from theater.

---

## 1. Test Layer Boundaries

| Layer | Location | Allowed doubles / mocks | What it proves |
|---|---|---|---|
| **Unit & Component** | `<pkg>/src/**/__tests__/`, `<pkg>/tests/`, Go `*_test.go` | Canonical doubles (`NoOpLogger`, `InMemoryCache`, `@kb-labs/shared-testing*`), mocked HTTP props for isolated UI rendering | Pure logic, parsers, schemas, state transitions, component layout & error states (`<10s`, no daemon required) |
| **In-Process / Real-Backend Integration** | `<pkg>/tests/*.integration.test.ts`, `services/*/src/__tests__/` | Real SQLite/FS/Fastify `inject()`, canonical logger/cache doubles; strict loopback protocol doubles only for 3rd-party external systems | Service wiring, auth/RBAC middleware, transactions, IPC framing, contract envelopes |
| **Domain E2E** | `e2e/<domain>/` | **ZERO mocks** of KB Labs APIs/UI/WS (`0` `page.route`, `0` `context.route`, `0` `routeWebSocket`, `0` `vi.mock`/`MSW`). Only strict protocol loopback doubles for external 3rd-party systems (OAuth IdP, GitHub, S3, npm) | Real browser clicks, real HTTP status codes & `ErrorEnvelope`, cookies/CSRF, SSE/WS, multi-tenant isolation, persistence |
| **Canonical Journey** | `tools/kb-journey/suites/**/*.journey.yaml`, `*_suite.go` | **ZERO mocks** of KB Labs; contract-derived fixtures via `internal/fixtures` | Clean-machine install/update/rollback, CLI + Studio chains, `kb.qa-case-run/v3` release evidence |

*(Legacy `e2e/journey/` Python suite is frozen — add zero new tests or fixtures there.)*

---

## 2. Six Non-Negotiable Rules

### Rule 1 — Zero Mocks in `e2e/**` and `tools/kb-journey/**`

Never mock KB Labs HTTP APIs, WebSockets, SSE streams, or frontend data loaders inside `e2e/**` or `tools/kb-journey/**`.

- Forbidden in `e2e/**`: `page.route(`, `context.route(`, `page.routeWebSocket(`, `context.routeWebSocket(`, `vi.mock(`, `jest.mock(`, `setupServer(`, `setupWorker(`, `nock(`.
- Isolated UI layout/state tests that rely on canned JSON responses belong in `studio/app/src/**/__tests__/` or `plugins/<id>/tests/studio/`, **not** in `e2e/studio/fixture-cases/` or `e2e/studio/scenarios/`.
- Mechanically enforced by `scripts/checks/check-e2e-zero-mocks.mjs` (`devkit.yaml` custom check `e2e-zero-mocks`) with a strict shrinking burnlist (`scripts/checks/e2e-mock-burnlist.json`): new mocked files, increased counts, and stale burnlist entries that can be shrunk all fail CI.

### Rule 2 — Zero UI-Action Bypass

When a test verifies a user-facing UI scenario step (`S-###.n`), the browser must execute the **actual user gesture** (`.click()`, `.fill()`, keyboard submit) — never bypass the button via `page.evaluate(() => fetch(...))` or `request.post/put/patch/delete(...)` after only asserting `.toBeVisible()`.

```ts
// BAD (real regression in #1119): asserts button exists, then bypasses onClick!
await expect(page.getByRole('button', { name: /Authorize/i })).toBeVisible();
const res = await page.evaluate(() => fetch('/api/v1/platform/mcp/oauth/start', { method: 'POST', ... }));
expect(res.status).toBe(200);

// GOOD: clicks the real button, asserts real browser navigation + backend effect
await page.getByRole('button', { name: /Authorize/i }).click();
await expect(page).toHaveURL(new RegExp(`oauth=connected.*serverId=${serverId}`));
```

Direct `request.*` calls are allowed in UI specs only for **test setup** (seeding prerequisites unrelated to the tested action) and **`finally` cleanup**, never for the action under test.

### Rule 3 — Dead-Click Invariant (No Silent Failures)

Clicking any enabled primary CTA or form submit in Studio must **never** end in silence:

- On success: assert the observable outcome (navigation, updated DOM state, persisted reload state, or visible toast/notice).
- On failure: assert a visible error banner (`UIAlert`) or toast (`.ant-message-notice`) **inside the viewport** with `0` uncaught `pageerror`s and no silent swallowing.

### Rule 4 — Strict Protocol Doubles for External 3rd-Party Systems

When a test needs a local loopback server to stand in for an external third-party service (e.g., an OAuth 2.1 Authorization Server like Linear/Figma, GitHub API, S3, or an npm registry), the double must enforce **real protocol constraints**, never blindly respond `200 OK`.

- Example (OAuth 2.1): reject `http://` CIMD `client_id` URLs with `400 invalid_client`, validate PKCE `code_challenge_method=S256`, verify `state` and `redirect_uri` exact match, and assert DCR was invoked on loopback origins.

### Rule 5 — Zero Vacuous Assertions & Mandatory Sabotage Check

Forbidden theater patterns:

- Trivial assertions: `expect(true).toBe(true)`, `expect(false).toBe(false)`, `expect(1).toBe(1)`.
- Loose status checks: `expect(res.status()).toBeLessThan(500)` or accepting both `200` and `404`. Assert exact expected status codes and `ErrorEnvelope` (`ok: false`, `error.code`).
- Conditional swallowed assertions in E2E: `if (await el.isVisible()) { expect(...); }`.
- Mock-only unit tests that assert only `expect(mock).toHaveBeenCalled()` without checking return value, state mutation, or error behavior.
- Unjustified `test.skip` / `.todo` or silent `--passWithNoTests` masking missing tests.

**Mandatory Sabotage Verification:** Before finishing a test for a bug fix or critical user flow, temporarily break the target behavior (e.g. disable the `onClick` handler, skip a guard, return the wrong error code), run the test, confirm it **fails RED for the right reason**, then revert the sabotage and confirm it passes GREEN.

### Rule 6 — Shared External-Service Pool & Honest Release Truth

- **Shared external protocol pool:** Reusable third-party protocol doubles live in the Go pool `tools/kb-testservices` (`kb.test-services/v1`: `llm`, `github`, `s3`, `telegram`, `netproxy`), consumed via **`@kb-labs/sdk/testing`** inside `adapters/*` and `plugins/*` (enforced by the `@kb-labs/sdk`-only boundary check), via `@kb-labs/testing-doubles` in `services/*`/`e2e/*` (auto-rebuilding `tools/kb-testservices/kb-testservices` on demand when missing or older than `go.mod`/`*.go` sources), and from Playwright via `@kb-labs/e2e-shared/test-services.js` (which rejects duplicate unnamed kinds and exposes `byName`).
- **Dual-target live drift canary (`KB_LIVE_CONTRACT=1`):** The same positive/auth contract suites in `adapters/{openai,vibeproxy,s3,telegram}` and `plugins/github` run against `kb-testservices` by default on PRs and against real sandbox providers when `KB_LIVE_CONTRACT=1` (via `resolveLiveContractTarget` in `@kb-labs/testing-doubles` and `.github/workflows/nightly-live-provider-contracts.yml`). Add `KB_LIVE_CONTRACT_REQUIRED=1` to fail closed on missing credentials. Whenever a nightly live run or production bug exposes protocol drift, add a regression case to `tools/kb-testservices` first so the double stays accurate.
- **Wire-protocol boundary & strict verification:** The pool strictly emulates external third-party wire protocols — never add backdoors that mutate internal KB Labs databases, sessions, or workflows. Specifically, `services/s3` verifies AWS SigV4 HMAC-SHA256 signatures and body SHA-256 for ordinary signed payloads (rejecting wrong `accessKeyId` and wrong `secretAccessKey` with `403`; `UNSIGNED-PAYLOAD` and `STREAMING-*` skip body-digest recomputation); `services/github` persists strict entities (`POST /issues`, `404` on nonexistent issues/comments, PR `html_url`/`node_id`, repo-wide `/actions/runs` filtering/pagination, and strict GraphQL `enablePullRequestAutoMerge` root mutation + variable binding + `mergeMethod` enum validation); `services/llm` is exercised by protocol-double integration tests in `adapters/vibeproxy` and `adapters/openai`; `services/github` and `services/telegram` use race-free snapshot encoding; dynamic secret redaction covers generated GitHub installation tokens and JSON credential fields; and `Verify()` fails closed (`truncated: true`, `ok: false`) if the 500-event ring buffer evicts earlier events.
- **Snapshot fail-closed secret guard:** `tools/kb-journey/internal/snapshot/snapshot.go` rejects `*.key`, `.env`, and `.env.*` (allowing `.env.example`, `.env.sample`, and `.env.template`) during snapshot creation, with staged CoW re-validation before publication. For `secretstate` private records, identity-only `secret-state.json` records (`installation.id`) are allowed, while secret-bearing, bootstrap-state, or malformed records and interrupted-write temp files (`.secret-state-*`, `.secret-state.json.tmp-*`) fail closed. Secured-topology snapshot reprovisioning is deferred until `kb-create` suppresses initial password logging and `snapshot` handles fresh per-run secrets.
- **Honest P0 release truth:** Every new `P0` product case in `docs/qa/scenarios/` must set `release: true`. `scripts/checks/check-qa-release-truth.mjs` (`devkit.yaml` custom check `qa-release-truth`) aligns frontmatter parsing with `plugins/qa/src/core/cases/catalog.ts` (quoted scalars, frontmatter `id:`, filename mismatch detection). Both `scripts/checks/qa-release-false-baseline.json` and the shared JSON `plugins/qa/src/core/cases/release-claim-baseline.json` (imported by `release-claim-baseline.ts`) are unconditionally shrink-only under `scripts/checks/check-no-baseline-growth.mjs` (no `approvedBy` bypass). For Release Train (`S-396`), `S-396.6` scopes the CLI plan/validation contract and `S-396.7` scopes the Studio Releases 3-step `Plan → Verify → Approve & Ship` UI journey.
- **AST-backed & per-scenario No-Potemkin Journeys:** `tools/kb-journey/internal/guard/guard_test.go` uses Go AST analysis (rejecting syntax-only `exec.Command(..., "--check")` and unexecuted/discarded `_ = exec.Command(...)`) and enforces function-level claim association requiring each claiming `FuncDecl` in `_suite.go` and `_test.go` to either execute a real harness directly or call a reachable package-local real-harness helper (falling back to file-level only when claims appear solely outside function bodies). Its per-scenario No-Potemkin guard requires both a product-invoking step and a substantive assertion (rejecting inline `marketplace install`, pure `fs`/`git` setup including `writeFile` and `commitAll`, `--help`, `/health`, and empty or `noSecret`-only `expect` blocks, while expanding non-boilerplate `uses:` composite steps).

---

## 3. Quality Contract & Allowed Doubles by Surface

See the canonical skill [`.agents/skills/kb-labs-testing/SKILL.md`](../../.agents/skills/kb-labs-testing/SKILL.md) and its copyable templates in [`references/surface-recipes.md`](../../.agents/skills/kb-labs-testing/references/surface-recipes.md).

| Surface | Layer & Location | Must assert | Allowed doubles |
|---|---|---|---|
| **CLI commands** (`plugins/<id>/src/cli/`, `cli/commands/`) | `plugins/<id>/tests/cli/*.cli.test.ts` + E2E/Journey `./kb <cmd> --json` | `--json`, human output, persisted state `before → after`, `CommandFailure` with `0` side effects | Real `core/` + `InMemoryDocumentDatabase` / temp FS via `@kb-labs/sdk/testing`; never `vi.mock('../../http-client.js')` |
| **REST / Fastify API** | `<pkg>/tests/*.integration.test.ts` | Exact `200`/`201`/`400`/`401`/`403`/`404`/`409` + `ErrorEnvelope`, RBAC/CSRF, `(tenantId, projectId)` isolation | Real Fastify `app.inject()` wired to real `core/` + SQLite/`InMemoryDocumentDatabase` |
| **SSE / WebSockets** | `e2e/<domain>/scenarios/` | Snapshot-before-terminal order, zero duplicates, clean close, reconnect/cancel | Live daemon with `@kb-labs/shared-testing-e2e` (`collectSseEvents`, `withWs`) |
| **Core (`core/*`)** | `core/<pkg>/src/__tests__/` | Pure invariants, typed errors, IPC/FS contracts | Only `@kb-labs/core-platform/{noop,inmemory}` (never `@kb-labs/shared-testing*` or `@kb-labs/sdk`) |
| **Adapters (`adapters/*`)** | `adapters/<pkg>/src/__tests__/` | Shared conformance suites + error propagation | Real SQLite/FS + `runDocumentDatabaseContract` / `runKVStoreContract` + `FaultInjecting*` |
| **Workflows, Crons & Jobs** | `services/workflow/*/src/__tests__/`, `plugins/<id>/tests/jobs/` | Double-run idempotency, `AbortSignal` cleanup, deterministic latches/clocks | `FaultInjectingCache` / `FaultInjectingStorage` / fake timers (no `sleep()` races) |
| **Studio & Plugin UI** | `<pkg>/src/**/__tests__/*.test.tsx` + `e2e/studio/scenarios/` | Loading/empty/`500`/i18n/RBAC in Vitest RTL; real click/fill/Dead-Click/reload persistence in unmocked Playwright | Canned props in Vitest RTL only; **zero** KB Labs mocks in `e2e/studio/` |
| **Go tools & Journeys** | `tools/*/*_test.go`, `tools/kb-journey/suites/` | Table-driven unit/CLI checks + real binary-backed `kb.qa-case-run/v3` evidence | `t.TempDir()`, `tools/kb-journey/internal/fixtures` |

---

## 4. Shared Testing Packages & The 2-Use Extraction Law

Reuse existing shared packages before creating any helper (full export inventory: [`.agents/skills/kb-labs-testing/references/testing-packages-and-evolution.md`](../../.agents/skills/kb-labs-testing/references/testing-packages-and-evolution.md)):

- **`@kb-labs/core-platform/noop` & `/inmemory` & `/adapters/contract`** — safe inside `core/*` (`L0`/`L1`) and adapter conformance tests.
- **`@kb-labs/sdk/testing`** — canonical single barrel for V3 sealed plugins (`createTestContext`, `testCommand`, `createCapturedUI`, `mockCLIInput`, `InMemoryDocumentDatabase`, `mockLLM`, contract runners).
- **`@kb-labs/shared-testing` & `@kb-labs/shared-testing-platform`** — pure programmable doubles, fault injectors (`FaultInjectingCache`, `FaultInjectingStorage`, `FaultInjectingEventBus`), and runtime context setup for `services/*`, `adapters/*`, and `cli/*`.
- **`@kb-labs/shared-testing-e2e`** — `KbDevController`, SSE/WS stream assertions, `createIsolatedProjectRoot`, and CLI capture (`/cli`).
- **`@kb-labs/e2e-shared`** — `urls`, `auth`, `strict-oauth-loopback` (RFC-enforcing OAuth 2.1 AS + failing provider server), `test-services.js` (Playwright wrapper for `tools/kb-testservices`, rejecting duplicate unnamed kinds and exposing `byName`), and `studio-guards` (`buildStudioMutationHeaders`, `trackPageErrors`, `assertDeadClickFeedback`).
- **`@kb-labs/testing-doubles`** — TypeScript client for the shared external-service Go pool (`tools/kb-testservices`, schema `kb.test-services/v1`), auto-rebuilding `tools/kb-testservices/kb-testservices` on demand when missing or older than `go.mod`/`*.go` sources.
- **`tools/kb-testservices`** — Reusable Go loopback pool strictly emulating external 3rd-party wire protocols (`llm`, `github`, `s3`, `telegram`, `netproxy`) with AWS SigV4 HMAC-SHA256 verification and body SHA-256 checks for ordinary signed payloads (`UNSIGNED-PAYLOAD` and `STREAMING-*` skip body-digest recomputation), strict persisted GitHub entities (with strict `enablePullRequestAutoMerge` mutation and variable-binding validation), race-free snapshot encoding, dynamic secret redaction, fail-closed `Verify()`, and zero internal KB Labs backdoors.
- **`tools/kb-journey/internal/fixtures`** — Go Journey contract-derived fixture builders.

**2-Use Extraction Law:** Whenever a test helper, fixture builder, strict 3rd-party loopback server, or assertion guard is needed in **2 or more test files**, extract it into the owning shared testing package with types, JSDoc, exports, and a focused self-test instead of copy-pasting it.

---

## 5. Running Live Verification

- Use the isolated local development stand (`scripts/dev-stand.sh setup --net-offset <N>` — see `.agents/skills/kb-labs-dev-stand/SKILL.md`) when running unmocked Studio E2E locally. Never kill an unrelated process holding port `4000`; pick a free offset.
- Run the zero-mock gate:
  ```bash
  node scripts/checks/check-e2e-zero-mocks.test.mjs
  node --test scripts/checks/check-e2e-zero-mocks.test.mjs
  node --test e2e/studio/scripts/check-live-specs-unmocked.test.mjs
  ```
- Keep test doubles canonical inside unit tests: `NoOpLogger` (`@kb-labs/core-platform/noop`), `InMemoryCache` (`@kb-labs/core-platform/inmemory`), `@kb-labs/shared-testing`, or `@kb-labs/shared-testing-platform` (never imported into `core/*`).

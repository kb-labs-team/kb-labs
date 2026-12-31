---
name: kb-labs-testing
description: Write, review, migrate, or audit protective tests in KB Labs across CLI, REST, Core, Adapters, Workflows, Studio UI, Go tools, Domain E2E, and Journeys, including layer coverage contracts, allowed mocks, and shared testing packages.
---

# KB Labs Testing Guide

A test in KB Labs earns its place only if it **fails RED when the real behavior, contract, persistence, or security boundary breaks**. Green checkmarks built on mocked E2E APIs, bypassed UI buttons, or vacuous assertions hide production bugs (like `#1119`, where a silent OAuth button passed CI).

Normative policy: [docs/standards/protective-testing-and-zero-mock-e2e.md](../../../docs/standards/protective-testing-and-zero-mock-e2e.md).  
Detailed recipes & templates: [references/surface-recipes.md](references/surface-recipes.md).  
Shared test packages & helper extraction: [references/testing-packages-and-evolution.md](references/testing-packages-and-evolution.md).

---

## 1. Protective vs Garbage Tests (The Litmus Test)

Before writing or approving any test, ask: **"If someone breaks the real handler, `onClick`, auth check, or persistence query, will this test fail for the right reason?"**

| Garbage pattern (FORBIDDEN) | Why it lies | Protective replacement (REQUIRED) |
|---|---|---|
| `vi.mock('../../http-client.js')` or mocking own `core/` in CLI/REST tests | Proves only that your code called a fake you invented | Execute the real handler against real `core/` + `InMemoryDocumentDatabase` / temp FS; add a live binary/HTTP test for thin daemon wrappers |
| Boilerplate `vi.mock('@kb-labs/sdk')` to stub `useConfig`/`useDocumentDatabase` | Fragile manual module mocking, drifts from real SDK contract | Use `createTestContext({ platform: { ... } })` from `@kb-labs/sdk/testing` (`syncSingleton: true` wires `use*()` hooks); call `cleanup()` in `afterEach` |
| `page.route()`, `context.route()`, `routeWebSocket()`, `MSW`, `nock` in `e2e/**` or `tools/kb-journey/**` | Zero proof that real backend, CORS, CSRF, cookies, or serialization work | Run against live services (`scripts/dev-stand.sh`). Move canned-JSON loading/empty/error UI checks to Vitest component tests (`<pkg>/src/**/__tests__/*.test.tsx`) |
| `expect(btn).toBeVisible()` then `page.evaluate(() => fetch(...))` or `request.post(...)` | Bypasses the actual `onClick` handler (exact cause of `#1119`) | Click the real button (`.click()`), fill the real form (`.fill()`), assert visible UI outcome + persisted backend state after reload or `GET` |
| Toy 3rd-party loopback stubs returning `200 OK` blindly | Accepts invalid `http://` CIMD `client_id`, missing PKCE, or bad signatures | Use strict protocol doubles (`startStrictOAuthMcpLoopbackServer` in `@kb-labs/e2e-shared`, or the shared `tools/kb-testservices` pool via `@kb-labs/testing-doubles` / `@kb-labs/e2e-shared/test-services.js`) that reject invalid protocol requests (e.g. AWS SigV4 HMAC-SHA256 + body SHA-256 for ordinary signed payloads in `s3` with `UNSIGNED-PAYLOAD`/`STREAMING-*` skipping body-digest recomputation; strict persisted entities and GraphQL `enablePullRequestAutoMerge` root mutation + variable binding + `mergeMethod` enum checks in `github`) |
| `expect(true).toBe(true)`, `res.status() < 500`, `if (await el.isVisible()) { expect(...) }`, mock-call-only `toHaveBeenCalled()` | Passes even on `404`/`422`/`500`, missing DOM, or broken return value | Assert exact status code + `ErrorEnvelope` (`ok: false`, `error.code`), return value, and `before → after` state mutation |
| Hand-rolled `as unknown as ILogger`, `as unknown as ICache`, copy-pasted `in-memory-db.ts`, or `mutationHeaders` | Duplicates brittle fakes and drifts from contracts | Reuse shared testing packages (Section 4) and extract repeated (2+) helpers into them |

---

## 2. Test Pyramid Quality & Coverage Contract

Every layer has a strict job, speed budget, and mock boundary.

| Layer | Location | Speed budget | What it MUST cover | Allowed mocks / doubles | Strictly forbidden |
|---|---|---|---|---|---|
| **Unit & Component** | `<pkg>/src/**/__tests__/`, `plugins/<id>/tests/{core,cli,rest,jobs,studio}/`, Go `*_test.go` | `< 10s` per pkg | Happy path, invalid inputs & typed errors, boundary/empty states, zero side effects on failure, UI loading/empty/error/i18n/RBAC states | `NoOpLogger`, `InMemory*`, `mockLLM`, `MockEmbeddings`, `FaultInjecting*`, deterministic clocks/latches, canned React query props | `as unknown as ILogger`, `expect(true).toBe(true)`, mock-call-only assertions, `vi.mock` of own `core/` |
| **Real-Backend Integration** | `<pkg>/tests/*.integration.test.ts`, `services/*/src/__tests__/` | `< 60s` per pkg | Real Fastify `app.inject()` routing, Zod validation, `401`/`403` RBAC + CSRF, SQLite/FS persistence, adapter conformance suites, `(tenantId, projectId)` isolation | Real SQLite/FS/Fastify, canonical in-memory doubles, `FaultInjecting*`, strict 3rd-party loopback servers | Mocking the domain service beneath a REST route, loose `status < 500` |
| **Domain E2E** | `e2e/<domain>/scenarios/` | Minutes | Real browser gestures, real HTTP/SSE/WS/cookies/CSRF, Dead-Click visible error invariant, persistence across reload/restart, multi-tenant boundaries | **ZERO mocks of KB Labs.** Only strict RFC/protocol loopback doubles for external 3rd-party systems (OAuth IdP, GitHub, S3, npm) | `page.route`, `context.route`, `routeWebSocket`, `vi.mock`, `MSW`, `nock`, UI-button `fetch()` bypasses |
| **Canonical Journey** | `tools/kb-journey/suites/**/*.journey.yaml`, `*_suite.go` | CI shard | Clean-machine install/update/rollback, real `./kb` binary + Studio chains, `kb.qa-case-run/v3` release evidence | **ZERO mocks of KB Labs.** Contract-derived fixtures via `internal/fixtures` | Any mock, legacy Python `e2e/journey/` additions, skipping missing required plugins |

### Where mocks / doubles ARE allowed
1. **Canonical in-memory & no-op platform doubles (unit/integration layers only):** `NoOp*`, `InMemory*` (`@kb-labs/core-platform/{noop,inmemory}`), and `@kb-labs/shared-testing*` / `@kb-labs/sdk/testing` helpers listed in Section 4.
2. **Unstable or paid external 3rd-party APIs:** `mockLLM` / `MockEmbeddings` in unit/integration tests; **strict protocol-enforcing loopback servers** — preferring the shared Go pool `tools/kb-testservices` (`kb.test-services/v1`: `llm`, `github`, `s3`, `telegram`, `netproxy`, `releases`) via `@kb-labs/testing-doubles` (auto-rebuilds `tools/kb-testservices/kb-testservices` when missing or older than `go.mod`/`*.go`) / `@kb-labs/e2e-shared/test-services.js` (rejects duplicate unnamed kinds and exposes `byName`) — for external OAuth/GitHub/S3/Telegram/LLM/network-proxy/release-catalog calls in integration, E2E, and Journey tests. `services/releases` serves `/release-index.json`, optional `/release-index.json.sig`, runtime swaps via `setReleasesIndex()`, and traversal-safe static artifacts under `rootDir`. `services/s3` verifies AWS SigV4 HMAC-SHA256 and body SHA-256 for ordinary signed payloads (`403` on wrong `accessKeyId`/`secretAccessKey`; `UNSIGNED-PAYLOAD` and `STREAMING-*` skip body-digest recomputation), `services/github` persists strict entities (`POST /issues`, `404` on missing issues/comments, PR `html_url`/`node_id`, repo-wide `/actions/runs` filtering/pagination, and strict GraphQL `enablePullRequestAutoMerge` root mutation + variable binding + `mergeMethod` enum validation), `github`/`telegram` use race-free snapshot encoding, dynamic secret redaction covers generated GitHub installation tokens and JSON credential fields, and `Verify()` fails closed (`truncated: true`, `ok: false`) if the 500-event ring buffer evicts earlier events. Never add backdoors mutating internal KB Labs DB, sessions, or workflows. To prevent protocol drift, the same positive/auth tests in `adapters/{openai,vibeproxy,s3,telegram}` and `plugins/github` support `KB_LIVE_CONTRACT=1` (`resolveLiveContractTarget` + `.github/workflows/nightly-live-provider-contracts.yml`, `KB_LIVE_CONTRACT_REQUIRED=1` to fail closed on missing credentials); any drift caught in nightly or production must be added as a regression in `tools/kb-testservices`.
3. **Deterministic time, concurrency latches, and OS/driver fault injection:** fake timers/clocks (never `sleep(500)` races), abort barriers, `FaultInjectingCache`, `FaultInjectingStorage`, `FaultInjectingEventBus`.
4. **Isolated React component rendering (`*.test.tsx`):** injected data-source props to exercise loading skeletons, empty states, `500` error alerts, EN/RU copy, and RBAC visibility — **never** inside `e2e/studio/`.

---

## 3. Recipes by Code Surface

Pick the row matching your change and open [references/surface-recipes.md](references/surface-recipes.md) for full copyable templates:

| Surface | Primary test location | Required approach |
|---|---|---|
| **CLI command** (`plugins/<id>/src/cli/`, `cli/commands/`) | `plugins/<id>/tests/cli/<cmd>.cli.test.ts` + E2E/Journey `./kb <cmd> --json` | Real handler + real `core/` + `createTestContext` / `createInMemoryDocumentDatabase` / `createCapturedUI` / `mockCLIInput` from `@kb-labs/sdk/testing`. Assert `--json`, human output, persisted state `before → after`, and `CommandFailure` with `0` side effects. Never `vi.mock('../../http-client.js')`. |
| **REST / Fastify API** (`plugins/<id>/src/rest/`, `services/*/api/`) | `<pkg>/tests/*.integration.test.ts` | Real Fastify `app.inject()` wired to real `core/` + SQLite/`InMemoryDocumentDatabase`. Assert exact `200`, `400`, `401`, `403`, `404`, `409` status + `ErrorEnvelope`, RBAC/CSRF, and cross-`(tenantId, projectId)` isolation. |
| **SSE / WebSocket** | `e2e/<domain>/scenarios/` | Real daemon stream with `collectSseEvents`, `assertSseOrder`, `assertNoSseDuplicates`, `expectSseTerminates`, `withWs`, `expectWsMessage` from `@kb-labs/shared-testing-e2e`. |
| **Core (`core/*`)** | `core/<pkg>/src/__tests__/` | Use **only** `@kb-labs/core-platform/noop` and `@kb-labs/core-platform/inmemory` + temp FS / Unix socket. Never import `@kb-labs/shared-testing*` or `@kb-labs/sdk` into `core/*`. |
| **Adapters (`adapters/*`) & external plugins** | `adapters/<pkg>/src/__tests__/`, `plugins/<id>/tests/` | Run contract suites (`runDocumentDatabaseContract`, `runKVStoreContract` from `@kb-labs/core-platform/adapters/contract`) against real SQLite/FS + fault injection; use `tools/kb-testservices` via **`@kb-labs/sdk/testing`** (never `@kb-labs/testing-doubles` directly inside `adapters/*` or `plugins/*`) for external wire protocols (`llm`, `github`, `s3`, `telegram`, `netproxy`). |
| **Workflows, Crons & Jobs** | `services/workflow/*/src/__tests__/`, `plugins/<id>/tests/jobs/` | Test double-run idempotency, `AbortSignal` cancellation, deterministic latches (no `sleep()`), and `FaultInjectingCache`/`FaultInjectingStorage` recovery. |
| **Studio & Plugin UI** | `<pkg>/src/**/__tests__/*.test.tsx` + `e2e/studio/scenarios/` | **Split cleanly:** loading/empty/500/i18n/RBAC states in Vitest + RTL; real click/fill/navigation/Dead-Click/reload persistence in unmocked Playwright using `@kb-labs/e2e-shared`. |
| **Go Tools & Journeys** | `tools/*/*_test.go`, `tools/kb-journey/suites/` | Table-driven Go tests with `t.TempDir()` + real binary-backed `kb-journey` suites using `internal/fixtures`. |

---

## 4. Shared Testing Packages & The 2-Use Extraction Law

Always check the existing shared packages **before** creating a helper (full export catalog in [references/testing-packages-and-evolution.md](references/testing-packages-and-evolution.md)):

| Consumer layer | Canonical package to import |
|---|---|
| `core/*` (`L0`/`L1`) | `@kb-labs/core-platform/noop`, `@kb-labs/core-platform/inmemory`, `@kb-labs/core-platform/adapters/contract` |
| `plugins/*`, `adapters/*` (boundary-checked packages) | **`@kb-labs/sdk/testing`** (single barrel re-exporting context, mocks, CLI UI capture, contract suites, in-memory DB/KV, and `tools/kb-testservices` / `resolveLiveContractTarget`) |
| `services/*`, `cli/*` | `@kb-labs/shared-testing` (pure doubles + fault injection), `@kb-labs/shared-testing-platform` (runtime context + `testCommand`), `@kb-labs/testing-doubles` |
| `e2e/*` (Playwright & live services) | **`@kb-labs/e2e-shared`** (`urls`, `auth`, `strict-oauth-loopback`, `test-services.js`, `studio-guards`) + **`@kb-labs/shared-testing-e2e`** (`KbDevController`, SSE/WS helpers, isolated roots) + **`@kb-labs/testing-doubles`** |
| `tools/kb-journey/*`, `tools/kb-testservices/*` | `tools/kb-journey/internal/fixtures`, `tools/kb-testservices` (`kb.test-services/v1`: `llm`, `github`, `s3`, `telegram`, `netproxy`, `releases`) |

> **2-Use Extraction Law:** If a test helper, fixture builder, strict 3rd-party loopback server, or assertion guard is needed in **2 or more test files**, extract it into the owning shared testing package (with TypeScript types, JSDoc, export map entry, and its own unit test) instead of copy-pasting it. When evolving a plugin-facing helper, re-export it from `@kb-labs/sdk/testing`.

---

## 5. Mandatory Verification Before Claiming Done

1. **Case traceability:** Claim every scenario step covered (`// case: S-###.n` in unit/integration/Go, `@S-###.n` in Playwright titles, `cases: [S-###.n]` in Journey YAML) and run `node ./cli/bin/dist/bin.js qa cases validate --json` when cases change.
2. **Sabotage proof (required for bug fixes & critical UI/security flows):** Temporarily break the target handler, guard, or `onClick`, run the test, confirm it **fails RED for the right reason**, revert the sabotage, and re-run GREEN.
3. **Zero-mock, release-truth & catalog gates:**
   `check-qa-release-truth.mjs` aligns frontmatter parsing with `plugins/qa/src/core/cases/catalog.ts` (quoted scalars, frontmatter `id:`, filename mismatch detection), and both `scripts/checks/qa-release-false-baseline.json` and `plugins/qa/src/core/cases/release-claim-baseline.json` are unconditionally shrink-only under `scripts/checks/check-no-baseline-growth.mjs` (no `approvedBy` bypass). For `S-396`, `S-396.6` scopes the CLI release train plan/validation contract and `S-396.7` scopes the Studio Releases 3-step `Plan → Verify → Approve & Ship` UI journey.
   ```bash
   node scripts/checks/check-e2e-zero-mocks.mjs
   node --test scripts/checks/check-e2e-zero-mocks.test.mjs e2e/studio/scripts/check-live-specs-unmocked.test.mjs
   node scripts/checks/check-qa-release-truth.mjs
   node scripts/test-catalog.mjs --check
   ```
4. **Mandatory live run & real-data Journey acceptance gate:** No user-facing feature is accepted or mergeable from unit/synthetic tests alone. Execute it live against an isolated stand (`scripts/dev-stand.sh setup --net-offset <N>`) or real binary + `tools/kb-testservices` (never kill an unrelated process holding port `4000`, and stop the stand when finished), add/update a real-data Journey verifying post-action liveness beyond `/health 200`, and fill out `## Live Verification & Real-Data Journey` in the PR description.

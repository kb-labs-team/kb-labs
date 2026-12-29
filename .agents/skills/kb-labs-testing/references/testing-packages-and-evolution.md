# Shared Testing Packages & Evolution Guide

Before writing any test helper, fake adapter, loopback server, or assertion wrapper, search this catalog. Reusing and evolving shared packages prevents drift and stops copy-pasted test theater.

---

## 1. Inventory of Shared Testing Packages

| Package | Path | Dependency layer | Exported utilities |
|---|---|---|---|
| **`@kb-labs/core-platform/noop`** | `core/platform/src/noop/index.ts` | `L0` (safe in `core/*`) | `NoOpLogger`, `NoOpLLM`, `NoOpEmbeddings`, `NoOpAnalytics`, `NoOpConfig`, `NoOpInvoke`, `NoOpDocumentDatabase`, `NoOpKVStore`, `UnavailableLogReader`, `UnavailableVectorStore`, `UnavailableNotifier`, `createNoOpPlatform`, `NoOpWorkflowEngine`, `NoOpJobScheduler`, `NoOpCronManager`, `NoOpResourceManager`, `noopFactories` |
| **`@kb-labs/core-platform/inmemory`** | `core/platform/src/inmemory/index.ts` | `L0` (safe in `core/*`) | `InMemoryCache`, `InMemoryStorage`, `InMemoryEventBus`, `InMemoryVectorStore`, `InMemoryArtifacts`, `ConsoleLogger`, `InMemoryDocumentDatabase` (`createInMemoryDocumentDatabase`), `InMemoryKVStore` (`createInMemoryKVStore`), `InMemoryInvoke`, `InMemoryAnalyticsBuffer`, `InMemoryConfig`, `InMemoryNotifier`, `inmemoryFactories` |
| **`@kb-labs/core-platform/adapters/contract`** | `core/platform/src/adapters/` | `L0` (safe in `core/*` & `adapters/*`) | `runDocumentDatabaseContract`, `runKVStoreContract` (conformance runners for any adapter implementation) |
| **`@kb-labs/shared-testing`** | `shared/testing/src/index.ts` | Depends only on `core-platform` (forbidden in `core/*`) | `mockLLM`, `mockCache`, `mockStorage`, `mockLogger`, `noopLogger`, `NoOpLogger`, `mockServiceTransport`, `MockEmbeddings`, `FaultInjectingCache`, `FaultInjectingEventBus`, `FaultInjectingStorage` |
| **`@kb-labs/shared-testing-platform`** | `shared/testing-platform/src/index.ts` | Depends on `core-runtime` | `setupTestPlatform`, `createTestContext`, `createMockPluginContextV3`, `createMockPlatformApi`, `createMockPluginAPI`, `createMockEnvironmentAPI`, `createMockWorkspaceAPI`, `createMockSnapshotAPI`, `createInfraApiMocks`, `createMockRuntime`, `createMockUI`, `createMockTrace`, `testCommand`, `InMemoryDocumentDatabase`, `InMemoryKVStore` (+ re-exports of pure mocks from `@kb-labs/shared-testing`) |
| **`@kb-labs/shared-tool-kit/testing`** | `shared/tool-kit/` | Tool-kit test helpers | `mockTool` (`MockToolInstance`) |
| **`@kb-labs/sdk/testing`** | `sdk/sdk/src/testing/index.ts` | **Canonical barrel for V3 plugins** | Re-exports pure mocks (`mockLLM`, `mockCache`, `mockStorage`, `mockLogger`), platform setup (`setupTestPlatform`, `createTestContext`, `testCommand`, `InMemoryDocumentDatabase`, `InMemoryKVStore`), `mockTool`, CLI helpers (`mockCLIInput`, `mockObject`, `createCapturedUI`, `createMockContext`), contract runners (`runDocumentDatabaseContract`, `runKVStoreContract`), `InMemoryEventBus`, `serialize`/`deserialize`, and `ActivityHost`/`ActivityService` helpers |
| **`@kb-labs/shared-testing-e2e`** (`& /cli`) | `shared/testing-e2e/src/index.ts` | Playwright-safe (no Vitest imports on root entry) | CLI (`/cli`): `mockCLIInput`, `mockObject`, `createCapturedUI`, `createMockContext`. SSE: `collectSseEvents`, `waitForSseEvent`, `expectSseTerminates`, `assertSseOrder`, `assertNoSseDuplicates`. WS: `withWs`, `expectWsMessage`, `expectWsClose`, `connectWs`, `closeAllTrackedSockets`. Infra: `KbDevController`, `DiagCollector`, `registerDiagSnapshotHook`, `HttpClient`, `readSse`, `registerAgent`, `registerHost`, `createIsolatedProjectRoot`, `makeTestNamespace`, `findWorkspaceRoot` |
| **`@kb-labs/e2e-shared`** | `e2e/shared/src/index.ts` | Playwright E2E shared helpers | `urls.ts` (`GATEWAY`, `REST`, `MARKETPLACE`, `REGISTRY`, `WORKFLOW`, `STATE`, `MCP`, `MIND`), `auth.ts` (`loginAdmin`, `registerAgent`, `issueToken`, `getAdminAccessToken`, `createHostEnrollmentToken`, `getAccessToken`, `unwrapGatewaySuccess`), `project-rest.ts`, `project-auth-setup.ts`, `strict-oauth-loopback.ts` (`startStrictOAuthMcpLoopbackServer`, `startFailingOAuthLoopbackServer`), `test-services.ts` (`withExternalServices`, rejects duplicate unnamed kinds and exposes `byName`), `studio-guards.ts` (`buildStudioMutationHeaders`, `trackPageErrors`, `assertDeadClickFeedback`), `reporter.ts`, `flaky-reporter.ts` |
| **`@kb-labs/testing-doubles`** | `shared/testing-doubles/src/index.ts` | Zero-runtime-dep TS client for `tools/kb-testservices` | `startTestServicesPool`, `createTestServicesFixture`, `withTestServices`, `resolveTestServicesBinary` (auto-rebuilds when missing/stale), `TestServicesClient`, `resolveLiveContractTarget`, `isLiveContractMode`, `isLiveContractRequired` |
| **`tools/kb-testservices`** | `tools/kb-testservices/` | Pure Go stdlib external-protocol pool (`kb.test-services/v1`) | Strict loopback doubles for `llm` (OpenAI + Anthropic/VibeProxy, SSE, tool calls, base64 embeddings), `github` (persisted entities, GraphQL `enablePullRequestAutoMerge` binding/enum checks, JWT exchange), `s3` (SigV4 HMAC-SHA256 + body SHA-256 for ordinary signed payloads), `telegram` (token redaction), `netproxy`; dynamic secret redaction and fail-closed `Verify()` |
| **`tools/kb-journey/internal/fixtures`** | `tools/kb-journey/internal/fixtures/` | Go Journey suites | `LoadContracts`, `WriteForeignRepo`, `WritePluginFixture`, `WriteProjectsRegistry`, `WriteReleaseIndexFixture`, `StripVolatileFields` |

---

## 2. Layer Rules (What May Import What)

- Inside `core/*`: **ONLY** `@kb-labs/core-platform/noop`, `@kb-labs/core-platform/inmemory`, and `@kb-labs/core-platform/adapters/contract`. Never import `@kb-labs/shared-testing*` or `@kb-labs/sdk`.
- Inside `plugins/*` and `adapters/*`: import **`@kb-labs/sdk/testing`** (keeps V3 plugins and adapters within the `@kb-labs/sdk`-only dependency boundary enforced by `kb-devkit check`).
- Inside `services/*`, `cli/*`: import `@kb-labs/shared-testing`, `@kb-labs/shared-testing-platform`, or `@kb-labs/testing-doubles` (and `@kb-labs/shared-testing-e2e/cli` for CLI UI capture; `KB_LIVE_CONTRACT=1` for live sandbox canary runs).
- Inside `e2e/*`: import **`@kb-labs/e2e-shared`** (incl. `test-services.js` / `withExternalServices`) and **`@kb-labs/shared-testing-e2e`**. Never import Vitest in Playwright specs.

---

## 3. The 2-Use Extraction Law (Actively Evolve Shared Packages)

Whenever you write or review tests and spot a helper appearing in **2 or more test files** (or a strict external protocol double that any future feature will reuse), **extract it into the owning shared testing package instead of copy-pasting**:

| Repeated helper type | Extract into |
|---|---|
| Honest in-memory adapter or contract conformance check | `@kb-labs/core-platform/inmemory` or `@kb-labs/core-platform/adapters/contract` |
| Pure programmable double or fault injector (e.g. `FaultInjectingKVStore`) | `@kb-labs/shared-testing` (+ re-export in `@kb-labs/shared-testing-platform` and `@kb-labs/sdk/testing`) |
| `PluginContextV3`, `createTestContext` preset, or handler runner | `@kb-labs/shared-testing-platform` (+ re-export in `@kb-labs/sdk/testing`) |
| SSE/WS stream assertion, isolated temp root, or daemon lifecycle harness | `@kb-labs/shared-testing-e2e` |
| Strict 3rd-party loopback server (OAuth, GitHub, S3, Telegram, LLM, netproxy) | `tools/kb-testservices` + `@kb-labs/testing-doubles` (or `@kb-labs/e2e-shared/strict-oauth-loopback.js` for OAuth) |
| CSRF header builder, Dead-Click UI guard, Studio auth helper | `@kb-labs/e2e-shared` |
| Go Journey repository/plugin/registry fixture | `tools/kb-journey/internal/fixtures` |

### Anti-patterns to refactor on sight
- Local `tests/helpers/in-memory-db.ts` duplicating `createInMemoryDocumentDatabase()` from `@kb-labs/sdk/testing`.
- Local `makeCtx()` casting `as unknown as PluginContextV3` instead of `createTestContext()`.
- Copy-pasted `mutationHeaders(page)` CSRF cookie builders inside individual `e2e/studio/` specs (use `buildStudioMutationHeaders` from `@kb-labs/e2e-shared/studio-guards.js`).
- Inline `http.createServer` stubs for GitHub/S3/Telegram/LLM/OAuth inside individual test files — move reusable 3rd-party protocol doubles into `tools/kb-testservices` + `@kb-labs/testing-doubles` (or `@kb-labs/e2e-shared/strict-oauth-loopback.js` for OAuth) so they enforce real wire protocols and never drift.

### Extraction checklist
1. Add clean, typed module with JSDoc matching the owning package's style.
2. Export from the package's `src/index.ts` and `package.json` `exports` map (plus `@kb-labs/sdk/testing` if plugin-facing).
3. Add a focused unit self-test covering its core contract (e.g., for strict protocol doubles, verify it **rejects** invalid requests like `http://` CIMD `client_id` or bad PKCE `code_verifier`).
4. Replace the duplicated call sites in the same change and run the package's tests.

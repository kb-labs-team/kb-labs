# Surface-by-Surface Protective Testing Recipes

Copyable, repository-accurate patterns for every code surface in KB Labs. Follow the layer rules and mock boundaries in [SKILL.md](../SKILL.md).

---

## 1. V3 Plugin CLI Command (No Mocks of Own Core or HTTP Client)

Run the real command handler against real plugin `core/` logic using `@kb-labs/sdk/testing` and honest in-memory / temp-FS state. Never `vi.mock('../../http-client.js')` or hand-roll `vi.mock('@kb-labs/sdk')` when `createTestContext` (`syncSingleton: true`) already wires `useConfig`, `useLLM`, `useCache`, and `useDocumentDatabase`.

```ts
// plugins/<id>/tests/cli/<command>.cli.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createCapturedUI,
  createInMemoryDocumentDatabase,
  createTestContext,
  mockCLIInput,
} from '@kb-labs/sdk/testing';
import type { CommandFailure } from '@kb-labs/sdk/contracts';
import myCommand from '../../src/cli/commands/my-command.js';

const tempRoots: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// case: S-XXX.1
describe('<command>', () => {
  it('persists state and emits structured --json output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kb-cli-test-'));
    tempRoots.push(root);
    const db = createInMemoryDocumentDatabase();
    const { ui, captured } = createCapturedUI();
    const { ctx, cleanup } = createTestContext({
      cwd: root,
      ui,
      platform: { documentDatabase: db },
    });
    cleanups.push(cleanup);

    const result = await myCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { name: 'alpha', json: true } }) as never,
    );

    expect(result.ok).toBe(true);
    expect(captured.json[0]).toMatchObject({ ok: true, result: { name: 'alpha' } });
    // Assert real persisted state mutation, not just mock calls:
    const stored = await db.find('items', { name: 'alpha' });
    expect(stored).toHaveLength(1);
  });

  // case: S-XXX.2
  it('returns typed CommandFailure with zero side effects on invalid input', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kb-cli-test-'));
    tempRoots.push(root);
    const db = createInMemoryDocumentDatabase();
    const { ui } = createCapturedUI();
    const { ctx, cleanup } = createTestContext({
      cwd: root,
      ui,
      platform: { documentDatabase: db },
    });
    cleanups.push(cleanup);

    const result = (await myCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { name: '', json: true } }) as never,
    )) as CommandFailure;

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    expect(await db.find('items', {})).toHaveLength(0);
  });
});
```

- **When a CLI command is a thin client over a running daemon** (e.g., `kb workflow ...`), test flag validation and error envelopes in unit tests without mocking the daemon's business logic, **and** cover the real end-to-end `./kb <cmd> --json` execution in `tools/kb-journey/suites/` or `e2e/<domain>/` against a live daemon.
- Always assert `result.ok` (handlers return `CommandResult`, not `exitCode`; runtime injects `exitCode` one layer above).

---

## 2. REST / Fastify API (`app.inject()` Against Real Core)

Wire the real Fastify route plugin to real domain services and real SQLite or `InMemoryDocumentDatabase`. Never mock the domain service beneath the HTTP route.

What every REST integration suite MUST assert:
1. Valid request → exact `200`/`201` status and response payload + persisted record check (`GET` or DB read).
2. Invalid input → exact `400`/`422` + `ErrorEnvelope` (`{ ok: false, error: { code } }`), zero side effects.
3. Unauthenticated / insufficient permission → exact `401` / `403` (`KB_AUTH_FORBIDDEN`).
4. Conflict / terminal state transition → exact `409`.
5. Cross-`(tenantId, projectId)` isolation → tenant/project B receives `404` or `403` and cannot mutate or read tenant/project A's data.

```ts
// services/<service>/src/api/__tests__/<route>.integration.test.ts
const unauthRes = await app.inject({ method: 'POST', url: '/api/v1/items', payload: { name: 'x' } });
expect(unauthRes.statusCode).toBe(401);
expect(unauthRes.json()).toMatchObject({ ok: false, error: { code: expect.any(String) } });

const crossTenantRes = await app.inject({
  method: 'GET',
  url: `/api/v1/items/${tenantAItemId}`,
  headers: tenantBHeaders,
});
expect(crossTenantRes.statusCode).toBe(404);
```

---

## 3. SSE & WebSocket Streams (`e2e/<domain>/`)

Run against a real running daemon using `@kb-labs/shared-testing-e2e` — zero `routeWebSocket` or `page.route` mocks.

```ts
import { test, expect } from '@playwright/test';
import {
  collectSseEvents,
  assertSseOrder,
  assertNoSseDuplicates,
  expectSseTerminates,
  withWs,
  expectWsMessage,
} from '@kb-labs/shared-testing-e2e';

test('SSE snapshot precedes terminal event and closes cleanly @S-XXX.1', async ({ request }) => {
  const runId = await startRealRun(request);
  const events = await collectSseEvents(`${WORKFLOW}/api/v1/runs/${runId}/events`, {
    untilEvent: 'run.finished',
    timeoutMs: 30_000,
  });

  expect(events[0]?.event).toBe('run.snapshot');
  assertSseOrder(events, ['run.snapshot', 'run.finished']);
  assertNoSseDuplicates(events);
  await expectSseTerminates(`${WORKFLOW}/api/v1/runs/${runId}/events`, { timeoutMs: 3_000 });
});

test('WS log subscription streams real messages @S-XXX.2', async () => {
  await withWs(`${GATEWAY_WS}/api/v1/ws/logs/${jobId}`, async (ws) => {
    ws.send({ type: 'subscribe', jobId, level: 'info' });
    const msg = await expectWsMessage<{ type: string; level: string; message: string }>(
      ws,
      (m) => m.type === 'log',
      { timeoutMs: 10_000 },
    );
    expect(msg.level).toBe('info');
    expect(msg.message.length).toBeGreaterThan(0);
  });
});
```

---

## 4. Core Packages (`core/*`) and Adapters (`adapters/*`)

### `core/*` (Layers L0/L1 — NO `@kb-labs/shared-testing*` or `@kb-labs/sdk`!)
- Import **only** `@kb-labs/core-platform/noop` (`NoOpLogger`, `noopFactories`) and `@kb-labs/core-platform/inmemory` (`InMemoryCache`, `InMemoryStorage`, `InMemoryEventBus`, `InMemoryDocumentDatabase`, `InMemoryKVStore`), plus `mkdtempSync` / real Unix sockets where IPC or FS is under test.

```ts
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryCache, InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
```

### `adapters/*` (Behavioral Conformance Suites)
- Execute the shared contract suites from `@kb-labs/core-platform/adapters/contract` (also re-exported from `@kb-labs/sdk/testing`) against a **real** adapter instance backed by SQLite, temp directory, or engine:

```ts
import { runDocumentDatabaseContract, runKVStoreContract } from '@kb-labs/core-platform/adapters/contract';

runDocumentDatabaseContract({
  name: 'sqlite',
  createInstance: async () => new SqliteDocumentDatabase({ filename: join(tempDir, 'test.sqlite') }),
});
```

- Add targeted fault-injection tests (`FaultInjectingStorage`, `FaultInjectingCache`, `FaultInjectingEventBus` from `@kb-labs/shared-testing`) to confirm adapters propagate real errors without swallowing or corrupting state.

---

## 5. Workflows, Crons & Background Jobs

Every workflow/job suite should verify:
1. **Idempotency:** Executing the same job/trigger twice with identical inputs/idempotency key produces one logical effect, not duplicates.
2. **Cancellation & cleanup:** Firing `AbortController.abort()` terminates work promptly and leaves zero leaked locks/timers/temp files.
3. **Deterministic synchronization:** Use explicit deferred promises/latches and fake timers (`vi.useFakeTimers()`) instead of `await new Promise((r) => setTimeout(r, 500))`.
4. **Partial failure / retry:** Inject one transient failure via `FaultInjectingCache` / `FaultInjectingStorage` and assert retry recovery or clean failed state.

---

## 6. Studio & Federated Plugin UI (Strict Two-Layer Split)

### Layer A — Vitest + React Testing Library (Isolated States)
Use `<pkg>/src/**/__tests__/*.test.tsx` or `plugins/<id>/tests/studio/*.test.tsx` for **loading skeletons, empty states, `500` error banners, redacted config fields, EN/RU copy, keyboard handling, and RBAC-hidden controls**. Inject mocked data-source props via `DataSourcesContext.Provider` — **never** use `page.route()` in Playwright for these states.

```tsx
/** @vitest-environment jsdom */
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { PlatformOverviewPage } from '../platform-overview-page';

it('renders error alert when platform config fails to load after retries', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <DataSourcesContext.Provider value={{ platform: { getConfig: () => Promise.reject(new Error('500')) } } as never}>
        <MemoryRouter initialEntries={['/admin/platform/configuration']}>
          <Routes>
            <Route path="/admin/platform/:tab" element={<PlatformOverviewPage />} />
          </Routes>
        </MemoryRouter>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
  // usePlatformConfig configures retry: 2 with retryDelay: 1_000ms.
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Failed to load'), { timeout: 4_000 });
});
```

### Layer B — Unmocked Playwright E2E (`e2e/studio/scenarios/`)
Use **zero** mocks of KB Labs APIs. Reuse `@kb-labs/e2e-shared/studio-guards.js` and `@kb-labs/e2e-shared/strict-oauth-loopback.js`:

```ts
import { test, expect } from '@playwright/test';
import { startStrictOAuthMcpLoopbackServer, startFailingOAuthLoopbackServer } from '@kb-labs/e2e-shared/strict-oauth-loopback.js';
import { assertDeadClickFeedback, buildStudioMutationHeaders, trackPageErrors } from '@kb-labs/e2e-shared/studio-guards.js';

test('clicking Authorize runs real DCR + PKCE S256 round-trip @S-437.1', async ({ page }) => {
  const errors = trackPageErrors(page);
  const oauthServer = await startStrictOAuthMcpLoopbackServer();
  try {
    // Seed config with page.request + buildStudioMutationHeaders(page, GATEWAY)
    // Click the ACTUAL Authorize button (NO page.evaluate(fetch) bypass!)
    await page.getByRole('button', { name: /Authorize/i }).click();
    await expect(page).toHaveURL(/oauth=connected/);
    expect(oauthServer.wasDcrCalled()).toBe(true);
    errors.assertNone();
  } finally {
    await oauthServer.close();
  }
});

test('broken OAuth AS surfaces visible alert and toast (no dead click) @S-437.1', async ({ page }) => {
  const errors = trackPageErrors(page);
  const failingAs = await startFailingOAuthLoopbackServer({ status: 503 });
  try {
    await page.getByRole('button', { name: /Authorize/i }).click();
    await assertDeadClickFeedback(page);
    errors.assertNone();
  } finally {
    await failingAs.close();
  }
});
```

---

## 7. Go Tools & Canonical Journeys (`tools/*`, `tools/kb-journey/`)

- **Go unit/integration tests (`*_test.go`):** table-driven tests with `t.TempDir()`, real subprocess invocation where appropriate, asserting exit code, stdout/stderr, and filesystem state — zero silent `_ = err`.
- **Canonical Journeys (`tools/kb-journey/suites/**/*.journey.yaml`, `*_suite.go`):** build contract-derived fixtures using `tools/kb-journey/internal/fixtures` (`LoadContracts`, `WriteForeignRepo`, `WritePluginFixture`, `WriteProjectsRegistry`, `WriteReleaseIndexFixture`, `StripVolatileFields`), run real `./kb` binary and unmocked Studio specs, and emit `kb.qa-case-run/v3` evidence.
- Legacy Python `e2e/journey/` is **frozen** — never add new tests or fixtures there.

---

## 8. External 3rd-Party Protocol Doubles (`tools/kb-testservices` + `KB_LIVE_CONTRACT=1`)

Use the shared Go pool `tools/kb-testservices` (`llm`, `github`, `s3`, `telegram`, `netproxy`) via **`@kb-labs/sdk/testing`** for adapter/plugin integration tests (boundary rules forbid direct `@kb-labs/testing-doubles` imports inside `adapters/*` and `plugins/*`), `@kb-labs/testing-doubles` inside `services/*`, and `withExternalServices` from `@kb-labs/e2e-shared/test-services.js` in Playwright. Parameterize the same positive/auth contract assertions with `resolveLiveContractTarget` so default PR runs hit `kb-testservices` and nightly runs (`.github/workflows/nightly-live-provider-contracts.yml`) hit real sandbox providers with `KB_LIVE_CONTRACT=1`:

```ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestServicesFixture,
  resolveLiveContractTarget,
  type InstanceInfo,
  type TestServicesFixture,
} from '@kb-labs/sdk/testing';

const liveTarget = resolveLiveContractTarget('openai', ['KB_LIVE_OPENAI_API_KEY'] as const);
const isLive = liveTarget.mode === 'live';

describe.skipIf(liveTarget.mode === 'skip')('Provider protocol contract', () => {
  let fixture: TestServicesFixture | undefined;
  let instance: InstanceInfo | undefined;
  let baseURL: string;
  let apiKey: string;

  beforeAll(async () => {
    if (liveTarget.mode === 'live') {
      baseURL = process.env.KB_LIVE_OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
      apiKey = liveTarget.env.KB_LIVE_OPENAI_API_KEY;
      return;
    }
    fixture = await createTestServicesFixture();
    instance = await fixture.acquire({ kind: 'llm', name: 'openai-contract' });
    baseURL = `${instance.url}/v1`;
    apiKey = instance.env.OPENAI_API_KEY!;
  });

  afterAll(async () => {
    // Delete any live sandbox resources created with a unique per-run prefix, surfacing sanitized errors.
    await fixture?.dispose();
  });

  it('completes a request and rejects bad credentials with 401', async () => {
    // Shared positive + 401 assertions (compare tokens with `expect(a === b).toBe(true)` to avoid leaking secrets in diffs).
    expect(baseURL).toBeTruthy();
    expect(Boolean(apiKey)).toBe(true);
  });

  it.skipIf(isLive)('recovers from one-shot injected 429 fault', async () => {
    await fixture!.pool.client.setFaults(instance!.id, [
      { name: 'rl-once', method: 'POST', status: 429, once: true, body: '{}' },
    ]);
    // Assert 429 handling + retry recovery against the double only.
  });
});
```

- Run live mode fail-closed in CI with `KB_LIVE_CONTRACT=1 KB_LIVE_CONTRACT_REQUIRED=1`.
- **Drift-ratchet rule:** whenever a nightly live run or production bug exposes protocol drift, add a regression case to `tools/kb-testservices` first so the double stays faithful.

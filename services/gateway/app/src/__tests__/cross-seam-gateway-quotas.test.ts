import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FEMTO_PER_NANO,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  type ILLM,
  type IStorage,
  type IVectorStore,
  type QuotaBalanceRecord,
  type QuotaPolicyRecord,
} from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { SqliteDocumentDatabase, SqliteKVStore } from '@kb-labs/adapters-sqlite';
import type {
  IPolicyDecisionPoint,
  PlatformAppRecord,
  PlatformAppsStore,
} from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { registerLLMGatewayRoutes } from '../llm/routes.js';
import { registerPlatformRoutes } from '../platform/routes.js';
import { registerQuotaRoutes } from '../quotas/routes.js';

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);
const logger = new NoOpLogger();

const mockStorageData = new Map<string, Buffer>();
const mockStorage: IStorage = {
  async read(p) {
    return mockStorageData.get(p) ?? null;
  },
  async write(p, c) {
    mockStorageData.set(p, Buffer.isBuffer(c) ? c : Buffer.from(c));
  },
  async writeIfNotExists(p, c) {
    if (mockStorageData.has(p)) {
      return false;
    }
    mockStorageData.set(p, Buffer.isBuffer(c) ? c : Buffer.from(c));
    return true;
  },
  async delete(p) {
    mockStorageData.delete(p);
  },
  async exists(p) {
    return mockStorageData.has(p);
  },
  async list(prefix) {
    return [...mockStorageData.keys()].filter((k) => k.startsWith(prefix));
  },
  async stat(p) {
    const b = mockStorageData.get(p);
    return b ? { path: p, size: b.length, lastModified: '2027-01-15T00:00:00.000Z' } : null;
  },
};

const mockLlm: ILLM & { model?: string } = {
  model: 'gpt-4o-mini',
  complete: vi.fn(),
  stream: vi.fn(),
};
const mockVectorStore: IVectorStore = {
  search: vi.fn(async () => []),
  upsert: vi.fn(async () => {}),
  delete: vi.fn(async () => {}),
  count: vi.fn(async () => 0),
};
const mockCache = new InMemoryCache();
const mockEventBus = {
  publish: vi.fn(async () => {}),
  subscribe: vi.fn(() => () => {}),
};

let activeDocs: SqliteDocumentDatabase;
let activeKv: SqliteKVStore;

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get llm() {
      return mockLlm;
    },
    get logger() {
      return new NoOpLogger();
    },
    get storage() {
      return mockStorage;
    },
    get vectorStore() {
      return mockVectorStore;
    },
    get cache() {
      return mockCache;
    },
    get eventBus() {
      return mockEventBus;
    },
    get documentDatabase() {
      return activeDocs;
    },
    get kvStore() {
      return activeKv;
    },
  },
}));

function makePdp(allow: (userId: string, permission: string, projectId?: string) => boolean): IPolicyDecisionPoint {
  return {
    check: async (subject, permission, resource, ctx) => {
      const projectId =
        (ctx as { projectId?: string } | undefined)?.projectId ??
        (resource?.type === 'project' ? resource.id : undefined);
      const ok = allow(subject.userId, permission, projectId);
      return { allow: ok, reason: ok ? 'allowed' : 'denied' };
    },
    enumeratePermissions: async () => [],
  };
}

describe('Cross-seam Gateway quotas (real SQLite + Fastify + PlatformApp)', () => {
  let tmpDir: string;
  let engine: QuotaGovernanceEngine;
  let appRecord: PlatformAppRecord;
  let appsStore: PlatformAppsStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kb-gw-quotas-'));
    const docFile = join(tmpDir, 'docs.sqlite');
    const kvFile = join(tmpDir, 'kv.sqlite');
    activeDocs = new SqliteDocumentDatabase({ filename: docFile, ttlSweepIntervalMs: 0 });
    activeKv = new SqliteKVStore({ filename: kvFile });
    engine = new QuotaGovernanceEngine({
      docs: activeDocs,
      kv: activeKv,
      logger,
      now: () => NOW_MS,
    });
    mockStorageData.clear();
    vi.clearAllMocks();
    (mockLlm.complete as ReturnType<typeof vi.fn>).mockResolvedValue({
      content: 'ok',
      model: 'gpt-4o-mini',
      costUsd: 0.001,
      usage: { promptTokens: 10, completionTokens: 5 },
    });

    appRecord = {
      appId: 'app-ci-bot',
      name: 'ci-deploy-bot',
      tenantId: 'ten-acme',
      projectId: 'prj-alpha',
      createdBy: 'admin-1',
      createdAt: NOW_MS,
      manifestPermissions: {
        platform: {
          llm: true,
          storage: true,
          vectorStore: true,
          cache: true,
          events: true,
          database: {
            document: { owns: ['items'], ddl: { ownCollections: true } },
            kvStore: {},
          },
        },
      },
    } as unknown as PlatformAppRecord;

    appsStore = {
      findActiveById: vi.fn(async (id: string, tenantId: string) =>
        id === appRecord.appId && tenantId === appRecord.tenantId ? appRecord : null,
      ),
    } as unknown as PlatformAppsStore;
  });

  afterEach(async () => {
    await activeDocs.close().catch(() => {});
    await activeKv.close().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces PlatformApp llm.rpm (2 rpm), llm.max_tokens_per_request, and rejects forged x-kb-project-id', async () => {
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: 'prj-alpha',
      scopeType: 'app',
      scopeId: 'app-ci-bot',
      resource: 'llm',
      metric: 'llm.rpm',
      window: 'minute',
      mode: 'hard',
      limitCanonical: '2',
      nowMs: NOW_MS,
    });
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: 'prj-alpha',
      scopeType: 'app',
      scopeId: 'app-ci-bot',
      resource: 'llm',
      metric: 'llm.max_tokens_per_request',
      window: 'per_call',
      mode: 'hard',
      limitCanonical: '300',
      nowMs: NOW_MS,
    });

    const app = Fastify({ logger: false });
    const appAuth: AuthContext = {
      type: 'machine',
      source: 'platform-app',
      appId: 'app-ci-bot',
      userId: 'app-ci-bot',
      namespaceId: 'ten-acme',
      projectId: 'prj-alpha',
      tier: 'free',
      permissions: ['*'],
    };
    app.addHook('onRequest', async (request) => {
      request.authContext = appAuth;
    });
    registerLLMGatewayRoutes(app, logger, {
      authEnabled: true,
      quotaEngine: engine,
      platformApps: appsStore,
      installationId: 'inst-1',
      now: () => NOW_MS,
    });
    registerPlatformRoutes(app, logger, {
      authEnabled: true,
      quotaEngine: engine,
      platformApps: appsStore,
      installationId: 'inst-1',
      now: () => NOW_MS,
    });
    await app.ready();

    // Forged project header -> 403
    const forged = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { 'x-kb-project-id': 'prj-other' },
      payload: { model: 'small', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(forged.statusCode).toBe(403);

    // Oversized max_tokens -> 429 KB_QUOTA_EXCEEDED with 0 upstream calls
    const oversized = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: { model: 'small', max_tokens: 500, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(oversized.statusCode).toBe(429);
    expect(oversized.json().error.code).toBe('KB_QUOTA_EXCEEDED');
    expect(mockLlm.complete).not.toHaveBeenCalled();

    // 1st call via /api/v1/llm/chat/completions -> 200
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: { model: 'small', max_tokens: 32, messages: [{ role: 'user', content: 'one' }] },
    });
    expect(r1.statusCode).toBe(200);

    // 2nd call via /platform/v1/llm/complete -> 200
    const r2 = await app.inject({
      method: 'POST',
      url: '/platform/v1/llm/complete',
      payload: { args: ['two', { maxTokens: 32 }] },
    });
    expect(r2.statusCode).toBe(200);

    // 3rd call (shared 2 rpm app pool across BOTH endpoints!) -> 429
    const r3 = await app.inject({
      method: 'POST',
      url: '/platform/v1/llm/complete',
      payload: { args: ['three', { maxTokens: 32 }] },
    });
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error.code).toBe('KB_QUOTA_EXCEEDED');
    expect(mockLlm.complete).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('governs storage gauge, vectorStore, cache, eventBus, documentDatabase & kvStore on /platform/v1/*', async () => {
    const seed = async (
      resource: Parameters<typeof engine.upsertPolicy>[0]['resource'],
      metric: Parameters<typeof engine.upsertPolicy>[0]['metric'],
      window: Parameters<typeof engine.upsertPolicy>[0]['window'],
      limitCanonical: string,
    ) => {
      await engine.upsertPolicy({
        installationId: 'inst-1',
        tenantId: 'ten-acme',
        projectId: 'prj-alpha',
        scopeType: 'app',
        scopeId: 'app-ci-bot',
        resource,
        metric,
        window,
        mode: 'hard',
        limitCanonical,
        nowMs: NOW_MS,
      });
    };
    await seed('storage', 'storage.stored_bytes', 'gauge', '5');
    await seed('vectorStore', 'vectorStore.max_upsert_batch', 'per_call', '1');
    await seed('cache', 'cache.max_value_bytes', 'per_call', '8');
    await seed('eventBus', 'eventBus.max_payload_bytes', 'per_call', '12');
    await seed('documentDatabase', 'documentDatabase.max_doc_bytes', 'per_call', '20');
    await seed('kvStore', 'kvStore.max_value_bytes', 'per_call', '10');

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'machine',
        source: 'platform-app',
        appId: 'app-ci-bot',
        userId: 'app-ci-bot',
        namespaceId: 'ten-acme',
        projectId: 'prj-alpha',
        tier: 'free',
        permissions: ['*'],
      };
    });
    registerPlatformRoutes(app, logger, {
      authEnabled: true,
      quotaEngine: engine,
      platformApps: appsStore,
      installationId: 'inst-1',
      now: () => NOW_MS,
    });
    await app.ready();

    // Storage gauge: 5 B ok -> overwrite 5 B ok -> new 1 B -> 429 -> delete -> 5 B ok
    expect((await app.inject({ method: 'POST', url: '/platform/v1/storage/write', payload: { args: ['a.txt', '12345'] } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/platform/v1/storage/write', payload: { args: ['a.txt', 'abcde'] } })).statusCode).toBe(200);
    const overStor = await app.inject({ method: 'POST', url: '/platform/v1/storage/write', payload: { args: ['b.txt', 'x'] } });
    expect(overStor.statusCode).toBe(429);
    expect(overStor.json().error.code).toBe('KB_QUOTA_EXCEEDED');
    expect((await app.inject({ method: 'POST', url: '/platform/v1/storage/delete', payload: { args: ['a.txt'] } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/platform/v1/storage/write', payload: { args: ['c.txt', '12345'] } })).statusCode).toBe(200);

    // Non-LLM per_call limits return 429 (NOT 502!)
    expect((await app.inject({ method: 'POST', url: '/platform/v1/vectorStore/upsert', payload: { args: [[{ id: '1', values: [1] }, { id: '2', values: [2] }]] } })).statusCode).toBe(429);
    expect((await app.inject({ method: 'POST', url: '/platform/v1/cache/set', payload: { args: ['k', '01234567890'] } })).statusCode).toBe(429);
    expect((await app.inject({ method: 'POST', url: '/platform/v1/eventBus/publish', payload: { args: ['demo.x', { msg: 'too-large-payload' }] } })).statusCode).toBe(429);
    expect((await app.inject({ method: 'POST', url: '/platform/v1/documentDatabase/insertOne', payload: { args: ['items', { body: 'exceeds-twenty-bytes-value' }] } })).statusCode).toBe(429);
    expect((await app.inject({ method: 'POST', url: '/platform/v1/kvStore/set', payload: { args: ['k', 'exceeds-ten-bytes'] } })).statusCode).toBe(429);

    await app.close();
  });

  it('enforces local personal guardrail in local mode (authEnabled: false) and allows unlimited fast-path when unset', async () => {
    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'user',
        source: 'local-studio',
        userId: 'local-op',
        namespaceId: 'local',
        tier: 'free',
        permissions: ['*'],
      };
    });
    registerLLMGatewayRoutes(app, logger, {
      authEnabled: false,
      quotaEngine: engine,
      installationId: 'inst-1',
      now: () => NOW_MS,
    });
    await app.ready();

    // No policies -> 200 unlimited
    const r0 = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: { model: 'small', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r0.statusCode).toBe(200);

    // Add $0 hard personal guardrail -> 429 KB_QUOTA_EXCEEDED
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: '_all',
      projectId: '_all',
      scopeType: 'installation',
      scopeId: '_all',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '0',
      nowMs: NOW_MS,
    });
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: { model: 'small', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('KB_QUOTA_EXCEEDED');
    await app.close();
  });

  it('preset preview reports active boost effective limit as update and apply resets it to exact $250', async () => {
    await engine.applyPreset({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      presetId: 'balanced-team',
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });
    const tenantPolicy = (
      await activeDocs.find<QuotaPolicyRecord>(
        'quota_policies',
        { tenantId: 'ten-acme', scopeType: 'tenant', metric: 'ai.cost_nano_usd' },
      )
    )[0]!;
    await engine.grantBoost({
      policyId: tenantPolicy.policyId,
      deltaCanonical: '62500000000', // +$62.50 -> $312.50 effective
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'admin-1',
        namespaceId: 'ten-acme',
        tier: 'pro',
        permissions: ['*'],
      };
    });
    registerQuotaRoutes(app, {
      docs: activeDocs,
      kv: activeKv,
      logger,
      pdp: makePdp(() => true),
      installationId: 'inst-1',
      now: () => NOW_MS,
      quotaEngine: engine,
      authEnabled: true,
    });
    await app.ready();

    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas/presets/balanced-team/preview',
      headers: { origin: 'http://localhost', cookie: 'kb_csrf=tok', 'x-csrf-token': 'tok' },
      payload: {},
    });
    expect(previewRes.statusCode).toBe(200);
    const tenantDiff = previewRes
      .json()
      .data.diff.find((d: { after: { scopeType: string; metric: string } }) => d.after.scopeType === 'tenant' && d.after.metric === 'ai.cost_nano_usd');
    expect(tenantDiff.action).toBe('update');
    expect(tenantDiff.before.limitCanonical).toBe('312500000000');
    expect(tenantDiff.after.limitCanonical).toBe('250000000000');

    const applyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas/presets/balanced-team',
      headers: { origin: 'http://localhost', cookie: 'kb_csrf=tok', 'x-csrf-token': 'tok' },
      payload: {},
    });
    expect(applyRes.statusCode).toBe(200);

    const afterPolicy = (
      await activeDocs.find<QuotaPolicyRecord>(
        'quota_policies',
        { policyId: tenantPolicy.policyId },
      )
    )[0]!;
    expect(afterPolicy.boost).toBeUndefined();
    expect(afterPolicy.limitCanonical).toBe('250000000000');

    // Regression: reconcile endpoints must serialize gauge BigInt fields as strings (not 500 TypeError).
    await engine.applyGaugeObjectWrite({
      billing: {
        installationId: 'inst-1',
        mode: 'secured',
        tenantId: 'ten-acme',
        projectId: 'prj-reconcile',
        subjectKind: 'user',
        subjectId: 'admin-1',
        credentialKind: 'browser-session',
        credentialId: 'cred-1',
        executingPluginId: 'storage',
        executionId: 'exec-rec',
        operationId: 'op-rec',
        fundingClass: 'caller',
        settlementOwner: true,
      },
      resource: 'storage',
      metric: 'storage.stored_bytes',
      objectKey: 'reconcile-probe.txt',
      newSizeCanonical: 123n,
      nowMs: NOW_MS,
    });
    const recRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas/reconcile',
      headers: { origin: 'http://localhost', cookie: 'kb_csrf=tok', 'x-csrf-token': 'tok' },
      payload: {},
    });
    expect(recRes.statusCode).toBe(200);
    const recBody = recRes.json();
    expect(recBody.ok).toBe(true);
    expect(Array.isArray(recBody.data.gauges.reconciled)).toBe(true);
    expect(recBody.data.gauges.reconciled.length).toBeGreaterThan(0);
    expect(recBody.data.gauges.reconciled[0].actualCanonical).toBe('123');
    expect(recBody.data.gauges.reconciled[0].previousCanonical).toBe('123');
    expect(recBody.data.gauges.reconciled[0].deltaCanonical).toBe('0');

    // Regression: user_default balance view reflects peak non-overridden concrete user spend.
    const adminReserve = await engine.admitAndReserve({
      billing: {
        installationId: 'inst-1',
        mode: 'secured',
        tenantId: 'ten-acme',
        projectId: 'prj-reconcile',
        subjectKind: 'user',
        subjectId: 'user-default-spender',
        credentialKind: 'browser-session',
        credentialId: 'cred-1',
        executingPluginId: 'llm',
        executionId: 'exec-ud',
        operationId: 'op-ud',
        fundingClass: 'caller',
        settlementOwner: true,
      },
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 2_500_000_000n * FEMTO_PER_NANO, // $2.50
      pricingRevision: 'test',
      model: 'gpt-6-luna',
      isPriced: true,
      nowMs: NOW_MS,
    });
    expect(adminReserve.reservation).toBeTruthy();
    const dispatched = await engine.authorizeDispatchAttempt({
      reservationId: adminReserve.reservation!.reservationId,
      expectedOwnerEpoch: adminReserve.reservation!.ownerEpoch,
      nowMs: NOW_MS,
    });
    expect(dispatched.state).toBe('dispatched');
    const settled = await engine.settleReservation({
      reservationId: dispatched.reservationId,
      expectedState: 'dispatched',
      expectedOwnerEpoch: dispatched.ownerEpoch,
      expectedAttemptEpoch: dispatched.activeAttemptEpoch,
      settledFemto: 1_250_000_000n * FEMTO_PER_NANO, // $1.25
      usageStatus: 'verified',
      nowMs: NOW_MS,
    });
    expect(settled.status).toBe('settled');
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/quotas',
      headers: { cookie: 'kb_csrf=tok' },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    const userDefaultPolicy = listBody.data.policies.find(
      (p: { scopeType: string; metric: string }) =>
        p.scopeType === 'user_default' && p.metric === 'ai.cost_nano_usd',
    );
    expect(userDefaultPolicy).toBeTruthy();
    const userDefaultBal = listBody.data.balances.find(
      (b: { policyId: string }) => b.policyId === userDefaultPolicy.policyId,
    );
    expect(userDefaultBal?.settledNano).toBe('1250000000');
    await app.close();
  });

  it('preserves exact financial conservation under 20-way parallel reservation race on real SQLite', async () => {
    const limitNano = 5_000_000_000n; // $5.00
    const holdFemto = 1_000_000_000n * FEMTO_PER_NANO; // $1.00

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: limitNano.toString(),
      nowMs: NOW_MS,
    });

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        engine.admitAndReserve({
          billing: {
            installationId: 'inst-1',
            mode: 'secured',
            tenantId: 'ten-acme',
            projectId: 'prj-alpha',
            subjectKind: 'user',
            subjectId: 'user-1',
            credentialKind: 'session',
            credentialId: 'cred-1',
            executingPluginId: 'agents',
            executionId: 'exec-1',
            operationId: `sqlite-race-${i}`,
            fundingClass: 'caller',
            settlementOwner: true,
          },
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          requestedHoldFemto: holdFemto,
          pricingRevision: 'p1',
          nowMs: NOW_MS,
        }),
      ),
    );

    const admitted = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(admitted).toHaveLength(5);
    expect(rejected).toHaveLength(15);
    for (const rej of rejected) {
      expect(isQuotaExceededError(rej.status === 'rejected' ? rej.reason : undefined)).toBe(true);
    }

    const balances = await activeDocs.find<QuotaBalanceRecord>(
      'quota_balances',
      { tenantId: 'ten-acme', metric: 'ai.cost_nano_usd' },
    );
    expect(balances).toHaveLength(1);
    expect(BigInt(balances[0]!.heldFemto)).toBe(5n * holdFemto);
    expect(BigInt(balances[0]!.settledNano)).toBe(0n);
  });
});

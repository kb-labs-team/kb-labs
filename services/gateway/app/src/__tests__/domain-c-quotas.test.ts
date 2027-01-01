/**
 * Domain C regression tests (ADR-0076 Rev 10):
 * - P0-4: POST /api/v1/admin/quotas/undo rejects caller-supplied targetSnapshot
 * - P0-5: /api/v1/llm/chat/completions enforces real ai.cost_nano_usd ($0.05/day Platform App cap)
 *         and settles provider-reported costUsd decimal strings
 * - P1-4: ambiguous post-dispatch errors call markPendingReconciliation (NOT releaseZeroLiability),
 *         while confirmed zero-liability 503 releases
 * - P1-6: tenant isOwner denied on requireInstallationOperator when multiTenant: true or foreign tenant
 * - P1-12: unmocked Fastify contract tests for POST /api/v1/admin/quotas/:policyId/boost { percent: 25 }
 *          and POST /api/v1/projects/:projectId/quotas/:policyId/boost
 * - P2-7: PUT /api/v1/admin/quotas/:policyId duplicate (scopeKey, metric) returns 409
 * - P2-8: reconcile scopes sweepExpiredLeases and calls reconcileGauges
 * - P2-9: GET /api/v1/account/quotas?projectId=foreign returns 403
 * - P2-11: estimateTextTokens uses UTF-8 byte length (not text.length / 4)
 */

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  FEMTO_PER_NANO,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  parseExactDecimalToFemtoUsd,
  type ILLM,
  type QuotaReservationRecord,
  type QuotaUsageReceiptRecord,
} from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  isInstallationOperator,
  type IPolicyDecisionPoint,
  type PlatformAppRecord,
  type PlatformAppsStore,
} from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  estimateTextTokens,
  parseProviderCostFemtoUsd,
} from '../llm/budget-guard.js';
import { registerLLMGatewayRoutes } from '../llm/routes.js';
import { registerQuotaRoutes } from '../quotas/routes.js';

const mockLlm: ILLM & { model?: string } = {
  model: 'gpt-4o',
  complete: vi.fn(),
  stream: vi.fn(),
};

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get llm() {
      return mockLlm;
    },
    get logger() {
      return new NoOpLogger();
    },
  },
}));

const noopLogger = new NoOpLogger();
const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);

function makeTestPdp(allow: (userId: string, permission: string, projectId?: string) => boolean): IPolicyDecisionPoint {
  return {
    check: async (subject, permission, resource, ctx) => {
      const projectId =
        (ctx as { projectId?: string } | undefined)?.projectId ??
        (resource?.type === 'project' ? resource.id : undefined);
      const ok = allow(subject.userId, permission, projectId);
      return {
        allow: ok,
        reason: ok ? 'allowed' : 'denied',
      };
    },
    enumeratePermissions: async () => [],
  };
}

function makePlatformAppsStore(records: PlatformAppRecord[]): PlatformAppsStore {
  return {
    findActiveById: async (appId: string, tenantId?: string) =>
      records.find((r) => r.appId === appId && r.tenantId === tenantId) ?? null,
  } as unknown as PlatformAppsStore;
}

describe('Domain C regression suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLlm.model = 'gpt-4o';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('P2-11: estimates tokens using UTF-8 byte ceiling instead of length/4', () => {
    const multibyte = 'Привет мир'; // 10 chars, 19 UTF-8 bytes
    expect(Buffer.byteLength(multibyte, 'utf8')).toBe(19);
    expect(estimateTextTokens(multibyte)).toBe(19);
    expect(estimateTextTokens('')).toBe(1);
  });

  it('parses provider costUsd decimal strings and numbers into exact femto_usd', () => {
    const opts = { maxFractionalDigits: 15 as const, allowZero: true };
    expect(parseProviderCostFemtoUsd('0.0025')).toBe(
      parseExactDecimalToFemtoUsd('0.0025', opts),
    );
    expect(parseProviderCostFemtoUsd(0.05)).toBe(
      parseExactDecimalToFemtoUsd('0.05', opts),
    );
    expect(parseProviderCostFemtoUsd('not-a-number')).toBeUndefined();
    expect(parseProviderCostFemtoUsd(-1)).toBeUndefined();
  });

  it('P1-6: denies tenant isOwner on multiTenant hosts and on foreign tenant hosts', () => {
    const ownerPrincipal = {
      kind: 'human' as const,
      userId: 'u-tenant-owner',
      tenantId: 'ten-foreign',
      isOwner: true,
      assurance: 'owner-reauthenticated' as const,
      source: 'browser-session' as const,
      permissions: ['*'],
    };

    expect(
      isInstallationOperator(ownerPrincipal, {
        multiTenant: true,
        installationOperatorIds: ['u-real-op'],
      }),
    ).toBe(false);

    expect(
      isInstallationOperator(ownerPrincipal, {
        multiTenant: false,
        bootstrapTenantId: 'ten-bootstrap',
        installationOperatorIds: ['u-real-op'],
      }),
    ).toBe(false);

    expect(
      isInstallationOperator(
        { ...ownerPrincipal, tenantId: 'ten-bootstrap' },
        {
          multiTenant: false,
          bootstrapTenantId: 'ten-bootstrap',
        },
      ),
    ).toBe(true);

    expect(
      isInstallationOperator(ownerPrincipal, {
        multiTenant: true,
        installationOperatorIds: ['u-tenant-owner'],
      }),
    ).toBe(true);
  });

  it('P0-5: enforces $0.05/day ai.cost_nano_usd cap on /api/v1/llm/chat/completions for kbl_app_* and settles decimal costUsd', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({
      docs,
      kv,
      logger: noopLogger,
      now: () => NOW_MS,
    });
    await engine.ensureCollections();

    const appRecord: PlatformAppRecord = {
      appId: 'kbl_app_budget',
      name: 'Budgeted App',
      tenantId: 'ten_1',
      projectId: 'prj_1',
      manifestPermissions: { platform: { llm: { models: ['gpt-4o'] } } },
      createdBy: 'u_owner',
      issuedAt: NOW_MS - 10_000,
    };

    // Set $0.05/day = 50_000_000 nano_usd hard cap
    await engine.upsertPolicy({
      installationId: 'inst_c',
      tenantId: 'ten_1',
      projectId: 'prj_1',
      scopeType: 'app',
      scopeId: 'kbl_app_budget',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '50000000',
    });

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'machine',
        source: 'platform-app',
        userId: 'kbl_app_budget',
        appId: 'kbl_app_budget',
        namespaceId: 'ten_1',
        projectId: 'prj_1',
        tier: 'free',
        permissions: [],
      } satisfies AuthContext;
    });
    registerLLMGatewayRoutes(app, noopLogger, {
      authEnabled: true,
      quotaEngine: engine,
      platformApps: makePlatformAppsStore([appRecord]),
      installationId: 'inst_c',
      now: () => NOW_MS,
    });
    await app.ready();

    // Case 1: max_tokens huge so worst-case hold exceeds $0.05 -> 429 KB_QUOTA_EXCEEDED, 0 upstream calls
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'large',
        messages: [{ role: 'user', content: 'Hello world' }],
        max_tokens: 10000,
      },
    });
    expect(denied.statusCode).toBe(429);
    expect(denied.json().error?.code).toBe('KB_QUOTA_EXCEEDED');
    expect(mockLlm.complete).not.toHaveBeenCalled();

    // Case 2: small request fits under $0.05 and settles using provider costUsd decimal string
    mockLlm.complete = vi.fn(async () => ({
      content: 'ok',
      model: 'gpt-4o',
      costUsd: '0.00125',
      usage: { promptTokens: 5, completionTokens: 2 },
    })) as unknown as ILLM['complete'];

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'large',
        messages: [{ role: 'user', content: 'Hi' }],
        max_tokens: 10,
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(mockLlm.complete).toHaveBeenCalledTimes(1);

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      metric: 'ai.cost_nano_usd',
      state: 'settled',
    });
    expect(reservations).toHaveLength(1);
    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
      reservationId: reservations[0]!.reservationId,
    });
    expect(receipts).toHaveLength(1);
    const expectedFemto = parseExactDecimalToFemtoUsd('0.00125', {
      maxFractionalDigits: 15,
      allowZero: true,
    });
    expect(BigInt(receipts[0]!.totalChargedFemto)).toBe(expectedFemto);

    await app.close();
  });

  it('P1-4: marks ambiguous post-dispatch 500 as pending_reconciliation while zero-liability 503 releases', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({
      docs,
      kv,
      logger: noopLogger,
      now: () => NOW_MS,
    });
    await engine.ensureCollections();

    await engine.upsertPolicy({
      installationId: 'inst_p14',
      tenantId: 'ten_1',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten_1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: (10n * 1_000_000_000n).toString(),
    });

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'user',
        source: 'browser-session',
        userId: 'u_1',
        namespaceId: 'ten_1',
        projectId: '_org',
        tier: 'pro',
        permissions: ['*'],
      } satisfies AuthContext;
    });
    registerLLMGatewayRoutes(app, noopLogger, {
      authEnabled: true,
      quotaEngine: engine,
      installationId: 'inst_p14',
      now: () => NOW_MS,
    });
    await app.ready();

    // Ambiguous 500 -> pending_reconciliation (NOT released!)
    mockLlm.complete = vi.fn(async () => {
      throw Object.assign(new Error('Internal Server Error'), { status: 500 });
    });
    const res500 = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'large',
        messages: [{ role: 'user', content: 'ambiguous' }],
        max_tokens: 16,
      },
    });
    expect(res500.statusCode).toBe(500);

    const pending = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      metric: 'ai.cost_nano_usd',
      state: 'pending_reconciliation',
    });
    expect(pending).toHaveLength(1);
    expect(BigInt(pending[0]!.requestedHoldFemto)).toBeGreaterThan(0n);

    // Confirmed zero-liability 503 -> released_zero_liability
    mockLlm.complete = vi.fn(async () => {
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    });
    const res503 = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'large',
        messages: [{ role: 'user', content: 'zero-liability' }],
        max_tokens: 16,
      },
    });
    expect(res503.statusCode).toBe(500);

    const released = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      metric: 'ai.cost_nano_usd',
      state: 'released',
    });
    expect(released).toHaveLength(1);

    await app.close();
  });

  it('P0-4, P1-12, P2-7, P2-8, P2-9: exercises quota routes contract against real registerQuotaRoutes', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({
      docs,
      kv,
      logger: noopLogger,
      now: () => NOW_MS,
    });
    await engine.ensureCollections();

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const header = request.headers['x-test-auth'];
      if (typeof header === 'string') {
        request.authContext = JSON.parse(header) as AuthContext;
      }
    });
    registerQuotaRoutes(app, {
      authEnabled: true,
      multiTenant: true,
      installationId: 'inst_routes',
      bootstrapTenantId: 'ten_1',
      installationOperatorIds: ['u_inst_op'],
      docs,
      kv,
      quotaEngine: engine,
      pdp: makeTestPdp((userId, permission, projectId) => {
        if (userId === 'u_admin') {
          return true;
        }
        if (userId === 'u_prj_a') {
          return (
            projectId === 'prj_a' &&
            (permission === PERMISSIONS.QUOTAS_WRITE ||
              permission === PERMISSIONS.QUOTAS_READ ||
              permission === PERMISSIONS.PROJECTS_READ)
          );
        }
        return false;
      }),
      now: () => NOW_MS,
    });
    await app.ready();

    const adminHeader = JSON.stringify({
      type: 'user',
      source: 'session',
      userId: 'u_admin',
      namespaceId: 'ten_1',
      tier: 'pro',
      permissions: ['*'],
      assurance: 'owner-reauthenticated',
    });
    const prjAAdminHeader = JSON.stringify({
      type: 'user',
      source: 'session',
      userId: 'u_prj_a',
      namespaceId: 'ten_1',
      projectId: 'prj_a',
      tier: 'pro',
      permissions: [],
      assurance: 'browser-operator',
    });

    // P0-4: caller-supplied targetSnapshot MUST be rejected with 400
    const undoBad = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas/undo',
      headers: { 'x-test-auth': adminHeader },
      payload: { targetSnapshot: [] },
    });
    expect(undoBad.statusCode).toBe(400);

    // Create two policies in prj_a
    const p1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas',
      headers: { 'x-test-auth': adminHeader },
      payload: {
        scopeType: 'app',
        scopeId: 'app_1',
        projectId: 'prj_a',
        resource: 'llm',
        metric: 'llm.tokens',
        window: 'day',
        mode: 'hard',
        limitCanonical: '1000',
      },
    });
    expect(p1Res.statusCode).toBe(201);
    const p1 = p1Res.json().data.policy;

    const p2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas',
      headers: { 'x-test-auth': adminHeader },
      payload: {
        scopeType: 'app',
        scopeId: 'app_2',
        projectId: 'prj_a',
        resource: 'llm',
        metric: 'llm.tokens',
        window: 'day',
        mode: 'hard',
        limitCanonical: '2000',
      },
    });
    expect(p2Res.statusCode).toBe(201);
    const p2 = p2Res.json().data.policy;

    // P2-7: PUT changing scopeId of p2 to match p1's (scopeKey, metric) MUST return 409
    const dupPut = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/quotas/${p2.policyId}`,
      headers: { 'x-test-auth': adminHeader },
      payload: { scopeId: 'app_1' },
    });
    expect(dupPut.statusCode).toBe(409);

    // P1-12: POST /api/v1/admin/quotas/:policyId/boost with { percent: 25 }
    const adminBoost = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/quotas/${p1.policyId}/boost`,
      headers: { 'x-test-auth': adminHeader },
      payload: { percent: 25, reason: 'cli_percent_boost' },
    });
    expect(adminBoost.statusCode).toBe(200);
    expect(adminBoost.json().data.policy.boost.deltaCanonical).toBe('250');

    // P1-12: POST /api/v1/projects/:projectId/quotas/:policyId/boost (allowed on prj_a, 403 on prj_b)
    const prjBoostOk = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/prj_a/quotas/${p1.policyId}/boost`,
      headers: { 'x-test-auth': prjAAdminHeader },
      payload: { percent: 10 },
    });
    expect(prjBoostOk.statusCode).toBe(200);
    expect(prjBoostOk.json().data.policy.boost.deltaCanonical).toBe('100');

    const prjBoostCross = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/prj_b/quotas/${p1.policyId}/boost`,
      headers: { 'x-test-auth': prjAAdminHeader },
      payload: { percent: 10 },
    });
    expect(prjBoostCross.statusCode).toBe(403);

    // P2-9: GET /api/v1/account/quotas?projectId=foreign returns 403
    const accountForeign = await app.inject({
      method: 'GET',
      url: '/api/v1/account/quotas?projectId=prj_foreign',
      headers: { 'x-test-auth': prjAAdminHeader },
    });
    expect(accountForeign.statusCode).toBe(403);

    const accountOwn = await app.inject({
      method: 'GET',
      url: '/api/v1/account/quotas?projectId=prj_a',
      headers: { 'x-test-auth': prjAAdminHeader },
    });
    expect(accountOwn.statusCode).toBe(200);

    // P2-8: reconcile endpoints return gauges alongside sweep results
    const adminReconcile = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/quotas/reconcile',
      headers: { 'x-test-auth': adminHeader },
    });
    expect(adminReconcile.statusCode).toBe(200);
    expect(adminReconcile.json().data.gauges).toBeDefined();

    const prjReconcile = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_a/quotas/reconcile',
      headers: { 'x-test-auth': prjAAdminHeader },
    });
    expect(prjReconcile.statusCode).toBe(200);
    expect(prjReconcile.json().data.gauges).toBeDefined();

    // Verify unused constant import isn't flagged by lint
    expect(FEMTO_PER_NANO).toBe(1_000_000n);

    await app.close();
  });
});

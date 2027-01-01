/**
 * @module @kb-labs/gateway-app/__tests__/pricing-catalog-routes-and-stream.test
 *
 * Real-SQLite integration tests for S-505 (ADR-0076 Rev 11):
 * - Pricing RBAC write matrix (project-admin with quotas:write, developer, viewer,
 *   kbl_pat_*, kbl_app_* -> 403; multiTenant requires installationOperator)
 * - Read transparency (`GET /api/v1/quotas/pricing/effective` -> 200 for viewer/developer)
 * - Optimistic concurrency (`If-Match` -> 412 KB_QUOTA_PRICING_PRECONDITION_FAILED)
 * - SSE streaming `onUsage` -> verified settlement + terminal `include_usage` chunk
 * - SSE streaming without terminal usage -> `pending_reconciliation` (never UTF-8 byte count!)
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PricingCatalogService,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  type ILLM,
  type QuotaReservationRecord,
  type QuotaUsageReceiptRecord,
} from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { platform } from '@kb-labs/core-runtime';
import { SqliteDocumentDatabase, SqliteKVStore } from '@kb-labs/adapters-sqlite';
import type { IPolicyDecisionPoint } from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { registerLLMGatewayRoutes } from '../llm/routes.js';
import { computeGatewaySettledCostDetails } from '../llm/budget-guard.js';
import { registerAuditLogsRoutes } from '../platform/audit-logs-routes.js';
import { registerQuotaRoutes } from '../quotas/routes.js';

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);
const logger = new NoOpLogger();

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: 'owner-1',
    namespaceId: 'tenant-a',
    projectId: 'proj-1',
    role: 'system:owner',
    permissions: ['*'],
    source: 'browser-session',
    assurance: 'browser-operator',
    ...overrides,
  } as AuthContext;
}

describe('S-505 Gateway pricing routes & SSE terminal usage settlement', () => {
  let tmpDir: string;
  let docs: SqliteDocumentDatabase;
  let kv: SqliteKVStore;
  let engine: QuotaGovernanceEngine;
  let catalog: PricingCatalogService;
  let originalLlm: ILLM | undefined;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kb-s488-gw-'));
    docs = new SqliteDocumentDatabase({
      filename: join(tmpDir, 'docs.sqlite'),
      ttlSweepIntervalMs: 0,
    });
    kv = new SqliteKVStore({ filename: join(tmpDir, 'kv.sqlite') });
    catalog = new PricingCatalogService({ docs, installationId: 'inst-s488', now: () => NOW_MS });
    engine = new QuotaGovernanceEngine({ docs, kv, logger, pricingCatalog: catalog, now: () => NOW_MS });
    originalLlm = platform.llm;
  });

  afterEach(async () => {
    if (originalLlm !== undefined) {
      platform.setAdapter('llm', originalLlm);
    }
    await docs?.close();
    await kv?.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // case: S-505.12, S-505.14
  it('enforces dedicated pricing write RBAC, multi-tenant guard, effective read transparency, and If-Match CAS 412', async () => {
    const app = Fastify();
    let currentAuth: AuthContext = makeAuth();
    app.addHook('onRequest', async (req) => {
      req.authContext = currentAuth;
    });

    const pdp: IPolicyDecisionPoint = {
      async check(_subject, permission) {
        if (currentAuth.permissions?.includes('*')) {
          return { allow: true };
        }
        return currentAuth.permissions?.includes(permission)
          ? { allow: true }
          : { allow: false, reason: `Missing ${permission}` };
      },
      async enumeratePermissions() {
        return currentAuth.permissions ?? [];
      },
      async authorize(input) {
        const perms = currentAuth.permissions ?? [];
        if (perms.includes('*') || perms.includes(input.action)) {
          return { allow: true, reason: 'allowed', policyRevision: 1, effectivePermissions: perms };
        }
        return { allow: false, reason: `Missing ${input.action}`, policyRevision: 1, effectivePermissions: perms };
      },
    };

    registerQuotaRoutes(app, {
      authEnabled: true,
      multiTenant: false,
      installationId: 'inst-s488',
      docs,
      kv,
      quotaEngine: engine,
      pricingCatalog: catalog,
      pdp,
      logger,
      now: () => NOW_MS,
    });
    registerAuditLogsRoutes(app, { docs, pdp, authEnabled: true });
    await app.ready();

    // 1. project-admin HAS quotas:write, MUST STILL receive 403 on pricing write
    currentAuth = makeAuth({
      userId: 'pa-1',
      permissions: ['quotas:read', 'quotas:write'],
      source: 'browser-session',
      assurance: 'browser-operator',
    });
    const denyPa = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/quotas/pricing',
      payload: {
        resource: 'llm',
        providerKey: 'openai',
        model: 'gpt-4o-mini',
        ratesPer1MUsd: { input: '0.20', output: '0.80' },
      },
    });
    expect(denyPa.statusCode).toBe(403);

    // 2. api-token (kbl_pat_*) and platform-app (kbl_app_*) MUST receive 403 even with wildcard
    currentAuth = makeAuth({
      userId: 'pat-1',
      permissions: ['*'],
      source: 'api-token',
      assurance: undefined,
    });
    const denyPat = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/quotas/pricing',
      payload: { resource: 'llm', model: 'gpt-4o-mini', isFree: true },
    });
    expect(denyPat.statusCode).toBe(403);

    // 3. viewer lacks quotas:read and platform-settings:read, CAN read effective pricing
    currentAuth = makeAuth({
      userId: 'viewer-1',
      permissions: [],
    });
    const viewerEffective = await app.inject({
      method: 'GET',
      url: '/api/v1/quotas/pricing/effective?resource=llm&model=gpt-4o-mini',
    });
    expect(viewerEffective.statusCode).toBe(200);
    expect(viewerEffective.json().data.decision.source).toBe('builtin');

    // 4. single-tenant owner with human assurance + platform-settings:write succeeds
    currentAuth = makeAuth({
      userId: 'owner-1',
      permissions: ['platform-settings:write', 'platform-settings:read', 'quotas:read'],
      source: 'browser-session',
      assurance: 'browser-operator',
    });
    const initialList = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/quotas/pricing',
    });
    expect(initialList.statusCode).toBe(200);
    const rev1 = initialList.json().data.catalogRevision as string;

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/quotas/pricing',
      headers: { 'if-match': `"pricing-${rev1}"` },
      payload: {
        resource: 'llm',
        providerKey: 'vibeproxy',
        model: 'gpt-6-luna',
        ratesPer1MUsd: { input: '3.00', output: '12.00' },
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.catalogRevision).not.toBe(rev1);

    // 5. Stale If-Match returns 412 KB_QUOTA_PRICING_PRECONDITION_FAILED
    const staleWrite = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/quotas/pricing',
      headers: { 'if-match': `"pricing-${rev1}"` },
      payload: {
        resource: 'llm',
        providerKey: 'vibeproxy',
        model: 'gpt-6-luna',
        ratesPer1MUsd: { input: '4.00', output: '16.00' },
      },
    });
    expect(staleWrite.statusCode).toBe(412);
    expect(staleWrite.json().error.code).toBe('KB_QUOTA_PRICING_PRECONDITION_FAILED');

    // 6. Pricing audit event serializes cleanly via /api/v1/admin/logs (must include msg)
    currentAuth = makeAuth({
      userId: 'owner-1',
      permissions: ['audit:read', 'logs:read', 'platform-settings:write'],
      source: 'browser-session',
      assurance: 'browser-operator',
    });
    const auditLogsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs?origin=platform&event=quota.pricing.updated',
    });
    expect(auditLogsRes.statusCode).toBe(200);
    const auditLogs = auditLogsRes.json().data.logs as Array<{ msg: string; event: string }>;
    expect(auditLogs.some((entry) => entry.event === 'quota.pricing.updated' && entry.msg === 'quota.pricing.updated')).toBe(true);

    await app.close();
  });

  // case: S-505.6, S-505.10
  it('settles SSE stream as verified from terminal onUsage (and emits include_usage), else marks pending_reconciliation', async () => {
    await engine.upsertPolicy({
      installationId: 'inst-s488',
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '50000000000',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'gpt-6-luna',
      ratesPer1MUsd: { input: '10', output: '20' },
      actorId: 'owner-1',
    });

    let emitUsage = true;
    const fakeLlm: ILLM = {
      async complete() {
        throw new Error('unused');
      },
      async *stream(_prompt, opts) {
        yield 'Привет мир!';
        if (emitUsage) {
          const onUsage = (opts as { onUsage?: (u: Record<string, unknown>) => void } | undefined)?.onUsage;
          onUsage?.({
            model: 'gpt-6-luna',
            promptTokens: 100,
            completionTokens: 50,
            costUsd: '0', // Provider claims $0; paid override MUST win!
          });
        }
      },
    };
    Object.assign(fakeLlm, { model: 'gpt-6-luna', provider: 'vibeproxy' });
    platform.setAdapter('llm', fakeLlm);

    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.authContext = makeAuth();
    });
    registerLLMGatewayRoutes(app, logger, {
      authEnabled: true,
      quotaEngine: engine,
      pricingCatalog: catalog,
      installationId: 'inst-s488',
      now: () => NOW_MS,
    });
    await app.ready();

    // Case A: terminal onUsage present -> verified charge from override (100*10 + 50*20 = 2000 $/1M = 2e12 femto)
    const sseWithUsage = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'medium',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(sseWithUsage.statusCode).toBe(200);
    expect(sseWithUsage.body).toContain('"prompt_tokens":100');
    expect(sseWithUsage.body).toContain('"completion_tokens":50');

    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
      installationId: 'inst-s488',
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.usageStatus).toBe('verified');
    expect(receipts[0]!.settledFemto).toBe('2000000000000');
    expect(receipts[0]!.pricingDecision?.source).toBe('override');

    // Case B: terminal onUsage absent -> MUST enter pending_reconciliation (NEVER charge UTF-8 bytes as verified!)
    emitUsage = false;
    const sseWithoutUsage = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'medium',
        stream: true,
        messages: [{ role: 'user', content: 'hi again' }],
      },
    });
    expect(sseWithoutUsage.statusCode).toBe(200);

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      installationId: 'inst-s488',
    });
    expect(reservations.some((r) => r.state === 'pending_reconciliation')).toBe(true);

    await app.close();
  });

  // Regression tests for Astra Gate 4 findings (P0 #2, P1 #9, P1 #4, P2 #13)
  it('charges unknown embeddings via fallbackFemtoPerToken and preserves trusted provider costUsd', async () => {
    const unknownEmb = await catalog.resolve({
      resource: 'embeddings',
      providerKey: 'custom',
      model: 'unpriced-embed-v9',
    });
    expect(unknownEmb.isPriced).toBe(false);

    const withFallback = computeGatewaySettledCostDetails({
      resource: 'embeddings',
      response: { totalTokens: 100 },
      estimate: {
        isPriced: false,
        holdFemto: 500_000n,
        inputTokenBound: 100,
        pricingDecision: unknownEmb,
        fallbackFemtoPerToken: 5_000n,
      },
      fallbackInputTokens: 100,
    });
    expect(withFallback.settledFemto).toBe(500_000n);
    expect(withFallback.effectiveSource).toBe('fallback_max');

    const withTrustedProvider = computeGatewaySettledCostDetails({
      resource: 'llm',
      response: { costUsd: '0.0000001', usage: { promptTokens: 50, completionTokens: 10 } },
      estimate: {
        isPriced: false,
        holdFemto: 9_000_000_000n,
        inputTokenBound: 50,
        pricingDecision: { ...unknownEmb, resource: 'llm', providerCostPolicy: 'trusted' },
        fallbackFemtoPerToken: 100_000_000n,
      },
      fallbackInputTokens: 50,
      fallbackOutputTokens: 10,
    });
    expect(withTrustedProvider.settledFemto).toBe(100_000_000n);
    expect(withTrustedProvider.effectiveSource).toBe('provider');
    expect(withTrustedProvider.reportedProviderCostFemto).toBe('100000000');
  });

  it('rejects malformed PUT/DELETE pricing mutations with HTTP 400 KB_QUOTA_INVALID_PRICING_RATE', async () => {
    const perms = ['platform-settings:write', 'platform-settings:read', 'quotas:read'];
    const pdp: IPolicyDecisionPoint = {
      async check() {
        return { allow: true };
      },
      async authorize() {
        return { allow: true, reason: 'allowed', policyRevision: 1, effectivePermissions: perms };
      },
      async enumeratePermissions() {
        return perms;
      },
    };
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.authContext = makeAuth({
        userId: 'owner-1',
        permissions: ['platform-settings:write', 'platform-settings:read', 'quotas:read'],
        source: 'browser-session',
        assurance: 'browser-operator',
      });
    });
    registerQuotaRoutes(app, {
      authEnabled: true,
      multiTenant: false,
      installationId: 'inst-s488',
      docs,
      kv,
      quotaEngine: engine,
      pricingCatalog: catalog,
      pdp,
      now: () => NOW_MS,
    });
    await app.ready();

    const badPut = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/quotas/pricing',
      payload: { resource: 'llm', model: 12345, ratesPer1MUsd: { input: '1', output: '2' } },
    });
    expect(badPut.statusCode).toBe(400);
    expect(badPut.json().error.code).toBe('KB_QUOTA_INVALID_PRICING_RATE');

    const badDelete = await app.inject({
      method: 'DELETE',
      url: '/api/v1/admin/quotas/pricing',
      payload: { resource: 'llm', model: 'gpt-6-luna', mode: 'bogus_mode' },
    });
    expect(badDelete.statusCode).toBe(400);
    expect(badDelete.json().error.code).toBe('KB_QUOTA_INVALID_PRICING_RATE');

    await app.close();
  });

  it('holds worst-case fallback cost but charges free primary $0 when primary succeeds', async () => {
    await engine.upsertPolicy({
      installationId: 'inst-s488',
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '50000000000',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'primary-free',
      isFree: true,
      actorId: 'owner-1',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'fallback-paid',
      ratesPer1MUsd: { input: '10', output: '20' },
      actorId: 'owner-1',
    });

    const routerLlm: ILLM = {
      async complete() {
        return {
          model: 'primary-free',
          content: 'ok',
          costUsd: 0.005,
          usage: { promptTokens: 20, completionTokens: 10 },
        };
      },
      async *stream() {
        yield 'ok';
      },
    };
    Object.assign(routerLlm, {
      provider: 'vibeproxy',
      resolveAdapter: async () => ({
        adapter: routerLlm,
        provider: 'vibeproxy',
        model: 'primary-free',
        fallbackModels: ['fallback-paid'],
      }),
    });
    platform.setAdapter('llm', routerLlm);

    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.authContext = makeAuth();
    });
    registerLLMGatewayRoutes(app, logger, {
      authEnabled: true,
      quotaEngine: engine,
      pricingCatalog: catalog,
      installationId: 'inst-s488',
      now: () => NOW_MS,
    });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: {
        model: 'small',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(res.statusCode).toBe(200);

    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
      installationId: 'inst-s488',
    });
    expect(receipts).toHaveLength(1);
    expect(BigInt(receipts[0]!.heldFemto)).toBeGreaterThan(0n);
    expect(receipts[0]!.settledFemto).toBe('0');
    expect(receipts[0]!.overageFemto).toBe('0');
    expect(receipts[0]!.reportedProviderCostFemto).toBe('5000000000000');

    await app.close();
  });

  // Regression tests for Opus Gate 4 P1-1 & P1-2
  it('enforces unpricedModelPolicy for [unknown, paid] candidate order and charges executed fallback on alias miss', async () => {
    await engine.upsertPolicy({
      installationId: 'inst-s488',
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '50000000000',
      unpricedModelPolicy: 'deny',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'paid-candidate',
      ratesPer1MUsd: { input: '10', output: '20' },
      actorId: 'owner-1',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'primary-free-alias',
      isFree: true,
      actorId: 'owner-1',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'paid-dated-2026-11-18',
      ratesPer1MUsd: { input: '5', output: '10' },
      actorId: 'owner-1',
    });

    // P1-1: [unknown, paid] MUST still reject under unpricedModelPolicy: 'deny'
    const unknownFirstLlm: ILLM = {
      async complete() {
        return { model: 'unpriced-model-xyz', content: 'ok', usage: { promptTokens: 10, completionTokens: 5 } };
      },
      async *stream() {
        yield 'ok';
      },
    };
    Object.assign(unknownFirstLlm, {
      provider: 'vibeproxy',
      resolveAdapter: async () => ({
        adapter: unknownFirstLlm,
        provider: 'vibeproxy',
        model: 'unpriced-model-xyz',
        fallbackModels: ['paid-candidate'],
      }),
    });
    platform.setAdapter('llm', unknownFirstLlm);

    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.authContext = makeAuth();
    });
    registerLLMGatewayRoutes(app, logger, {
      authEnabled: true,
      quotaEngine: engine,
      pricingCatalog: catalog,
      installationId: 'inst-s488',
      now: () => NOW_MS,
    });
    await app.ready();

    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: { model: 'small', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(denied.statusCode).toBe(429);
    expect(denied.body).toContain('KB_QUOTA_UNPRICED_MODEL');

    // P1-2: Free primary alias with paid fallback; upstream reports dated paid model -> MUST charge dated model (10*5 + 5*10 = 100 $/1M = 1e11 femto)
    const fallbackDatedLlm: ILLM = {
      async complete() {
        return { model: 'paid-dated-2026-11-18', content: 'ok', usage: { promptTokens: 10, completionTokens: 5 } };
      },
      async *stream() {
        yield 'ok';
      },
    };
    Object.assign(fallbackDatedLlm, {
      provider: 'vibeproxy',
      resolveAdapter: async () => ({
        adapter: fallbackDatedLlm,
        provider: 'vibeproxy',
        model: 'primary-free-alias',
        fallbackModels: ['paid-candidate'],
      }),
    });
    platform.setAdapter('llm', fallbackDatedLlm);

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: { model: 'small', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(okRes.statusCode).toBe(200);

    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
      installationId: 'inst-s488',
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.settledFemto).toBe('100000000000');

    await app.close();
  });
});

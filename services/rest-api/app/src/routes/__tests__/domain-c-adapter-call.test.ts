/**
 * Domain C regression tests for REST internal adapter-call and governed LLM helper:
 * - P1-7: ExecutionBillingRegistry resolves registered executionRequestId in secured mode
 * - P0-5: /api/v1/internal/adapter-call enforces real ai.cost_nano_usd cap & decimal costUsd
 * - P1-4: ambiguous post-dispatch error calls markPendingReconciliation; 503 releases
 * - P1-8: runGovernedLlmComplete throws real KB_QUOTA_EXCEEDED when cap is exhausted
 */

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  parseExactDecimalToFemtoUsd,
  type ILLM,
  type QuotaReservationRecord,
  type QuotaUsageReceiptRecord,
} from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { registerAdapterCallRoutes } from '../adapter-call.js';
import { ExecutionBillingRegistry } from '../execution-workers.js';
import { runGovernedLlmComplete } from '../governed-llm.js';

const mockLlm: ILLM & { model?: string } = {
  model: 'gpt-4o',
  complete: vi.fn(),
  stream: vi.fn(),
};

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get logger() {
      return new NoOpLogger();
    },
    getAdapter(name: string) {
      if (name === 'llm') {
        return mockLlm;
      }
      return undefined;
    },
    get llm() {
      return mockLlm;
    },
  },
}));

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);
const SECRET = 'domain-c-internal-secret';

describe('Domain C REST adapter-call & governed LLM regression suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLlm.model = 'gpt-4o';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('P1-7 + P0-5 + P1-4: resolves executionRequestId, enforces ai.cost_nano_usd, settles decimal costUsd, and handles zero-liability vs ambiguous errors', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({
      docs,
      kv,
      logger: new NoOpLogger(),
      now: () => NOW_MS,
    });
    await engine.ensureCollections();

    await engine.upsertPolicy({
      installationId: 'inst_rest',
      tenantId: 'ten_r',
      projectId: 'prj_r',
      scopeType: 'app',
      scopeId: 'app_r',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '50000000', // $0.05
    });

    const registry = new ExecutionBillingRegistry();
    registry.register('exec-req-c1', {
      hostId: 'host-c1',
      installationId: 'inst_rest',
      mode: 'secured',
      tenantId: 'ten_r',
      projectId: 'prj_r',
      subjectKind: 'app',
      subjectId: 'app_r',
      credentialKind: 'platform-app',
      credentialId: 'app_r',
      executingPluginId: 'host-agent',
      executionId: 'exec-c1',
      operationId: 'op-c1',
      fundingClass: 'caller',
      settlementOwner: true,
    });

    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app, {
      mode: 'secured',
      internalSecret: SECRET,
      quotaEngine: engine,
      resolveExecutionBillingContext: (id) => registry.resolve(id),
      now: () => NOW_MS,
    });
    await app.ready();

    // 1. Over $0.05 cap -> 429 KB_QUOTA_EXCEEDED
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-over',
        adapter: 'llm',
        method: 'complete',
        args: ['hello', { maxTokens: 10000 }],
        context: {
          namespaceId: 'spoofed-ns',
          hostId: 'host-c1',
          executionRequestId: 'exec-req-c1',
        },
      },
    });
    expect(denied.statusCode).toBe(429);
    expect(denied.json().error?.code).toBe('KB_QUOTA_EXCEEDED');
    expect(mockLlm.complete).not.toHaveBeenCalled();

    // 2. Allowed call settles decimal costUsd string
    mockLlm.complete = vi.fn(async () => ({
      content: 'ok',
      model: 'gpt-4o',
      costUsd: '0.002',
      usage: { promptTokens: 4, completionTokens: 2 },
    })) as unknown as ILLM['complete'];
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-ok',
        adapter: 'llm',
        method: 'complete',
        args: ['hi', { maxTokens: 10 }],
        context: {
          namespaceId: 'spoofed-ns',
          hostId: 'host-c1',
          executionRequestId: 'exec-req-c1',
        },
      },
    });
    expect(ok.statusCode).toBe(200);
    const settled = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      metric: 'ai.cost_nano_usd',
      state: 'settled',
    });
    expect(settled).toHaveLength(1);
    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
      reservationId: settled[0]!.reservationId,
    });
    expect(receipts).toHaveLength(1);
    expect(BigInt(receipts[0]!.totalChargedFemto)).toBe(
      parseExactDecimalToFemtoUsd('0.002', { maxFractionalDigits: 15, allowZero: true }),
    );

    // 3. Ambiguous 500 -> pending_reconciliation
    mockLlm.complete = vi.fn(async () => {
      throw Object.assign(new Error('Upstream 500'), { status: 500 });
    });
    const res500 = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-500',
        adapter: 'llm',
        method: 'complete',
        args: ['hi', { maxTokens: 10 }],
        context: {
          namespaceId: 'spoofed-ns',
          hostId: 'host-c1',
          executionRequestId: 'exec-req-c1',
        },
      },
    });
    expect(res500.statusCode).toBe(500);
    const pending = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      metric: 'ai.cost_nano_usd',
      state: 'pending_reconciliation',
    });
    expect(pending).toHaveLength(1);

    // 4. Confirmed zero-liability 503 -> released_zero_liability
    mockLlm.complete = vi.fn(async () => {
      throw Object.assign(new Error('Upstream 503'), { status: 503 });
    });
    const res503 = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-503',
        adapter: 'llm',
        method: 'complete',
        args: ['hi', { maxTokens: 10 }],
        context: {
          namespaceId: 'spoofed-ns',
          hostId: 'host-c1',
          executionRequestId: 'exec-req-c1',
        },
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

  it('P1-8: runGovernedLlmComplete throws KB_QUOTA_EXCEEDED when policy cap is exceeded', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({
      docs,
      kv,
      logger: new NoOpLogger(),
      now: () => NOW_MS,
    });
    await engine.ensureCollections();

    await engine.upsertPolicy({
      installationId: 'default',
      tenantId: 'local',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'local',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100', // $0.0000001
    });

    await expect(
      runGovernedLlmComplete({
        prompt: 'summarize plugin manifest',
        operation: 'plugin.assistant.ask',
        quotaEngine: engine,
        llm: mockLlm,
        options: { maxTokens: 1000 },
        now: () => NOW_MS,
      }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));
    expect(mockLlm.complete).not.toHaveBeenCalled();
  });
});

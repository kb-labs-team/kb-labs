import { describe, expect, it } from 'vitest';
import {
  FEMTO_PER_NANO,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  type BillingContext,
  type QuotaBalanceRecord,
} from '../index.js';
import { ErrorEnvelopeError } from '../../error-envelope/index.js';
import type { BaseDocument } from '../../adapters/database.js';
import { InMemoryDocumentDatabase } from '../../inmemory/adapters/document-database.js';
import { InMemoryKVStore } from '../../inmemory/adapters/kv-store.js';

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return {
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
    operationId: `op-${Math.random().toString(36).slice(2, 10)}`,
    fundingClass: 'caller',
    settlementOwner: true,
    ...overrides,
  };
}

describe('Cross-seam hierarchy, boost clearing, per-call enforcement & concurrency', () => {
  it('enforces org-wide user_default ($15/day from Balanced Team) across projects and prevents multi-project bypass', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW_MS });

    await engine.applyPreset({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      presetId: 'balanced-team',
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });

    // user-1 spends $10 inside prj-alpha -> debits org-wide user pool ($15 -> $5 left)
    const r1 = await engine.admitAndReserve({
      billing: makeBilling({ projectId: 'prj-alpha', subjectId: 'user-1', operationId: 'op-a1' }),
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 10_000_000_000n * FEMTO_PER_NANO,
      pricingRevision: 'p1',
      nowMs: NOW_MS,
    });
    expect(r1.reservation?.allocations.some((a) => a.scopeKey.includes('prj:_org|kind:user|id:user-1'))).toBe(true);

    // user-1 tries to spend $6 inside prj-beta -> MUST be rejected by remaining $5 org-wide user_default cap!
    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-beta', subjectId: 'user-1', operationId: 'op-b1' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 6_000_000_000n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));

    // user-1 tries $6 org-wide (_org) -> ALSO rejected by remaining $5 org-wide user_default cap!
    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ projectId: '_org', subjectId: 'user-1', operationId: 'op-org1' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 6_000_000_000n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));

    // user-2 inside prj-alpha still has the FULL $15/day budget untouched!
    const r2 = await engine.admitAndReserve({
      billing: makeBilling({ projectId: 'prj-alpha', subjectId: 'user-2', operationId: 'op-u2' }),
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 15_000_000_000n * FEMTO_PER_NANO,
      pricingRevision: 'p1',
      nowMs: NOW_MS,
    });
    expect(r2.reservation).not.toBeNull();
  });

  it('applies org-wide user override ($5/day) over org user_default ($15/day) inside projects and in getCallerStatus', async () => {
    const docs = new InMemoryDocumentDatabase();
    const engine = new QuotaGovernanceEngine({ docs, now: () => NOW_MS });

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'user_default',
      scopeId: '_default',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '15000000000',
      nowMs: NOW_MS,
    });
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'user',
      scopeId: 'dev-1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '5000000000',
      nowMs: NOW_MS,
    });

    const billing = makeBilling({ projectId: 'prj-alpha', subjectId: 'dev-1' });
    const status = await engine.getCallerStatus({ billing, resource: 'llm', nowMs: NOW_MS });
    expect(status.items).toHaveLength(1);
    expect(status.items[0]?.effectiveLimit).toBe('5000000000');

    await expect(
      engine.admitAndReserve({
        billing,
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 6_000_000_000n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => {
      if (!isQuotaExceededError(err)) {
        return false;
      }
      const d = (err as ErrorEnvelopeError).envelope.details as Record<string, unknown>;
      return d.scopeType === 'user' && d.effectiveLimit === '5000000000';
    });
  });

  it('intersects project sub-limit ($3 in prj-alpha) and org override ($5 across org)', async () => {
    const docs = new InMemoryDocumentDatabase();
    const engine = new QuotaGovernanceEngine({ docs, now: () => NOW_MS });

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'user',
      scopeId: 'dev-1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '5000000000',
      nowMs: NOW_MS,
    });
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: 'prj-alpha',
      scopeType: 'user',
      scopeId: 'dev-1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '3000000000',
      nowMs: NOW_MS,
    });

    // Spending $3 in prj-alpha succeeds and consumes $3 from both pools
    await engine.admitAndReserve({
      billing: makeBilling({ projectId: 'prj-alpha', subjectId: 'dev-1', operationId: 'op-1' }),
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 3_000_000_000n * FEMTO_PER_NANO,
      pricingRevision: 'p1',
      nowMs: NOW_MS,
    });

    // Next $0.01 in prj-alpha is blocked by the $3 project sub-limit
    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-alpha', subjectId: 'dev-1', operationId: 'op-2' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 10_000_000n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));

    // In prj-beta, exactly $2 remains from the $5 org override
    await engine.admitAndReserve({
      billing: makeBilling({ projectId: 'prj-beta', subjectId: 'dev-1', operationId: 'op-3' }),
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 2_000_000_000n * FEMTO_PER_NANO,
      pricingRevision: 'p1',
      nowMs: NOW_MS,
    });

    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-beta', subjectId: 'dev-1', operationId: 'op-4' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 1n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));
  });

  it('clears stale boost when lowering a policy via upsertPolicy or applyPreset (zero-cent leak)', async () => {
    const docs = new InMemoryDocumentDatabase();
    const engine = new QuotaGovernanceEngine({ docs, now: () => NOW_MS });

    await engine.applyPreset({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      presetId: 'balanced-team',
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });
    const tenantPolicy = (
      await docs.find<
        BaseDocument & { tenantId: string; policyId: string; scopeType: string; metric: string }
      >(QUOTA_COLLECTIONS.policies, {
        tenantId: 'ten-acme',
        scopeType: 'tenant',
        metric: 'ai.cost_nano_usd',
      })
    )[0]!;

    await engine.grantBoost({
      policyId: tenantPolicy.policyId,
      deltaCanonical: '62500000000', // +$62.50 -> $312.50
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });

    // Apply balanced-team again ($250) -> MUST strip the stale +$62.50 boost
    await engine.applyPreset({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      presetId: 'balanced-team',
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });
    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ operationId: 'op-post-preset' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 251_000_000_000n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));

    // Grant boost again and lower directly via upsertPolicy ($250 -> $50)
    await engine.grantBoost({
      policyId: tenantPolicy.policyId,
      deltaCanonical: '62500000000',
      actorId: 'admin-1',
      nowMs: NOW_MS,
    });
    const lowered = await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'calendar_month',
      mode: 'hard',
      limitCanonical: '50000000000',
      nowMs: NOW_MS,
    });
    expect(lowered.boost).toBeUndefined();
    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ operationId: 'op-post-lower' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 51_000_000_000n * FEMTO_PER_NANO,
        pricingRevision: 'p1',
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));
  });

  it('enforces per_call limits dynamically across hierarchy with ancestor redaction', async () => {
    const docs = new InMemoryDocumentDatabase();
    const engine = new QuotaGovernanceEngine({ docs, now: () => NOW_MS });

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'llm',
      metric: 'llm.max_tokens_per_request',
      window: 'per_call',
      mode: 'hard',
      limitCanonical: '1000',
      nowMs: NOW_MS,
    });

    await engine.enforceMatchingPerCallLimits({
      billing: makeBilling(),
      resource: 'llm',
      metric: 'llm.max_tokens_per_request',
      value: 1000n,
      nowMs: NOW_MS,
    });

    await expect(
      engine.enforceMatchingPerCallLimits({
        billing: makeBilling(),
        resource: 'llm',
        metric: 'llm.max_tokens_per_request',
        value: 1001n,
        nowMs: NOW_MS,
      }),
    ).rejects.toSatisfy((err) => {
      if (!isQuotaExceededError(err)) {
        return false;
      }
      const d = (err as ErrorEnvelopeError).envelope.details as Record<string, unknown>;
      // Ancestor tenant limit must be redacted qualitatively
      return d.scopeType === 'tenant' && d.effectiveLimit === undefined && d.parentHealth === 'healthy';
    });
  });

  it('preserves exact financial conservation across 20 sequential reservations against a $5 pool (real concurrent SQLite race tested in gateway cross-seam suite)', async () => {
    const docs = new InMemoryDocumentDatabase();
    const engine = new QuotaGovernanceEngine({ docs, now: () => NOW_MS });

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

    const results: PromiseSettledResult<unknown>[] = [];
    for (let i = 0; i < 20; i += 1) {
      try {
        const res = await engine.admitAndReserve({
          billing: makeBilling({ operationId: `race-${i}` }),
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          requestedHoldFemto: holdFemto,
          pricingRevision: 'p1',
          nowMs: NOW_MS,
        });
        results.push({ status: 'fulfilled', value: res });
      } catch (reason) {
        results.push({ status: 'rejected', reason });
      }
    }

    const admitted = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(admitted).toHaveLength(5);
    expect(rejected).toHaveLength(15);
    for (const rej of rejected) {
      expect(isQuotaExceededError(rej.status === 'rejected' ? rej.reason : undefined)).toBe(true);
    }

    const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      tenantId: 'ten-acme',
      metric: 'ai.cost_nano_usd',
    });
    expect(balances).toHaveLength(1);
    const heldFemto = BigInt(balances[0]!.heldFemto);
    const settledFemto = BigInt(balances[0]!.settledNano) * FEMTO_PER_NANO;
    expect(heldFemto).toBe(5n * holdFemto);
    expect(settledFemto).toBe(0n);
    expect(heldFemto + settledFemto).toBe(limitNano * FEMTO_PER_NANO);
  });
});

import { describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase } from '../../inmemory/adapters/document-database.js';
import { ErrorEnvelopeError } from '../../error-envelope/types.js';
import {
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  resolveEmbeddingFemtoRate,
  resolveLlmFemtoRates,
  type BillingContext,
  type QuotaBalanceRecord,
  type QuotaGaugeObjectRecord,
  type QuotaIncidentRecord,
  type QuotaPolicyRecord,
} from '../index.js';

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return {
    installationId: 'inst-a',
    mode: 'secured',
    tenantId: 'ten-a',
    projectId: 'prj-1',
    subjectKind: 'user',
    subjectId: 'usr-1',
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

describe('Domain A Opus Round 1 P0/P1/P2 fixes', () => {
  describe('exact femto_usd model rate resolution (P0-1, P0-5, P2-11)', () => {
    it('resolves known builtin, dated suffix, and config-overridden LLM rates exactly', () => {
      const builtin = resolveLlmFemtoRates('gpt-4o-mini');
      expect(builtin).toEqual({
        isPriced: true,
        pricingSource: 'builtin',
        uncachedInputFemtoPerToken: 150_000_000n,
        visibleOutputFemtoPerToken: 600_000_000n,
        cacheReadFemtoPerToken: 75_000_000n,
      });

      const dated = resolveLlmFemtoRates('gpt-4o-2024-08-06');
      expect(dated).toEqual({
        isPriced: true,
        pricingSource: 'builtin',
        uncachedInputFemtoPerToken: 2_500_000_000n,
        visibleOutputFemtoPerToken: 10_000_000_000n,
        cacheReadFemtoPerToken: 1_250_000_000n,
      });

      const overridden = resolveLlmFemtoRates('gpt-4o-mini', {
        llm: {
          'gpt-4o-mini': { input: 1.25, output: 2.5 },
        },
      });
      expect(overridden).toEqual({
        isPriced: true,
        pricingSource: 'config',
        uncachedInputFemtoPerToken: 1_250_000_000n,
        visibleOutputFemtoPerToken: 2_500_000_000n,
      });
    });

    it('returns isPriced: false for missing, unknown, or invalid LLM/embedding rates', () => {
      expect(resolveLlmFemtoRates(undefined)).toEqual({
        isPriced: false,
        pricingSource: 'unknown',
      });
      expect(resolveLlmFemtoRates('mystery-model-x')).toEqual({
        isPriced: false,
        pricingSource: 'unknown',
      });
      expect(
        resolveLlmFemtoRates('bad-model', {
          llm: { 'bad-model': { input: -1, output: 2 } },
        }),
      ).toEqual({
        isPriced: false,
        pricingSource: 'unknown',
      });
      expect(
        resolveLlmFemtoRates('sub-femto', {
          llm: { 'sub-femto': { input: 0.0000000001, output: 1 } },
        }),
      ).toEqual({
        isPriced: false,
        pricingSource: 'unknown',
      });

      expect(resolveEmbeddingFemtoRate('text-embedding-3-small')).toEqual({
        isPriced: true,
        pricingSource: 'builtin',
        costFemtoPerToken: 20_000_000n,
      });
      expect(
        resolveEmbeddingFemtoRate('text-embedding-3-small', {
          embeddings: { 'text-embedding-3-small': { input: 0.05 } },
        }),
      ).toEqual({
        isPriced: true,
        pricingSource: 'config',
        costFemtoPerToken: 50_000_000n,
      });
      expect(resolveEmbeddingFemtoRate(undefined)).toEqual({
        isPriced: false,
        pricingSource: 'unknown',
      });
      expect(resolveEmbeddingFemtoRate('unknown-embed')).toEqual({
        isPriced: false,
        pricingSource: 'unknown',
      });
    });
  });

  describe('per-project & per-user isolation for default policies (P0-3, P2-9)', () => {
    it('isolates balances across two projects under project_default and two users under user_default', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: '_org',
        scopeType: 'project_default',
        scopeId: '_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '100', // 100_000_000n femto
        nowMs,
      });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'user_default',
        scopeId: '_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '60', // 60_000_000n femto
        nowMs,
      });

      // Project 1, User 1 uses 55 nano_usd.
      const r1 = await engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-1', subjectId: 'usr-1', operationId: 'op-1' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 55_000_000n,
        pricingRevision: 'p1',
        nowMs,
      });
      expect(r1.reservation?.allocations).toHaveLength(2);
      expect(r1.reservation!.allocations.map((a) => a.scopeKey)).toEqual([
        'inst:inst-a|ten:ten-a|prj:prj-1|kind:user|id:usr-1',
        'inst:inst-a|ten:ten-a|prj:prj-1|kind:project|id:prj-1',
      ]);

      // Project 1, User 2 still has full 45 nano_usd project headroom (and full 60 user cap).
      const r2 = await engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-1', subjectId: 'usr-2', operationId: 'op-2' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 45_000_000n,
        pricingRevision: 'p1',
        nowMs,
      });
      expect(r2.reservation!.allocations.map((a) => a.scopeKey)).toEqual([
        'inst:inst-a|ten:ten-a|prj:prj-1|kind:user|id:usr-2',
        'inst:inst-a|ten:ten-a|prj:prj-1|kind:project|id:prj-1',
      ]);

      // Project 2, User 1 is completely isolated from Project 1's exhausted project_default!
      const r3 = await engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-2', subjectId: 'usr-1', operationId: 'op-3' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 90_000_000n,
        pricingRevision: 'p1',
        nowMs,
      });
      expect(r3.reservation!.allocations[0]?.scopeKey).toBe(
        'inst:inst-a|ten:ten-a|prj:prj-2|kind:project|id:prj-2',
      );

      // User 1 in Project 1 hits own inherited user_default cap -> NOT redacted!
      let ownExceeded: unknown;
      try {
        await engine.admitAndReserve({
          billing: makeBilling({ projectId: 'prj-1', subjectId: 'usr-1', operationId: 'op-4' }),
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          requestedHoldFemto: 10_000_000n,
          pricingRevision: 'p1',
          nowMs,
        });
      } catch (err) {
        ownExceeded = err;
      }
      expect(isQuotaExceededError(ownExceeded)).toBe(true);
      if (isQuotaExceededError(ownExceeded)) {
        const d = (ownExceeded as ErrorEnvelopeError).envelope.details as Record<string, unknown>;
        expect(d.scopeType).toBe('user');
        expect(d.scopeId).toBe('usr-1');
        expect(d.effectiveLimit).toBe('60');
        expect(d.available).toBe('5');
      }

      // User 3 in Project 1 hits exhausted project_default -> REDACTED to qualitative parentHealth!
      let projExceeded: unknown;
      try {
        await engine.admitAndReserve({
          billing: makeBilling({ projectId: 'prj-1', subjectId: 'usr-3', operationId: 'op-5' }),
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          requestedHoldFemto: 5_000_000n,
          pricingRevision: 'p1',
          nowMs,
        });
      } catch (err) {
        projExceeded = err;
      }
      expect(isQuotaExceededError(projExceeded)).toBe(true);
      if (isQuotaExceededError(projExceeded)) {
        const d = (projExceeded as ErrorEnvelopeError).envelope.details as Record<string, unknown>;
        expect(d.scopeType).toBe('project');
        expect(d.scopeId).toBeUndefined();
        expect(d.effectiveLimit).toBeUndefined();
        expect(d.available).toBeUndefined();
        expect(d.parentHealth).toBe('exhausted');
      }

      // getCallerStatus reveals caller's own user_default cap & balance, hides project_default numbers.
      const status1 = await engine.getCallerStatus({
        billing: makeBilling({ projectId: 'prj-1', subjectId: 'usr-1' }),
        resource: 'llm',
        nowMs,
      });
      expect(status1.items).toHaveLength(1);
      expect(status1.items[0]).toMatchObject({
        scopeType: 'user',
        scopeId: 'usr-1',
        effectiveLimit: '60',
        held: '55',
        available: '5',
      });
      expect(status1.parentHealth).toBe('exhausted');

      const status2 = await engine.getCallerStatus({
        billing: makeBilling({ projectId: 'prj-1', subjectId: 'usr-2' }),
        resource: 'llm',
        nowMs,
      });
      expect(status2.items).toHaveLength(1);
      expect(status2.items[0]).toMatchObject({
        scopeType: 'user',
        scopeId: 'usr-2',
        effectiveLimit: '60',
        held: '45',
        available: '15',
      });
    });

    it('computes unpriced fallback hold using configured_max_rate when requestedHoldFemto === 0n', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten-a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '100000',
        unpricedModelPolicy: 'configured_max_rate',
        maxFallbackRatePer1MUsd: '5',
        nowMs,
      });
      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '100000',
        unpricedModelPolicy: 'configured_max_rate',
        maxFallbackRatePer1MUsd: '2',
        nowMs,
      });

      const res = await engine.admitAndReserve({
        billing: makeBilling(),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 0n,
        fallbackHoldTokens: 10,
        pricingRevision: 'p1',
        model: 'custom-unpriced',
        isPriced: false,
        nowMs,
      });
      // Highest/strictest rate ($5/1M = 5_000_000_000 femto/token) * 10 tokens.
      expect(res.reservation?.requestedHoldFemto).toBe('50000000000');
    });
  });

  describe('durable gauge accounting & reconciliation (P1-1, P1-2, P2-3, P2-6)', () => {
    it('tracks gauge objects durably across fresh engine instances (restart safety)', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine1 = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      const gaugePolicy = await engine1.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        mode: 'hard',
        limitCanonical: '1000',
        nowMs,
      });

      // Write 600 bytes.
      const w1 = await engine1.applyGaugeObjectWrite({
        billing: makeBilling(),
        resource: 'storage',
        metric: 'storage.stored_bytes',
        objectKey: 'docs/report.pdf',
        newSizeCanonical: 600n,
        nowMs,
      });
      expect(w1.deltaCanonical).toBe(600n);

      // Overwrite growing to 800 bytes (+200 delta).
      const w2 = await engine1.applyGaugeObjectWrite({
        billing: makeBilling(),
        resource: 'storage',
        metric: 'storage.stored_bytes',
        objectKey: 'docs/report.pdf',
        newSizeCanonical: 800n,
        nowMs,
      });
      expect(w2.deltaCanonical).toBe(200n);

      // Attempting another 300 bytes exceeds 1000 hard cap.
      await expect(
        engine1.applyGaugeObjectWrite({
          billing: makeBilling(),
          resource: 'storage',
          metric: 'storage.stored_bytes',
          objectKey: 'docs/big.bin',
          newSizeCanonical: 300n,
          nowMs,
        }),
      ).rejects.toMatchObject({ envelope: { code: 'KB_QUOTA_EXCEEDED' } });

      // Shrink to 500 bytes (-300 delta).
      const w3 = await engine1.applyGaugeObjectWrite({
        billing: makeBilling(),
        resource: 'storage',
        metric: 'storage.stored_bytes',
        objectKey: 'docs/report.pdf',
        newSizeCanonical: 500n,
        nowMs,
      });
      expect(w3.deltaCanonical).toBe(-300n);

      // Fresh engine instance (simulating process restart) deletes object and credits 500 bytes!
      const engine2 = new QuotaGovernanceEngine({ docs, now: () => nowMs + 1000 });
      const del = await engine2.creditGaugeObjectDelete({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        objectKey: 'docs/report.pdf',
        nowMs: nowMs + 1000,
      });
      expect(del.deleted).toBe(true);
      expect(del.creditedCanonical).toBe(500n);

      const bal = (await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {}))[0]!;
      expect(bal.settledNano).toBe('0');
      expect(bal.revision).toBe(4); // w1, w2, w3, delete
      expect(await docs.count<QuotaGaugeObjectRecord>(QUOTA_COLLECTIONS.gaugeObjects, {})).toBe(0);

      // resetWindow rejects gauge and per_call windows.
      await expect(
        engine2.resetWindow({ policyId: gaugePolicy.policyId, nowMs }),
      ).rejects.toMatchObject({ envelope: { code: 'KB_RUNTIME_INPUT_INVALID' } });

      const perCallPolicy = await engine2.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'storage',
        metric: 'storage.max_object_bytes',
        window: 'per_call',
        mode: 'hard',
        limitCanonical: '512',
        nowMs,
      });
      await expect(
        engine2.resetWindow({ policyId: perCallPolicy.policyId, nowMs }),
      ).rejects.toMatchObject({ envelope: { code: 'KB_RUNTIME_INPUT_INVALID' } });
    });

    it('rolls back caller transaction when admitFlowInTx exceeds hard cap', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });
      await docs.ensureCollection('user_items');

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'documentDatabase',
        metric: 'documentDatabase.write_ops',
        window: 'day',
        mode: 'hard',
        limitCanonical: '1',
        nowMs,
      });

      // Op 1 commits both item and flow count.
      await docs.transaction(async (tx) => {
        await tx.insertOne('user_items', { name: 'first' });
        await engine.admitFlowInTx(tx, {
          billing: makeBilling(),
          resource: 'documentDatabase',
          metric: 'documentDatabase.write_ops',
          amountCanonical: 1n,
          nowMs,
        });
      });
      expect(await docs.count('user_items', {})).toBe(1);

      // Op 2 exceeds hard cap -> entire transaction rolls back!
      await expect(
        docs.transaction(async (tx) => {
          await tx.insertOne('user_items', { name: 'second' });
          await engine.admitFlowInTx(tx, {
            billing: makeBilling(),
            resource: 'documentDatabase',
            metric: 'documentDatabase.write_ops',
            amountCanonical: 1n,
            nowMs,
          });
        }),
      ).rejects.toMatchObject({ envelope: { code: 'KB_QUOTA_EXCEEDED' } });
      expect(await docs.count('user_items', {})).toBe(1);
    });

    it('reconciles gauge balances from quota_gauge_objects sums and explicit measurements', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        mode: 'hard',
        limitCanonical: '10000',
        nowMs,
      });

      await engine.applyGaugeObjectWrite({
        billing: makeBilling(),
        resource: 'storage',
        metric: 'storage.stored_bytes',
        objectKey: 'a.bin',
        newSizeCanonical: 400n,
        nowMs,
      });

      // Inject balance drift.
      const bal = (await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {}))[0]!;
      await docs.updateById<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, bal.id, {
        $set: { settledNano: '999' },
      });

      // Reconcile from quota_gauge_objects sums -> snaps back to 400.
      const r1 = await engine.reconcileGauges({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        nowMs,
      });
      expect(r1.reconciled[0]).toMatchObject({
        previousCanonical: 999n,
        actualCanonical: 400n,
        deltaCanonical: -599n,
      });

      // Reconcile from explicit adapter measurement -> snaps to 750.
      const r2 = await engine.reconcileGauges({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        measurements: [
          {
            resource: 'storage',
            metric: 'storage.stored_bytes',
            actualCanonical: 750n,
          },
        ],
        nowMs,
      });
      expect(r2.reconciled[0]).toMatchObject({
        previousCanonical: 400n,
        actualCanonical: 750n,
        deltaCanonical: 350n,
      });
      const after = (await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {}))[0]!;
      expect(after.settledNano).toBe('750');
      expect(after.revision).toBe(3);
    });
  });

  describe('undo validation & engine P2 hardenings (P0-4, P2-1, P2-4, P2-8, P2-12)', () => {
    it('rejects cross-tenant, cross-installation, installation scope, tampered scopeKey, and negative limit in undoPolicyRevision', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      const validPolicy = await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '500',
        nowMs,
      });

      const invalidSnapshots: Array<{ label: string; policy: QuotaPolicyRecord }> = [
        {
          label: 'cross-installation',
          policy: { ...validPolicy, installationId: 'inst-other' },
        },
        {
          label: 'cross-tenant',
          policy: { ...validPolicy, tenantId: 'ten-other' },
        },
        {
          label: 'installation scope',
          policy: { ...validPolicy, scopeType: 'installation', scopeId: '_all', tenantId: 'ten-a' },
        },
        {
          label: 'tampered scopeKey',
          policy: { ...validPolicy, scopeKey: 'inst:inst-a|ten:ten-evil|prj:_org|kind:tenant|id:ten-evil' },
        },
        {
          label: 'negative limit',
          policy: { ...validPolicy, limitCanonical: '-1' },
        },
        {
          label: 'invalid limit',
          policy: { ...validPolicy, limitCanonical: 'abc' },
        },
      ];

      for (const tc of invalidSnapshots) {
        await expect(
          engine.undoPolicyRevision({
            installationId: 'inst-a',
            tenantId: 'ten-a',
            targetSnapshot: [tc.policy],
            nowMs,
          }),
          tc.label,
        ).rejects.toMatchObject({ envelope: { code: 'KB_RUNTIME_INPUT_INVALID' } });
      }
    });

    it('settles verified usage arriving on pending_reconciliation when activeAttemptEpoch matches (P2-1)', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '1000',
        nowMs,
      });

      const r = await engine.admitAndReserve({
        billing: makeBilling({ operationId: 'op-late-ok' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 500_000_000n,
        pricingRevision: 'p1',
        leaseMs: 100,
        nowMs,
      });
      const d = await engine.authorizeDispatchAttempt({
        reservationId: r.reservation!.reservationId,
        expectedOwnerEpoch: 0,
        nowMs,
      });

      // Sweep moves dispatched -> pending_reconciliation (bumping ownerEpoch from 1 -> 2).
      const sweep = await engine.sweepExpiredLeases(nowMs + 200);
      expect(sweep.movedToPendingReconciliation).toContain(d.reservationId);

      // Mismatched attemptEpoch is still discarded!
      const stale = await engine.settleReservation({
        reservationId: d.reservationId,
        expectedState: 'dispatched',
        expectedOwnerEpoch: d.ownerEpoch,
        expectedAttemptEpoch: d.activeAttemptEpoch + 1,
        settledFemto: 200_000_000n,
        nowMs: nowMs + 300,
      });
      expect(stale.status).toBe('stale_callback_discarded');

      // Matching attemptEpoch with stale pre-sweep ownerEpoch & expectedState='dispatched' settles cleanly!
      const settled = await engine.settleReservation({
        reservationId: d.reservationId,
        expectedState: 'dispatched',
        expectedOwnerEpoch: d.ownerEpoch,
        expectedAttemptEpoch: d.activeAttemptEpoch,
        settledFemto: 200_000_000n,
        nowMs: nowMs + 300,
      });
      expect(settled.status).toBe('settled');
      const bal = (await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {}))[0]!;
      expect(bal.settledNano).toBe('200');
      expect(bal.heldFemto).toBe('0');
      expect(bal.revision).toBe(2);
    });

    it('deduplicates late-usage anomaly incidents by deterministic reservationId+attemptEpoch (P2-4)', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '1000',
        nowMs,
      });

      const r = await engine.admitAndReserve({
        billing: makeBilling({ operationId: 'op-dup-anom' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 100_000_000n,
        pricingRevision: 'p1',
        leaseMs: 100,
        nowMs,
      });
      await engine.sweepExpiredLeases(nowMs + 200);

      const first = await engine.settleReservation({
        reservationId: r.reservation!.reservationId,
        expectedState: 'dispatched',
        expectedOwnerEpoch: 1,
        expectedAttemptEpoch: 1,
        settledFemto: 100_000_000n,
        nowMs: nowMs + 300,
      });
      const second = await engine.settleReservation({
        reservationId: r.reservation!.reservationId,
        expectedState: 'dispatched',
        expectedOwnerEpoch: 1,
        expectedAttemptEpoch: 1,
        settledFemto: 100_000_000n,
        nowMs: nowMs + 400,
      });
      expect(first.status).toBe('reconciliation_anomaly');
      expect(second.status).toBe('reconciliation_anomaly');
      if (first.status === 'reconciliation_anomaly' && second.status === 'reconciliation_anomaly') {
        expect(first.incidentId).toBe(`late_usage:${r.reservation!.reservationId}:1`);
        expect(second.incidentId).toBe(first.incidentId);
      }
      expect(await docs.count<QuotaIncidentRecord>(QUOTA_COLLECTIONS.incidents, {})).toBe(1);
      expect(await docs.count(QUOTA_COLLECTIONS.alertOutbox, {})).toBe(1);
    });

    it('filters sweepExpiredLeases by tenantId and projectId (P2-8)', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-1',
        projectId: 'prj-1',
        scopeType: 'project',
        scopeId: 'prj-1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '1000',
        nowMs,
      });
      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-2',
        projectId: 'prj-2',
        scopeType: 'project',
        scopeId: 'prj-2',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '1000',
        nowMs,
      });

      const r1 = await engine.admitAndReserve({
        billing: makeBilling({ tenantId: 'ten-1', projectId: 'prj-1', operationId: 'op-t1' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 10_000_000n,
        pricingRevision: 'p1',
        leaseMs: 100,
        nowMs,
      });
      const r2 = await engine.admitAndReserve({
        billing: makeBilling({ tenantId: 'ten-2', projectId: 'prj-2', operationId: 'op-t2' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 10_000_000n,
        pricingRevision: 'p1',
        leaseMs: 100,
        nowMs,
      });

      const sweep1 = await engine.sweepExpiredLeases(nowMs + 500, {
        installationId: 'inst-a',
        tenantId: 'ten-1',
      });
      expect(sweep1.expiredUnstarted).toEqual([r1.reservation!.reservationId]);

      const sweep2 = await engine.sweepExpiredLeases(nowMs + 500, {
        installationId: 'inst-a',
        tenantId: 'ten-2',
        projectId: 'prj-2',
      });
      expect(sweep2.expiredUnstarted).toEqual([r2.reservation!.reservationId]);
    });

    it('shows tenant guardrail in local mode while hiding it from non-admin callers in secured mode', async () => {
      const docs = new InMemoryDocumentDatabase();
      const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
      const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });

      await engine.upsertPolicy({
        installationId: 'inst-a',
        tenantId: 'ten-a',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten-a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '5000000000',
        nowMs,
      });

      const localStatus = await engine.getCallerStatus({
        billing: makeBilling({ mode: 'local', tenantId: 'ten-a', subjectId: 'local-admin' }),
        resource: 'llm',
        nowMs,
      });
      expect(localStatus.items).toHaveLength(1);
      expect(localStatus.items[0]).toMatchObject({
        scopeType: 'tenant',
        scopeId: 'ten-a',
        metric: 'ai.cost_nano_usd',
      });

      const securedStatus = await engine.getCallerStatus({
        billing: makeBilling({ mode: 'secured', tenantId: 'ten-a', subjectId: 'usr-1' }),
        resource: 'llm',
        nowMs,
      });
      expect(securedStatus.items).toHaveLength(0);
      expect(securedStatus.parentHealth).toBe('healthy');
    });
  });
});

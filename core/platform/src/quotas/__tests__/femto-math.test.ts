import { describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase } from '../../inmemory/adapters/document-database.js';
import { InMemoryKVStore } from '../../inmemory/adapters/kv-store.js';
import { ErrorEnvelopeError } from '../../error-envelope/types.js';
import {
  FEMTO_PER_NANO,
  FEMTO_PER_USD,
  MAX_FEMTO_USD,
  NANO_PER_USD,
  QUOTA_COLLECTIONS,
  QUOTA_PRESETS,
  QuotaGovernanceEngine,
  buildHierarchyChain,
  buildScopeKey,
  buildUtcWindowBucketKey,
  ceilFemtoToNano,
  computeHardInputCeilingFemto,
  createQuotaExceededEnvelope,
  euclideanDivideFemtoToNano,
  floorFemtoToNano,
  getNextUtcResetIso,
  isQuotaExceededError,
  parseExactDecimalToFemtoUsd,
  ratePer1MToFemtoPerToken,
  redactQuotaDetailsForCaller,
  type BillingContext,
  type QuotaBalanceRecord,
} from '../index.js';

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return {
    installationId: 'inst-1',
    mode: 'secured',
    tenantId: 'ten-1',
    projectId: 'prj-1',
    subjectKind: 'user',
    subjectId: 'usr-vasya',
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

describe('femto-math exact bigint arithmetic (ADR-0075 §4)', () => {
  it('defines exact scale constants', () => {
    expect(NANO_PER_USD).toBe(1_000_000_000n);
    expect(FEMTO_PER_NANO).toBe(1_000_000n);
    expect(FEMTO_PER_USD).toBe(1_000_000_000_000_000n);
    expect(MAX_FEMTO_USD).toBe(10n ** 24n);
    expect(NANO_PER_USD * FEMTO_PER_NANO).toBe(FEMTO_PER_USD);
  });

  it('parses base-10 decimal USD strings without floating-point drift', () => {
    expect(parseExactDecimalToFemtoUsd('0', { maxFractionalDigits: 9 })).toBe(0n);
    expect(
      parseExactDecimalToFemtoUsd('1.234567890', { maxFractionalDigits: 9 }),
    ).toBe(1_234_567_890_000_000n);
    expect(
      parseExactDecimalToFemtoUsd('0.000000000000001', { maxFractionalDigits: 15 }),
    ).toBe(1n);
    expect(
      parseExactDecimalToFemtoUsd('1000000000', { maxFractionalDigits: 15 }),
    ).toBe(MAX_FEMTO_USD);
  });

  it('rejects NaN, Infinity, negative, scientific notation, excess precision, and overflow', () => {
    expect(() =>
      parseExactDecimalToFemtoUsd(Number.NaN, { maxFractionalDigits: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd(Number.POSITIVE_INFINITY, { maxFractionalDigits: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd('-0.01', { maxFractionalDigits: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd('1e-7', { maxFractionalDigits: 15 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd('0.1234567891', { maxFractionalDigits: 9 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd('0.0000000000000001', { maxFractionalDigits: 15 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd('1000000001', { maxFractionalDigits: 15 }),
    ).toThrow(RangeError);
    expect(() =>
      parseExactDecimalToFemtoUsd('0', { maxFractionalDigits: 9, allowZero: false }),
    ).toThrow(RangeError);
  });

  it('computes exact $0.075/1M * 1.25 = 93_750_000n femto_usd/token and rejects sub-femto fractions', () => {
    const perToken = ratePer1MToFemtoPerToken('0.075', '1.25');
    expect(perToken).toBe(93_750_000n);
    expect(ratePer1MToFemtoPerToken('0.075')).toBe(75_000_000n);

    // 10,000 1-token calls = exact "937500" nano_usd with 0 carryFemto.
    const totalFemto = perToken * 10_000n;
    const { nano, carryFemto } = euclideanDivideFemtoToNano(totalFemto);
    expect(nano.toString()).toBe('937500');
    expect(carryFemto).toBe(0n);

    // Sub-femto fraction rejected!
    expect(() => ratePer1MToFemtoPerToken('0.075', '1.000000001')).toThrow(RangeError);
    expect(() => ratePer1MToFemtoPerToken('0.0000000001')).toThrow(RangeError);
  });

  it('preserves precision well above Number.MAX_SAFE_INTEGER (2^53)', () => {
    const huge = 900_000_000_000_000_000_001n; // > 2^53
    const { nano, carryFemto } = euclideanDivideFemtoToNano(huge);
    expect(nano * FEMTO_PER_NANO + carryFemto).toBe(huge);
    expect(carryFemto).toBe(1n);
    expect(floorFemtoToNano(huge)).toBe(nano);
    expect(ceilFemtoToNano(huge)).toBe(nano + 1n);
  });

  it('enforces Euclidean remainder bounds for negative values', () => {
    const neg = -1n;
    const { nano, carryFemto } = euclideanDivideFemtoToNano(neg);
    expect(nano).toBe(-1n);
    expect(carryFemto).toBe(999_999n);
    expect(nano * FEMTO_PER_NANO + carryFemto).toBe(neg);
    expect(carryFemto >= 0n && carryFemto < FEMTO_PER_NANO).toBe(true);
  });

  it('computes deterministic UTF-8 byte upper bound for Cyrillic, CJK, and tools and uses worst input rate', () => {
    const payload = {
      system: 'Привет мир! 你好世界! 🚀',
      messages: [
        { role: 'user', content: 'Тест токенизации и проверка границ 中文' },
      ],
      tools: [
        { name: 'search', schema: { type: 'object', properties: { q: { type: 'string' } } } },
      ],
    };
    const res = computeHardInputCeilingFemto({
      model: 'gpt-4o',
      provider: 'openai',
      canonicalSerializedRequest: payload,
      messageCount: 1,
      toolCount: 1,
      pinnedMaxTokens: 100,
      maxReasoningTokens: 50,
      rates: {
        uncachedInputFemtoPerToken: 100n,
        // Intentionally higher cachedInput rate to prove max() is picked:
        cacheReadFemtoPerToken: 500n,
        cacheWrite5mFemtoPerToken: 200n,
        cacheWrite1hFemtoPerToken: 300n,
        visibleOutputFemtoPerToken: 400n,
        reasoningOutputFemtoPerToken: 700n,
      },
    });
    expect(res.boundSource).toBe('utf8_byte_upper_bound');
    expect(res.worstInputRateFemto).toBe(500n);
    expect(res.worstOutputRateFemto).toBe(700n);
    expect(res.outputCeilingFemto).toBe(150n * 700n);
    expect(res.totalCeilingFemto).toBe(res.inputCeilingFemto + res.outputCeilingFemto);
    expect(res.inputTokenBound).toBeGreaterThan(64 * 3);
  });

  it('fails closed with KB_QUOTA_INPUT_BOUND_UNAVAILABLE for multimodal payloads lacking preflight count in hard mode', () => {
    try {
      computeHardInputCeilingFemto({
        model: 'gpt-4o',
        provider: 'openai',
        canonicalSerializedRequest: '{"image":"..."}',
        messageCount: 1,
        hasMultimodalOrBinary: true,
        pinnedMaxTokens: 100,
        rates: {
          uncachedInputFemtoPerToken: 100n,
          visibleOutputFemtoPerToken: 200n,
        },
        mode: 'hard',
      });
      throw new Error('Expected KB_QUOTA_INPUT_BOUND_UNAVAILABLE');
    } catch (err) {
      expect(err).toBeInstanceOf(ErrorEnvelopeError);
      expect((err as ErrorEnvelopeError).envelope.code).toBe(
        'KB_QUOTA_INPUT_BOUND_UNAVAILABLE',
      );
    }

    // Warn mode allows without preflight count.
    const warnBound = computeHardInputCeilingFemto({
      model: 'gpt-4o',
      provider: 'openai',
      canonicalSerializedRequest: '{"image":"..."}',
      messageCount: 1,
      hasMultimodalOrBinary: true,
      pinnedMaxTokens: 100,
      rates: {
        uncachedInputFemtoPerToken: 100n,
        visibleOutputFemtoPerToken: 200n,
      },
      mode: 'warn',
    });
    expect(warnBound.boundSource).toBe('utf8_byte_upper_bound');
  });

  it('enforces the 187 nano_usd hard-cap boundary blocking a second 93.75 nano_usd call with 0 written rows', async () => {
    const docs = new InMemoryDocumentDatabase();
    const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
    const engine = new QuotaGovernanceEngine({ docs, now: () => nowMs });
    const callCost = ratePer1MToFemtoPerToken('0.075', '1.25'); // 93_750_000n

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-1',
      projectId: 'prj-1',
      scopeType: 'user',
      scopeId: 'usr-vasya',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '187', // 187_000_000n femto_usd
      nowMs,
    });

    // Call 1 admitted & settled at 93.75 nano_usd (93_750_000n femto_usd).
    const r1 = await engine.admitAndReserve({
      billing: makeBilling(),
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: callCost,
      pricingRevision: 'p1',
      nowMs,
    });
    expect(r1.reservation).not.toBeNull();
    const d1 = await engine.authorizeDispatchAttempt({
      reservationId: r1.reservation!.reservationId,
      expectedOwnerEpoch: 0,
      nowMs,
    });
    const s1 = await engine.settleReservation({
      reservationId: d1.reservationId,
      expectedState: 'dispatched',
      expectedOwnerEpoch: d1.ownerEpoch,
      expectedAttemptEpoch: d1.activeAttemptEpoch,
      settledFemto: callCost,
      nowMs,
    });
    expect(s1.status).toBe('settled');

    const receiptsBefore = await docs.count(QUOTA_COLLECTIONS.usageReceipts, {});
    const eventsBefore = await docs.count(QUOTA_COLLECTIONS.ledgerEvents, {});

    // Call 2 needs 93_750_000n femto_usd, but available is 187_000_000n - 93_750_000n = 93_250_000n!
    let caught: unknown;
    try {
      await engine.admitAndReserve({
        billing: makeBilling(),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: callCost,
        pricingRevision: 'p1',
        nowMs,
      });
    } catch (err) {
      caught = err;
    }

    expect(isQuotaExceededError(caught)).toBe(true);
    // 0 receipt rows & 0 event rows written on hard 429 denial!
    expect(await docs.count(QUOTA_COLLECTIONS.usageReceipts, {})).toBe(receiptsBefore);
    expect(await docs.count(QUOTA_COLLECTIONS.ledgerEvents, {})).toBe(eventsBefore);
  });

  it('builds canonical 5-part scope keys, UTC windows, hierarchy chains, presets, and redaction', () => {
    expect(
      buildScopeKey({
        installationId: 'i1',
        tenantId: 't1',
        projectId: 'p1',
        scopeType: 'installation',
        scopeId: 'ignored',
      }),
    ).toBe('inst:i1|ten:_all|prj:_all|kind:installation|id:_all');

    expect(
      buildScopeKey({
        installationId: 'i1',
        tenantId: 't1',
        projectId: '_platform',
        scopeType: 'app',
        scopeId: 'app-1',
      }),
    ).toBe('inst:i1|ten:t1|prj:_org|kind:app|id:app-1');

    const ts = Date.UTC(2027, 0, 15, 14, 37, 22);
    expect(buildUtcWindowBucketKey('minute', ts)).toBe('2027-01-15T14:37');
    expect(buildUtcWindowBucketKey('hour', ts)).toBe('2027-01-15T14');
    expect(buildUtcWindowBucketKey('day', ts)).toBe('2027-01-15');
    expect(buildUtcWindowBucketKey('calendar_month', ts)).toBe('2027-01');
    expect(buildUtcWindowBucketKey('per_execution', ts, 'exec-9')).toBe('per_execution:exec-9');
    expect(getNextUtcResetIso('day', ts)).toBe('2027-01-16T00:00:00.000Z');
    expect(getNextUtcResetIso('calendar_month', ts)).toBe('2027-02-01T00:00:00.000Z');

    // Org-wide app skips project scope!
    const orgAppChain = buildHierarchyChain(
      makeBilling({ subjectKind: 'app', subjectId: 'app-1', projectId: '_platform' }),
    );
    expect(orgAppChain.map((c) => c.scopeType)).toEqual(['app', 'tenant', 'installation']);

    // Presets match ADR-0075 table verbatim.
    expect(QUOTA_PRESETS['monitor-only'].policies).toHaveLength(5);
    expect(QUOTA_PRESETS['balanced-team'].policies[0]?.limitCanonical).toBe(
      (250n * NANO_PER_USD).toString(),
    );
    expect(QUOTA_PRESETS['strict-sandbox'].policies[4]?.limitCanonical).toBe(
      (2n * 1024n * 1024n * 1024n).toString(),
    );

    const details = {
      scopeType: 'tenant' as const,
      scopeId: 'ten-secret',
      resource: 'llm' as const,
      metric: 'ai.cost_nano_usd' as const,
      window: 'calendar_month' as const,
      effectiveLimit: '250000000000',
      settled: '249000000000',
      held: '0',
      available: '1000000000',
      resetsAt: '2027-02-01T00:00:00.000Z',
      parentHealth: 'approaching' as const,
      retryable: false as const,
      recoveryActions: ['request_boost'],
    };
    const redacted = redactQuotaDetailsForCaller(details, false);
    expect(redacted.scopeId).toBeUndefined();
    expect(redacted.effectiveLimit).toBeUndefined();
    expect(redacted.settled).toBeUndefined();
    expect(redacted.parentHealth).toBe('approaching');

    const env = createQuotaExceededEnvelope(redacted);
    expect(isQuotaExceededError(new ErrorEnvelopeError(env))).toBe(true);
    expect(isQuotaExceededError(env)).toBe(true);
    expect(isQuotaExceededError(new Error('nope'))).toBe(false);
  });

  it('supports Class-C KV burst limiting, credential revocation release, local cache invalidation, and monotonic undo', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    let dataVersion = 1;
    const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
    const engine = new QuotaGovernanceEngine({
      docs,
      kv,
      now: () => nowMs,
      checkDataVersion: () => dataVersion,
      volatileKv: false,
    });

    // Local fast path caches activePolicies === 0 and invalidates on dataVersion bump.
    const localBilling = makeBilling({ mode: 'local' });
    const fp1 = await engine.admitAndReserve({
      billing: localBilling,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 1000n,
      pricingRevision: 'p1',
      nowMs,
    });
    expect(fp1.fastPath).toBe(false);
    const fp2 = await engine.admitAndReserve({
      billing: localBilling,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 1000n,
      pricingRevision: 'p1',
      nowMs,
    });
    expect(fp2.fastPath).toBe(true);
    dataVersion = 2;
    const fp3 = await engine.admitAndReserve({
      billing: localBilling,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 1000n,
      pricingRevision: 'p1',
      nowMs,
    });
    expect(fp3.fastPath).toBe(false);

    // Burst limit check.
    const b1 = await engine.checkBurstLimit({
      scopeKey: 's1',
      resource: 'llm',
      metric: 'llm.rpm',
      limit: 1,
      nowMs,
    });
    expect(b1.allowed).toBe(true);
    const b2 = await engine.checkBurstLimit({
      scopeKey: 's1',
      resource: 'llm',
      metric: 'llm.rpm',
      limit: 1,
      nowMs,
    });
    expect(b2.allowed).toBe(false);

    // Preset apply + monotonic undo (revision strictly increases!).
    const applied = await engine.applyPreset({
      installationId: 'inst-1',
      tenantId: 'ten-1',
      presetId: 'balanced-team',
      actorId: 'admin-1',
      nowMs,
    });
    const undone = await engine.undoPolicyRevision({
      installationId: 'inst-1',
      tenantId: 'ten-1',
      targetSnapshot: applied.previousSnapshot,
      actorId: 'admin-1',
      nowMs: nowMs + 1000,
    });
    expect(undone.policyRevision).toBeGreaterThan(applied.policyRevision);

    // Unpriced model denied on hard policy.
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-1',
      projectId: 'prj-1',
      scopeType: 'project',
      scopeId: 'prj-1',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000',
      nowMs,
    });
    await expect(
      engine.admitAndReserve({
        billing: makeBilling(),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 100n,
        pricingRevision: 'p1',
        model: 'mystery-model',
        isPriced: false,
        nowMs,
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_QUOTA_UNPRICED_MODEL' },
    });

    // Already-exhausted hard policy ($0) takes precedence over unpriced model error so recovery UX triggers.
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-1',
      projectId: 'prj-exhausted',
      scopeType: 'project',
      scopeId: 'prj-exhausted',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '0',
      nowMs,
    });
    await expect(
      engine.admitAndReserve({
        billing: makeBilling({ projectId: 'prj-exhausted', operationId: 'op-exhausted' }),
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 0n,
        pricingRevision: 'p1',
        model: 'mystery-model',
        isPriced: false,
        nowMs,
      }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));

    // Revoked credential releases hold in tx_dispatch with 0 upstream liability.
    const r = await engine.admitAndReserve({
      billing: makeBilling(),
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 500_000_000n,
      pricingRevision: 'p1',
      nowMs,
    });
    await expect(
      engine.authorizeDispatchAttempt({
        reservationId: r.reservation!.reservationId,
        expectedOwnerEpoch: 0,
        nowMs,
        verifyActiveCredential: () => ({ ok: false, status: 401, reason: 'token_revoked' }),
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_REQUIRED' },
    });
    const bal = (await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {}))[0]!;
    expect(bal.heldFemto).toBe('0');
  });
});

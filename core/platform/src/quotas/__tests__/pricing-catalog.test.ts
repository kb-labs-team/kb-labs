/**
 * @module @kb-labs/core-platform/quotas/__tests__/pricing-catalog.test
 *
 * Unit & integration coverage for ADR-0076 Rev 11 / S-505:
 * - Precedence: override > config > trusted provider costUsd > builtin > fallback_max > unknown
 * - Provider-aware key `(installationId, resource, providerKey, modelPattern)`
 * - Exact > dated snapshot > longest literal prefix (>= 2 chars)
 * - Disjoint 6-bucket LLM token normalizer & exact BigInt calculator
 * - Strict string-only decimal validation (`0.000000001` = 1 femto_usd/token, > $10,000 rejected)
 * - `tx1` revision validation (`409 KB_QUOTA_PRICING_REVISION_CONFLICT`)
 * - Immutable pinned `PricingDecision` across mid-flight edits & manual receipt corrections
 * - Explicit free vs exhausted monetary budget (`ai.cost_nano_usd`)
 * - `If-Match`/`expectedRevision` CAS (`412`) & `restore_builtin_tombstone`
 * - Bounded, tenant-isolated `quota_unpriced_observations`
 */

import { describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase } from '../../inmemory/adapters/document-database.js';
import { ErrorEnvelopeError } from '../../error-envelope/types.js';
import {
  PricingCatalogService,
  QuotaGovernanceEngine,
  calculateExactPricingChargeFemto,
  compileRatesPer1MUsd,
  computeSampleCostPreviewFemto,
  formatFemtoUsdExact,
  normalizeDisjointLlmUsage,
  parseProviderCostUsdToFemto,
  validateModelOrPattern,
  validateRateStringPer1MUsd,
  type BillingContext,
} from '../index.js';

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return {
    installationId: 'inst-1',
    mode: 'secured',
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    subjectKind: 'user',
    subjectId: 'user-1',
    credentialKind: 'browser-session',
    credentialId: 'sess-1',
    executingPluginId: '@kb-labs/agents',
    executionId: 'exec-1',
    operationId: `op-${Math.random().toString(36).slice(2)}`,
    fundingClass: 'caller',
    settlementOwner: true,
    ...overrides,
  };
}

describe('S-505 PricingCatalogService & exact calculator', () => {
  // case: S-505.1, S-505.11
  it('validates strict string decimals and model/prefix patterns', () => {
    const minPos = validateRateStringPer1MUsd('0.000000001', 'input');
    expect(minPos.femtoPerToken).toBe(1n);

    expect(() => validateRateStringPer1MUsd(-1, 'input')).toThrow(ErrorEnvelopeError);
    expect(() => validateRateStringPer1MUsd('-0.1', 'input')).toThrow(ErrorEnvelopeError);
    expect(() => validateRateStringPer1MUsd('1e-5', 'input')).toThrow(ErrorEnvelopeError);
    expect(() => validateRateStringPer1MUsd('0.0000000001', 'input')).toThrow(ErrorEnvelopeError);
    expect(() => validateRateStringPer1MUsd('10000.01', 'input')).toThrow(ErrorEnvelopeError);

    expect(() => validateModelOrPattern('*', { allowPattern: true })).toThrow(ErrorEnvelopeError);
    expect(() => validateModelOrPattern('a*', { allowPattern: true })).toThrow(ErrorEnvelopeError);
    expect(() => validateModelOrPattern('gpt-*-mini', { allowPattern: true })).toThrow(ErrorEnvelopeError);
    expect(() => validateModelOrPattern('ollama/*', { allowPattern: false })).toThrow(ErrorEnvelopeError);

    const pat = validateModelOrPattern('ollama/*', { allowPattern: true });
    expect(pat.isPattern).toBe(true);
    expect(pat.prefix).toBe('ollama/');

    const preview = computeSampleCostPreviewFemto(
      'llm',
      compileRatesPer1MUsd('llm', { input: '0.15', output: '0.60' }).ratesFemto,
    );
    expect(formatFemtoUsdExact(preview)).toBe('$0.0027');

    // Tiny positive rate must never display as $0.00
    const tinyPreview = computeSampleCostPreviewFemto(
      'embeddings',
      compileRatesPer1MUsd('embeddings', { input: '0.000000001' }).ratesFemto,
    );
    expect(tinyPreview).toBe(10_000n);
    expect(formatFemtoUsdExact(tinyPreview)).not.toBe('$0');
    expect(formatFemtoUsdExact(tinyPreview)).not.toBe('$0.00');
  });

  // case: S-505.9
  it('normalizes inclusive/disjoint 6-bucket LLM usage and preserves 15-digit provider costUsd', () => {
    const disjoint = normalizeDisjointLlmUsage({
      promptTokens: 1_000,
      cacheReadTokens: 800,
      cacheWrite5mTokens: 50,
      cacheWrite1hTokens: 25,
      completionTokens: 400,
      reasoningTokens: 150,
    });
    expect(disjoint).toEqual({
      uncachedInputTokens: 200,
      cachedReadTokens: 800,
      cacheWrite5mTokens: 50,
      cacheWrite1hTokens: 25,
      visibleOutputTokens: 250,
      reasoningOutputTokens: 150,
    });

    const rates = compileRatesPer1MUsd('llm', {
      input: '10',
      cachedInput: '1',
      cacheWrite5m: '12.5',
      cacheWrite1h: '20',
      output: '30',
      reasoningOutput: '40',
    }).ratesFemto;

    const charge = calculateExactPricingChargeFemto({
      decision: {
        schemaVersion: 1,
        catalogRevision: '1',
        builtinCatalogVersion: '2027.01.1',
        providerKey: 'openai',
        resolvedModel: 'gpt-4o',
        resource: 'llm',
        source: 'override',
        isPriced: true,
        isFree: false,
        ratesFemto: rates,
        providerCostPolicy: 'ignore',
      },
      llmUsage: disjoint,
      providerCostUsd: '0.000000000123456',
    });
    // 200*10 + 800*1 + 50*12.5 + 25*20 + 250*30 + 150*40 = 2000+800+625+500+7500+6000 = 17425 ($/1M) = 17,425,000,000,000 femto
    expect(charge.settledFemto).toBe(17_425_000_000_000n);
    expect(charge.effectiveSource).toBe('override');
    expect(charge.reportedProviderCostFemto).toBe('123456');

    const subNano = parseProviderCostUsdToFemto('0.000000000000007');
    expect(subNano?.costFemto).toBe(7n);
  });

  // case: S-505.6, S-505.7, S-505.12
  it('enforces precedence, provider-aware keys, CAS 412, and restore_builtin tombstones', async () => {
    const docs = new InMemoryDocumentDatabase();
    const catalog = new PricingCatalogService({ docs, installationId: 'inst-1' });

    await catalog.seedFromConfig({
      llm: { 'gpt-4o': { input: 2.0, output: 8.0 } },
    });

    const configResolved = await catalog.resolve({
      resource: 'llm',
      providerKey: 'openai',
      model: 'gpt-4o',
    });
    expect(configResolved.source).toBe('config');
    expect(configResolved.providerCostPolicy).toBe('ignore');

    // Override beats config & provider; provider-specific rule beats global '*'
    const listBefore = await catalog.listEntries();
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'vibeproxy',
      model: 'gpt-4o',
      ratesPer1MUsd: { input: '3.00', output: '12.00' },
      expectedRevision: listBefore.catalogRevision,
      actorId: 'admin',
    });
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'ollama',
      pattern: 'ollama/*',
      isFree: true,
      actorId: 'admin',
    });

    const vp = await catalog.resolve({ resource: 'llm', providerKey: 'vibeproxy', model: 'gpt-4o' });
    expect(vp.source).toBe('override');
    expect(vp.ratesPer1MUsd?.input).toBe('3.00');

    // Paid override ignores provider costUsd: 0
    const paidCalc = calculateExactPricingChargeFemto({
      decision: vp,
      llmUsage: {
        uncachedInputTokens: 1_000_000,
        cachedReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        visibleOutputTokens: 0,
        reasoningOutputTokens: 0,
      },
      providerCostUsd: '0',
    });
    expect(paidCalc.settledFemto).toBe(3_000_000_000_000_000n);
    expect(paidCalc.effectiveSource).toBe('override');
    expect(paidCalc.reportedProviderCostFemto).toBe('0');

    // Free override ignores provider costUsd > 0 while preserving reportedProviderCostFemto
    const freeRes = await catalog.resolve({ resource: 'llm', providerKey: 'ollama', model: 'ollama/llama3' });
    expect(freeRes.isFree).toBe(true);
    const freeCalc = calculateExactPricingChargeFemto({
      decision: freeRes,
      llmUsage: {
        uncachedInputTokens: 1000,
        cachedReadTokens: 0,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
        visibleOutputTokens: 1000,
        reasoningOutputTokens: 0,
      },
      providerCostUsd: '0.025',
    });
    expect(freeCalc.settledFemto).toBe(0n);
    expect(freeCalc.reportedProviderCostFemto).toBe('25000000000000');

    // Stale CAS revision throws 412 KB_QUOTA_PRICING_PRECONDITION_FAILED
    await expect(
      catalog.upsertRule({
        resource: 'llm',
        providerKey: 'openai',
        model: 'gpt-4o',
        ratesPer1MUsd: { input: '9', output: '9' },
        expectedRevision: listBefore.catalogRevision,
        actorId: 'admin',
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_QUOTA_PRICING_PRECONDITION_FAILED' },
    });

    // restore_builtin tombstone suppresses config_seed across re-seed
    await catalog.deleteOrResetRule({
      resource: 'llm',
      providerKey: '*',
      model: 'gpt-4o',
      mode: 'restore_builtin',
      actorId: 'admin',
    });
    await catalog.seedFromConfig({
      llm: { 'gpt-4o': { input: 2.0, output: 8.0 } },
    });
    const afterTombstone = await catalog.resolve({
      resource: 'llm',
      providerKey: 'openai',
      model: 'gpt-4o',
    });
    expect(afterTombstone.source).toBe('builtin');
    expect(afterTombstone.ratesPer1MUsd?.input).toBe('2.50');
  });

  // case: S-505.4, S-505.5, S-505.8, S-505.13
  it('validates pricing revision in tx1, allows free models on exhausted USD budget, and isolates unpriced observations per tenant', async () => {
    const docs = new InMemoryDocumentDatabase();
    const engine = new QuotaGovernanceEngine({ docs });
    const catalog = engine.getPricingCatalog('inst-1');
    const billingA = makeBilling({ tenantId: 'tenant-a' });
    const billingB = makeBilling({ tenantId: 'tenant-b', subjectId: 'user-b' });

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '0',
      unpricedModelPolicy: 'deny',
    });

    const staleDecision = await catalog.resolve({
      resource: 'llm',
      providerKey: 'ollama',
      model: 'ollama/qwen',
    });
    expect(staleDecision.isPriced).toBe(false);

    // Commit a new free rule bumping pricing revision
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'ollama',
      pattern: 'ollama/*',
      isFree: true,
      actorId: 'admin',
    });

    // Stale decision fails inside tx1 with 409 KB_QUOTA_PRICING_REVISION_CONFLICT
    await expect(
      engine.admitAndReserve({
        billing: billingA,
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 0n,
        pricingRevision: staleDecision.catalogRevision,
        pricingDecision: staleDecision,
        model: 'ollama/qwen',
        provider: 'ollama',
        isPriced: true,
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_QUOTA_PRICING_REVISION_CONFLICT' },
    });

    // Fresh free decision succeeds even though monetary budget is $0 (exhausted)
    const freshFree = await catalog.resolve({
      resource: 'llm',
      providerKey: 'ollama',
      model: 'ollama/qwen',
    });
    const freeRes = await engine.admitAndReserve({
      billing: billingA,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 0n,
      pricingRevision: freshFree.catalogRevision,
      pricingDecision: freshFree,
      model: 'ollama/qwen',
      provider: 'ollama',
      isPriced: true,
    });
    expect(freeRes.admitted).toBe(true);
    expect(freeRes.reservation?.pricingDecision?.isFree).toBe(true);

    // Hard deny on unknown model in tenant A records tenant-scoped observation
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      scopeType: 'tenant',
      scopeId: 'tenant-a',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '10000000000',
      unpricedModelPolicy: 'deny',
    });
    await expect(
      engine.admitAndReserve({
        billing: billingA,
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        requestedHoldFemto: 0n,
        pricingRevision: freshFree.catalogRevision,
        model: 'private-secret-model-a',
        provider: 'custom',
        isPriced: false,
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_QUOTA_UNPRICED_MODEL' },
    });

    const obsA = await catalog.listUnpricedObservations(billingA.tenantId);
    const obsB = await catalog.listUnpricedObservations(billingB.tenantId);
    expect(obsA.map((o) => o.model)).toContain('private-secret-model-a');
    expect(obsB).toHaveLength(0);

    // Pricing the model immediately clears it from unresolved observations
    await catalog.upsertRule({
      resource: 'llm',
      providerKey: 'custom',
      model: 'private-secret-model-a',
      ratesPer1MUsd: { input: '1.00', output: '2.00' },
      actorId: 'admin',
    });
    const obsAAfter = await catalog.listUnpricedObservations(billingA.tenantId);
    expect(obsAAfter).toHaveLength(0);
  });

  // Regression tests for Astra Gate 4 findings (P2 #12, P1 #6, P2 #13)
  it('parses scientific-notation provider costs and nested disjoint providerUsage accurately', () => {
    expect(parseProviderCostUsdToFemto(0.0000001)).toEqual({
      costUsdString: '0.0000001',
      costFemto: 100_000_000n,
    });
    expect(parseProviderCostUsdToFemto('2.5e-6')).toEqual({
      costUsdString: '0.0000025',
      costFemto: 2_500_000_000n,
    });

    const disjoint = normalizeDisjointLlmUsage({
      promptTokens: 100,
      cacheReadTokens: 100,
      completionTokens: 40,
      providerUsage: {
        promptIncludesCacheRead: false,
        cacheWrite1hTokens: 7,
        reasoningTokens: 10,
      },
    });
    expect(disjoint).toEqual({
      uncachedInputTokens: 100,
      cachedReadTokens: 100,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 7,
      visibleOutputTokens: 30,
      reasoningOutputTokens: 10,
    });

    const vibeProxyTotalPrompt = normalizeDisjointLlmUsage({
      promptTokens: 140,
      cacheReadTokens: 25,
      cacheWriteTokens: 15,
      completionTokens: 40,
      providerUsage: {
        uncachedInputTokens: 100,
        promptIncludesCacheRead: true,
        promptIncludesCacheWrite: true,
        cacheWrite5mTokens: 10,
        cacheWrite1hTokens: 5,
        reasoningTokens: 9,
      },
    });
    expect(vibeProxyTotalPrompt).toEqual({
      uncachedInputTokens: 100,
      cachedReadTokens: 25,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      visibleOutputTokens: 31,
      reasoningOutputTokens: 9,
    });

    const fallbackSubtractBoth = normalizeDisjointLlmUsage({
      promptTokens: 140,
      cacheReadTokens: 25,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      completionTokens: 40,
      providerUsage: {
        promptIncludesCacheRead: true,
        promptIncludesCacheWrite: true,
        reasoningTokens: 9,
      },
    });
    expect(fallbackSubtractBoth).toEqual(vibeProxyTotalPrompt);
  });

  it('rejects malformed non-string pricing fields and invalid delete mode with typed 400 errors', async () => {
    const docs = new InMemoryDocumentDatabase();
    const catalog = new PricingCatalogService({ docs, installationId: 'inst-val' });

    await expect(
      catalog.upsertRule({
        resource: 'llm',
        model: 123 as unknown as string,
        ratesPer1MUsd: { input: '1', output: '2' },
        actorId: 'admin',
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_QUOTA_INVALID_PRICING_RATE' },
    });

    await expect(
      catalog.deleteOrResetRule({
        resource: 'llm',
        model: 'gpt-6-luna',
        mode: 'invalid_mode' as 'remove_override',
        actorId: 'admin',
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_QUOTA_INVALID_PRICING_RATE' },
    });
  });
});

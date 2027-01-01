import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorEnvelopeError,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  type ILLM,
  type ILLMRouter,
  type LLMOptions,
  type LLMResponse,
  type QuotaBalanceRecord,
  type QuotaReservationRecord,
  type QuotaUsageReceiptRecord,
} from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { setPlatformQuotaMetadata } from '@kb-labs/plugin-runtime';

const mockState = vi.hoisted(() => ({
  llm: undefined as ILLM | undefined,
  documentDatabase: undefined as InMemoryDocumentDatabase | undefined,
  kvStore: undefined as InMemoryKVStore | undefined,
}));

const mockPlatform = vi.hoisted(() => ({
  get logger() {
    return new NoOpLogger();
  },
  get llm() {
    return mockState.llm;
  },
  get documentDatabase() {
    return mockState.documentDatabase;
  },
  get kvStore() {
    return mockState.kvStore;
  },
}));

vi.mock('@kb-labs/core-runtime', () => ({
  platform: mockPlatform,
}));

import { runGovernedLlmComplete } from '../governed-llm.js';

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);
const INTERNAL_SECRET = 'governed-llm-test-secret';
const SAVED_ENV = {
  GATEWAY_INTERNAL_SECRET: process.env.GATEWAY_INTERNAL_SECRET,
  KB_SECURED_MODE: process.env.KB_SECURED_MODE,
  KB_TOPOLOGY: process.env.KB_TOPOLOGY,
  KB_MCP_AUTH_MODE: process.env.KB_MCP_AUTH_MODE,
  KB_INSTALLATION_ID: process.env.KB_INSTALLATION_ID,
};

function makeLlm(overrides: Partial<ILLM> & { model?: string } = {}): ILLM & { model?: string } {
  return {
    model: 'gpt-4o',
    complete: vi.fn(async (): Promise<LLMResponse> => ({
      content: 'hello',
      model: 'gpt-4o',
      usage: { promptTokens: 20, completionTokens: 10 },
    })),
    stream: vi.fn(),
    ...overrides,
  };
}

async function createEngine() {
  const docs = new InMemoryDocumentDatabase();
  const kv = new InMemoryKVStore();
  const engine = new QuotaGovernanceEngine({
    docs,
    kv,
    logger: new NoOpLogger(),
    now: () => NOW_MS,
  });
  await engine.ensureCollections();
  return { docs, kv, engine };
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function seedLlmPolicies(
  engine: QuotaGovernanceEngine,
  opts: {
    tenantId?: string;
    projectId?: string;
    scopeType?: 'tenant' | 'project';
    tokenLimit?: string;
    costLimitNano?: string;
    unpricedModelPolicy?: 'deny' | 'configured_max_rate';
    maxFallbackRatePer1MUsd?: string;
  } = {},
) {
  const tenantId = opts.tenantId ?? 'local';
  const projectId = opts.projectId ?? '_org';
  const scopeType = opts.scopeType ?? 'tenant';
  const scopeId = scopeType === 'project' ? projectId : tenantId;

  await engine.upsertPolicy({
    installationId: 'inst-gov',
    tenantId,
    projectId,
    scopeType,
    scopeId,
    resource: 'llm',
    metric: 'llm.tokens',
    window: 'day',
    mode: 'hard',
    limitCanonical: opts.tokenLimit ?? '1000000',
  });
  await engine.upsertPolicy({
    installationId: 'inst-gov',
    tenantId,
    projectId,
    scopeType,
    scopeId,
    resource: 'llm',
    metric: 'ai.cost_nano_usd',
    window: 'day',
    mode: 'hard',
    limitCanonical: opts.costLimitNano ?? '10000000000', // $10
    ...(opts.unpricedModelPolicy ? { unpricedModelPolicy: opts.unpricedModelPolicy } : {}),
    ...(opts.maxFallbackRatePer1MUsd ? { maxFallbackRatePer1MUsd: opts.maxFallbackRatePer1MUsd } : {}),
  });
}

describe('runGovernedLlmComplete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.llm = undefined;
    mockState.documentDatabase = undefined;
    mockState.kvStore = undefined;
    delete process.env.GATEWAY_INTERNAL_SECRET;
    delete process.env.KB_SECURED_MODE;
    delete process.env.KB_TOPOLOGY;
    delete process.env.KB_MCP_AUTH_MODE;
    process.env.KB_INSTALLATION_ID = 'inst-gov';
  });

  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it('throws when no LLM adapter is available', async () => {
    await expect(
      runGovernedLlmComplete({ prompt: 'hi', operation: 'test-op' }),
    ).rejects.toThrow('LLM adapter not available');
  });

  it('admits, pins maxTokens/retry fence, settles priced usage and explicit costUsd', async () => {
    const { docs, engine } = await createEngine();
    await seedLlmPolicies(engine);
    const complete = vi.fn(
      async (
        _prompt: string,
        _opts?: LLMOptions & Partial<LLMOptionsWithHook>,
      ): Promise<LLMResponse> => ({
        content: 'done',
        model: 'gpt-4o',
        usage: { promptTokens: 100, completionTokens: 50 },
        costUsd: 0.0025,
      }),
    );
    const llm = makeLlm({ complete });

    const response = await runGovernedLlmComplete({
      prompt: 'summarize logs',
      options: { maxTokens: 250, systemPrompt: 'be concise' },
      operation: 'logs-summarize',
      quotaEngine: engine,
      llm,
      now: () => NOW_MS,
    });

    expect(response.content).toBe('done');
    expect(complete).toHaveBeenCalledTimes(1);
    const passedOpts = complete.mock.calls[0]?.[1];
    expect(passedOpts).toMatchObject({
      maxTokens: 250,
      requireZeroLiabilityForRetry: true,
    });
    expect(typeof passedOpts?.beforeUpstreamAttempt).toBe('function');

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations).toHaveLength(2);
    expect(reservations.every((r) => r.state === 'settled')).toBe(true);

    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {});
    const tokenReceipt = receipts.find((r) => r.metric === 'llm.tokens');
    const costReceipt = receipts.find((r) => r.metric === 'ai.cost_nano_usd');
    expect(tokenReceipt?.settledFemto).toBe('150');
    expect(costReceipt?.settledFemto).toBe('2500000000000'); // $0.0025 in femto USD
  });

  it('resolves model metadata via fallback chain: options.model -> llm.model -> router.resolve() -> platform metadata', async () => {
    const { docs, engine } = await createEngine();
    await seedLlmPolicies(engine, {
      unpricedModelPolicy: 'configured_max_rate',
      maxFallbackRatePer1MUsd: '5',
    });
    const admitSpy = vi.spyOn(engine, 'admitAndReserve');

    // 1. router.resolve() fallback when options.model and llm.model are unset
    const routerLlm: ILLM & Partial<ILLMRouter> = {
      complete: vi.fn(async () => ({
        content: 'router',
        model: 'custom-router-model',
        usage: { promptTokens: 10, completionTokens: 5 },
      })),
      stream: vi.fn(),
      resolve: () => ({
        adapter: {} as ILLM,
        provider: 'test',
        resource: 'llm',
        requestedTier: 'small',
        actualTier: 'small',
        adapted: false,
        model: 'custom-router-model',
      }),
    };

    await runGovernedLlmComplete({
      prompt: 'hi',
      operation: 'router-fallback',
      quotaEngine: engine,
      llm: routerLlm,
      now: () => NOW_MS,
    });

    expect(admitSpy.mock.calls.some(([args]) => args.model === 'custom-router-model')).toBe(true);

    // 2. platform metadata fallback when router.resolve() returns 'default'
    setPlatformQuotaMetadata(mockPlatform, {
      llmModel: 'meta-fallback-model',
      usagePricing: {
        llm: {
          'meta-fallback-model': {
            input: 10,
            output: 20,
          },
        },
      },
    });
    const bareLlm: ILLM & Partial<ILLMRouter> = {
      complete: vi.fn(async () => ({
        content: 'meta',
        model: 'meta-fallback-model',
        usage: { promptTokens: 100, completionTokens: 50 },
      })),
      stream: vi.fn(),
      resolve: () => ({
        adapter: {} as ILLM,
        provider: 'test',
        resource: 'llm',
        requestedTier: 'small',
        actualTier: 'small',
        adapted: false,
        model: 'default',
      }),
    };

    await runGovernedLlmComplete({
      prompt: 'hello meta',
      operation: 'meta-fallback',
      quotaEngine: engine,
      llm: bareLlm,
      now: () => NOW_MS,
    });

    expect(admitSpy.mock.calls.some(([args]) => args.model === 'meta-fallback-model')).toBe(true);
    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {});
    const metaCostReceipt = receipts.find(
      (r) => r.metric === 'ai.cost_nano_usd' && r.operationId.startsWith('meta-fallback-'),
    );
    expect(metaCostReceipt).toBeDefined();
    // 100 * $10/1M + 50 * $20/1M = $0.001 + $0.001 = $0.002 = 2_000_000_000_000 femto
    expect(metaCostReceipt?.settledFemto).toBe('2000000000000');

    // 3. options.model wins over llm.model
    const overrideLlm = makeLlm({ model: 'llm-prop-model' });
    await runGovernedLlmComplete({
      prompt: 'hello override',
      options: { model: 'explicit-option-model' },
      operation: 'override-model',
      quotaEngine: engine,
      llm: overrideLlm,
      now: () => NOW_MS,
    });
    expect(admitSpy.mock.calls.some(([args]) => args.model === 'explicit-option-model')).toBe(true);
  });

  it('settles unpriced model under configured_max_rate as finalized_conservative_ceiling', async () => {
    const { docs, engine } = await createEngine();
    await engine.upsertPolicy({
      installationId: 'inst-gov',
      tenantId: 'local',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'local',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '10000000000', // $10
      unpricedModelPolicy: 'configured_max_rate',
      maxFallbackRatePer1MUsd: '5',
    });

    const unpricedLlm = makeLlm({
      model: 'unpriced-custom-99',
      complete: vi.fn(async () => ({
        content: 'ok',
        model: 'unpriced-custom-99',
        usage: { promptTokens: 40, completionTokens: 60 },
      })),
    });

    await runGovernedLlmComplete({
      prompt: 'hello',
      operation: 'unpriced-op',
      quotaEngine: engine,
      llm: unpricedLlm,
      pricingConfig: { llm: {} },
      now: () => NOW_MS,
    });

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    const costRes = reservations.find((r) => r.metric === 'ai.cost_nano_usd');
    expect(costRes?.state).toBe('settled');

    const receipts = await docs.find<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {});
    const costReceipt = receipts.find((r) => r.metric === 'ai.cost_nano_usd');
    expect(costReceipt?.usageStatus).toBe('finalized_conservative_ceiling');
    expect(BigInt(costReceipt?.settledFemto ?? '0')).toBeGreaterThan(0n);

    const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {});
    const costBalance = balances.find((b) => b.metric === 'ai.cost_nano_usd');
    expect(BigInt(costBalance?.settledNano ?? '0')).toBeGreaterThan(0n);
  });

  it('throws KB_QUOTA_EXCEEDED without calling upstream LLM and releases prior token hold', async () => {
    const { docs, engine } = await createEngine();
    await seedLlmPolicies(engine, { costLimitNano: '1' }); // 1 nano USD — below gpt-4o hold

    const llm = makeLlm();
    let caught: unknown;
    try {
      await runGovernedLlmComplete({
        prompt: 'expensive prompt',
        options: { maxTokens: 500 },
        operation: 'exceeded-op',
        quotaEngine: engine,
        llm,
        now: () => NOW_MS,
      });
    } catch (err) {
      caught = err;
    }

    expect(isQuotaExceededError(caught)).toBe(true);
    expect(llm.complete).not.toHaveBeenCalled();

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    const tokenRes = reservations.find((r) => r.metric === 'llm.tokens');
    expect(tokenRes?.state).toBe('released');
  });

  it('releases on confirmed zero-liability errors and marks pending_reconciliation on ambiguous post-dispatch errors', async () => {
    const { docs, engine } = await createEngine();
    await seedLlmPolicies(engine);

    // 1. Confirmed zero-liability error (ECONNREFUSED)
    const zeroLiabErr = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    const llmZero = makeLlm({
      complete: vi.fn(async () => {
        throw zeroLiabErr;
      }),
    });

    await expect(
      runGovernedLlmComplete({
        prompt: 'zero liability test',
        operation: 'zero-liab',
        quotaEngine: engine,
        llm: llmZero,
        now: () => NOW_MS,
      }),
    ).rejects.toThrow('connection refused');

    // 2. Ambiguous upstream error -> pending_reconciliation
    const ambiguousLlm = makeLlm({
      complete: vi.fn(async () => {
        throw new Error('socket hang up mid-response');
      }),
    });

    await expect(
      runGovernedLlmComplete({
        prompt: 'ambiguous test',
        operation: 'ambiguous-op',
        quotaEngine: engine,
        llm: ambiguousLlm,
        now: () => NOW_MS,
      }),
    ).rejects.toThrow('socket hang up mid-response');

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    const zeroStates = reservations.filter((r) => r.operationId.startsWith('zero-liab-')).map((r) => r.state);
    const ambStates = reservations.filter((r) => r.operationId.startsWith('ambiguous-op-')).map((r) => r.state);
    expect(zeroStates).toEqual(['released', 'released']);
    expect(ambStates).toEqual(['pending_reconciliation', 'pending_reconciliation']);
  });

  it('enforces forwarded identity in secured mode and re-authorizes retries via beforeUpstreamAttempt', async () => {
    process.env.KB_SECURED_MODE = 'true';
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;

    const { docs, engine } = await createEngine();
    await seedLlmPolicies(engine, {
      tenantId: 'ten-sec',
      projectId: 'prj-sec',
      scopeType: 'project',
    });
    const llm = makeLlm({
      complete: vi.fn(
        async (
          _prompt: string,
          opts?: LLMOptions & Partial<LLMOptionsWithHook>,
        ): Promise<LLMResponse> => {
          await opts?.beforeUpstreamAttempt?.(2);
          return {
            content: 'retried-ok',
            model: 'gpt-4o',
            usage: { promptTokens: 15, completionTokens: 5 },
          };
        },
      ),
    });

    // Missing headers in secured mode -> KB_AUTH_FORBIDDEN
    await expect(
      runGovernedLlmComplete({
        prompt: 'no identity',
        operation: 'secured-missing',
        fundingClass: 'caller',
        quotaEngine: engine,
        llm,
        now: () => NOW_MS,
      }),
    ).rejects.toMatchObject({
      name: ErrorEnvelopeError.name,
      envelope: { code: 'KB_AUTH_FORBIDDEN' },
    });

    // Invalid secret -> KB_AUTH_FORBIDDEN
    await expect(
      runGovernedLlmComplete({
        prompt: 'bad secret',
        operation: 'secured-bad',
        headers: { 'x-internal-secret': 'wrong' },
        quotaEngine: engine,
        llm,
        now: () => NOW_MS,
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_FORBIDDEN' },
    });

    // Valid forwarded identity -> executes, re-authorizes retry attempt 2, settles under caller tenant/project
    const headers = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'usr-sec',
        namespaceId: 'ten-sec',
        projectId: 'prj-sec',
        tier: 'pro',
        permissions: ['llm:complete'],
      },
      INTERNAL_SECRET,
    );

    const res = await runGovernedLlmComplete({
      prompt: 'authorized prompt',
      operation: 'secured-ok',
      headers,
      quotaEngine: engine,
      llm,
      now: () => NOW_MS,
    });
    expect(res.content).toBe('retried-ok');

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    const secRes = reservations.filter((r) => r.operationId.startsWith('secured-ok-'));
    expect(secRes).toHaveLength(2);
    expect(secRes.every((r) => r.tenantId === 'ten-sec' && r.projectId === 'prj-sec')).toBe(true);
    expect(secRes.every((r) => r.state === 'settled')).toBe(true);
    expect(secRes.every((r) => r.activeAttemptEpoch >= 2)).toBe(true);
  });

  it('refuses ungoverned caller calls in secured mode when quotaEngine is unavailable, but allows unconfigured local fallback', async () => {
    const llm = makeLlm();

    // Local mode without documentDatabase -> calls llm directly
    const localRes = await runGovernedLlmComplete({
      prompt: 'local direct',
      operation: 'local-direct',
      llm,
    });
    expect(localRes.content).toBe('hello');

    // Secured mode without documentDatabase -> throws KB_RUNTIME_UNEXPECTED
    process.env.KB_SECURED_MODE = 'true';
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    await expect(
      runGovernedLlmComplete({
        prompt: 'secured direct',
        operation: 'secured-no-engine',
        fundingClass: 'caller',
        llm,
      }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_RUNTIME_UNEXPECTED' },
    });
  });
});

interface LLMOptionsWithHook {
  beforeUpstreamAttempt?: (attempt: number) => Promise<void>;
}

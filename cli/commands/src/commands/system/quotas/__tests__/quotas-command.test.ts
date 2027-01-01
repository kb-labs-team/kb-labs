import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, type CallerQuotaStatus, type QuotaPolicyRecord } from '@kb-labs/core-platform';
import { noopTraceContext, noopUI, type PluginContextV3 } from '@kb-labs/plugin-contracts';
import { GatewayApiError } from '@kb-labs/sdk/gateway';

const gatewayApiFetch = vi.hoisted(() => vi.fn());
const resolveActiveGateway = vi.hoisted(() => vi.fn());

vi.mock('@kb-labs/sdk/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/gateway')>()),
  gatewayApiFetch,
}));

vi.mock('@kb-labs/cli-runtime/gateway', () => ({
  resolveActiveGateway,
}));

import {
  quotasBoost,
  quotasGroup,
  quotasList,
  quotasPresetApply,
  quotasReconcile,
  quotasResetWindow,
  quotasSet,
  quotasStatus,
  quotasUnset,
} from '../index.js';
import {
  formatCompactUnit,
  formatDualUnit,
  parseBoostAmountToCanonical,
  parseLimitToCanonical,
  parseThresholds,
} from '../units.js';

interface CapturedIO {
  output: string[];
  errors: string[];
  hints: string[];
  json: unknown[];
}

function makeCtx(): { ctx: PluginContextV3; io: CapturedIO } {
  const io: CapturedIO = { output: [], errors: [], hints: [], json: [] };
  const ctx = {
    host: 'cli',
    requestId: 'quotas-test-req',
    pluginId: '@kb-labs/system',
    pluginVersion: '1.0.0',
    cwd: process.cwd(),
    ui: {
      ...noopUI,
      write: (value: string) => { io.output.push(value); },
      error: (value: string, opts?: { hint?: string }) => {
        io.errors.push(value);
        if (opts?.hint) { io.hints.push(opts.hint); }
      },
      json: (value: unknown) => { io.json.push(value); },
    },
    platform: {},
    runtime: { fs: {}, fetch: vi.fn(), env: vi.fn() },
    api: {},
    hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    trace: noopTraceContext,
  } as unknown as PluginContextV3;
  return { ctx, io };
}

function okResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function samplePolicy(overrides: Partial<QuotaPolicyRecord> = {}): QuotaPolicyRecord {
  return {
    id: 'pol-1',
    createdAt: 1798761600000,
    updatedAt: 1798761600000,
    policyId: 'pol-1',
    installationId: 'inst-1',
    tenantId: 'tenant-1',
    projectId: '_org',
    scopeType: 'tenant',
    scopeId: 'tenant-1',
    scopeKey: 'inst:inst-1|ten:tenant-1|prj:_org|kind:tenant|id:tenant-1',
    resource: 'llm',
    metric: 'ai.cost_nano_usd',
    window: 'day',
    mode: 'hard',
    limitCanonical: '25000000000',
    thresholdsPct: [50, 80, 100],
    unpricedModelPolicy: 'deny',
    revision: 3,
    ...overrides,
  };
}

beforeEach(() => {
  gatewayApiFetch.mockReset();
  resolveActiveGateway.mockReset().mockResolvedValue({
    gatewayUrl: 'http://127.0.0.1:4000',
    platformRoot: '/platform-root',
  });
});

describe('kb quotas registration', () => {
  it('exposes all 8 subcommands including nested preset apply on quotasGroup', () => {
    expect(quotasGroup.name).toBe('quotas');
    expect(quotasGroup.commands.map((cmd) => cmd.name).sort()).toEqual([
      'boost',
      'list',
      'reconcile',
      'reset-window',
      'set',
      'status',
      'unset',
    ]);
    const presetGroup = quotasGroup.subgroups?.find((group) => group.name === 'preset');
    expect(presetGroup).toBeDefined();
    expect(presetGroup?.commands.map((cmd) => cmd.name)).toEqual(['apply']);
  });
});

describe('dual-unit parsing and formatting', () => {
  it('parses USD, bytes, and count limits exactly using bigint math', () => {
    expect(parseLimitToCanonical('$25', 'ai.cost_nano_usd')).toBe('25000000000');
    expect(parseLimitToCanonical('25', 'ai.cost_nano_usd')).toBe('25000000000');
    expect(parseLimitToCanonical('25.50', 'ai.cost_nano_usd')).toBe('25500000000');
    expect(parseLimitToCanonical('25000000000nano', 'ai.cost_nano_usd')).toBe('25000000000');
    expect(parseLimitToCanonical('10GiB', 'storage.stored_bytes')).toBe('10737418240');
    expect(parseLimitToCanonical('1.5GiB', 'storage.stored_bytes')).toBe('1610612736');
    expect(parseLimitToCanonical('1048576', 'storage.stored_bytes')).toBe('1048576');
    expect(parseLimitToCanonical('250k', 'vectorStore.stored_vectors')).toBe('250000');
    expect(parseLimitToCanonical('250000', 'vectorStore.stored_vectors')).toBe('250000');
    expect(parseBoostAmountToCanonical('$10')).toBe('10000000000');
    expect(parseBoostAmountToCanonical('5GiB')).toBe('5368709120');
    expect(parseBoostAmountToCanonical('50k')).toBe('50000');
    expect(parseBoostAmountToCanonical('999')).toBe('999');
  });

  it('rejects invalid limits and thresholds', () => {
    expect(() => parseLimitToCanonical('0', 'ai.cost_nano_usd')).toThrow();
    expect(() => parseLimitToCanonical('-5', 'ai.cost_nano_usd')).toThrow();
    expect(() => parseLimitToCanonical('10apples', 'storage.stored_bytes')).toThrow();
    expect(() => parseLimitToCanonical('1.2k', 'vectorStore.stored_vectors')).not.toThrow();
    expect(parseThresholds('100,50,80,80')).toEqual([50, 80, 100]);
    expect(() => parseThresholds('0,80')).toThrow();
    expect(() => parseThresholds('120')).toThrow();
  });

  it('formats dual units calmly without float drift', () => {
    expect(formatCompactUnit('25000000000', 'ai.cost_nano_usd')).toBe('$25.00');
    expect(formatDualUnit('25000000000', 'ai.cost_nano_usd')).toBe('$25.00 (25,000,000,000 nano)');
    expect(formatDualUnit('10737418240', 'storage.stored_bytes')).toBe('10 GiB (10,737,418,240 B)');
    expect(formatDualUnit('250000', 'vectorStore.stored_vectors')).toBe('250k (250,000)');
  });
});

describe('kb quotas status', () => {
  const sampleStatus: CallerQuotaStatus = {
    items: [
      {
        scopeType: 'user',
        scopeId: 'usr-1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        effectiveLimit: '25000000000',
        settled: '12500000000',
        held: '1000000000',
        available: '11500000000',
        providerMismatchDebt: '0',
        policyOverage: '0',
        percentUsed: 54,
        resetsAt: '2027-01-02T00:00:00.000Z',
      },
    ],
    parentHealth: 'approaching',
    volatileKvWarning: true,
    evaluatedAtMs: 1798761600000,
  };

  it('renders calm human dual-unit status and matches API JSON schema in --json mode', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse(sampleStatus));
    const human = makeCtx();
    const humanCode = await quotasStatus.run(human.ctx, [], { project: 'proj-alpha' });

    expect(humanCode).toBe(0);
    expect(gatewayApiFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4000/api/v1/account/quotas?projectId=proj-alpha',
      expect.objectContaining({ method: 'GET' }),
      expect.objectContaining({ gatewayUrl: 'http://127.0.0.1:4000' }),
      'either',
    );
    const text = human.io.output.join('');
    expect(text).toContain('Settled $12.50');
    expect(text).toContain('Reserved $1.00');
    expect(text).toContain('Available $11.50');
    expect(text).toContain('25,000,000,000 nano');
    expect(text).toContain('2027-01-02T00:00:00.000Z');
    expect(text).toContain('approaching');
    expect(text).toContain('volatile KV');

    gatewayApiFetch.mockResolvedValueOnce(okResponse(sampleStatus));
    const json = makeCtx();
    const jsonCode = await quotasStatus.run(json.ctx, [], { project: 'proj-alpha', json: true });

    expect(jsonCode).toBe(0);
    expect(json.io.output).toEqual([]);
    expect(json.io.json).toEqual([{ ok: true, data: sampleStatus }]);
  });
});

describe('kb quotas list & set', () => {
  it('lists policies from admin or project route with optional --scope', async () => {
    const payload = { policies: [samplePolicy()], policyRevision: 3 };
    gatewayApiFetch.mockResolvedValueOnce(okResponse(payload));
    const human = makeCtx();
    expect(await quotasList.run(human.ctx, [], { scope: 'tenant' })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas?scopeType=tenant',
      expect.objectContaining({ method: 'GET' }),
      expect.anything(),
      'either',
    );
    expect(human.io.output.join('')).toContain('$25.00 (25,000,000,000 nano)');

    gatewayApiFetch.mockResolvedValueOnce(okResponse(payload));
    const json = makeCtx();
    expect(await quotasList.run(json.ctx, [], { project: 'proj-alpha', json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas',
      expect.objectContaining({ method: 'GET' }),
      expect.anything(),
      'either',
    );
    expect(json.io.json).toEqual([{ ok: true, data: payload }]);
  });

  it('sends canonical parsed units on set ($25, 10GiB, 250k)', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policy: samplePolicy(), policyRevision: 4 }));
    const usdRun = makeCtx();
    expect(await quotasSet.run(usdRun.ctx, [], {
      metric: 'ai.cost_nano_usd',
      limit: '$25',
      window: 'day',
      mode: 'hard',
      thresholds: '50,80,100',
      unpriced: 'configured_max_rate',
      'max-fallback-rate': '15.5',
    })).toBe(0);
    expect(JSON.parse(String(gatewayApiFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '25000000000',
      thresholdsPct: [50, 80, 100],
      unpricedModelPolicy: 'configured_max_rate',
      maxFallbackRatePer1MUsd: '15.5',
    });

    gatewayApiFetch.mockResolvedValueOnce(okResponse({
      policy: samplePolicy({
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        limitCanonical: '10737418240',
      }),
      policyRevision: 5,
    }));
    const bytesRun = makeCtx();
    expect(await quotasSet.run(bytesRun.ctx, [], {
      metric: 'storage.stored_bytes',
      limit: '10GiB',
      window: 'gauge',
      project: 'proj-alpha',
      json: true,
    })).toBe(0);
    expect(gatewayApiFetch.mock.calls[1]?.[0]).toBe('http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas');
    expect(JSON.parse(String(gatewayApiFetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      resource: 'storage',
      metric: 'storage.stored_bytes',
      limitCanonical: '10737418240',
    });

    gatewayApiFetch.mockResolvedValueOnce(okResponse({
      policy: samplePolicy({
        resource: 'vectorStore',
        metric: 'vectorStore.stored_vectors',
        window: 'gauge',
        limitCanonical: '250000',
      }),
      policyRevision: 6,
    }));
    const vecRun = makeCtx();
    expect(await quotasSet.run(vecRun.ctx, [], {
      metric: 'vectorStore.stored_vectors',
      limit: '250k',
      window: 'gauge',
      json: true,
    })).toBe(0);
    expect(JSON.parse(String(gatewayApiFetch.mock.calls[2]?.[1]?.body))).toMatchObject({
      resource: 'vectorStore',
      metric: 'vectorStore.stored_vectors',
      limitCanonical: '250000',
    });
  });

  it('rejects --unpriced=configured_max_rate without --max-fallback-rate', async () => {
    const { ctx, io } = makeCtx();
    const code = await quotasSet.run(ctx, [], {
      metric: 'ai.cost_nano_usd',
      limit: '$25',
      window: 'day',
      unpriced: 'configured_max_rate',
      json: true,
    });
    expect(code).toBe(2);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } }]);
  });
});

describe('kb quotas preset apply, boost, unset, reset-window, reconcile', () => {
  it('calls /preview for --dry-run and apply endpoint otherwise', async () => {
    const previewPayload = {
      presetId: 'balanced-team',
      dryRun: true,
      policyRevision: 7,
      changes: [
        {
          scopeType: 'tenant',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitCanonical: '250000000000',
          action: 'create',
        },
      ],
    };

    gatewayApiFetch.mockResolvedValueOnce(okResponse(previewPayload));
    const preview = makeCtx();
    expect(await quotasPresetApply.run(preview.ctx, ['balanced-team'], { 'dry-run': true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/presets/balanced-team/preview',
      expect.objectContaining({ method: 'POST' }),
      expect.anything(),
      'either',
    );
    expect(preview.io.output.join('')).toContain('Preview preset: Balanced Team');
    expect(preview.io.output.join('')).toContain('$250.00');

    const applyPayload = { ...previewPayload, dryRun: false, policyRevision: 8 };
    gatewayApiFetch.mockResolvedValueOnce(okResponse(applyPayload));
    const apply = makeCtx();
    expect(await quotasPresetApply.run(apply.ctx, ['balanced-team'], { json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/presets/balanced-team',
      expect.objectContaining({ method: 'POST' }),
      expect.anything(),
      'either',
    );
    expect(apply.io.json).toEqual([{ ok: true, data: applyPayload }]);
  });

  it('supports boost (--percent and --amount), unset (incl. 204), reset-window, and reconcile', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-1', percent: 25, policyRevision: 9 }));
    const boostPct = makeCtx();
    expect(await quotasBoost.run(boostPct.ctx, ['pol-1'], { percent: '25', reason: 'release' })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/pol-1/boost',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ percent: 25, reason: 'release' }) }),
      expect.anything(),
      'either',
    );
    expect(boostPct.io.output.join('')).toContain('+25%');

    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-1', deltaCanonical: '10000000000' }));
    const boostAmt = makeCtx();
    expect(await quotasBoost.run(boostAmt.ctx, ['pol-1'], { amount: '$10', project: 'proj-alpha', json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas/pol-1/boost',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ deltaCanonical: '10000000000' }) }),
      expect.anything(),
      'either',
    );

    const boostBoth = makeCtx();
    expect(await quotasBoost.run(boostBoth.ctx, ['pol-1'], { percent: '25', amount: '$10' })).toBe(2);

    gatewayApiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const unsetRun = makeCtx();
    expect(await quotasUnset.run(unsetRun.ctx, ['pol-1'], { json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/pol-1',
      expect.objectContaining({ method: 'DELETE' }),
      expect.anything(),
      'either',
    );
    expect(unsetRun.io.json).toEqual([{ ok: true, data: { deleted: true, policyId: 'pol-1' } }]);

    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-1', resetGeneration: 2 }));
    const resetRun = makeCtx();
    expect(await quotasResetWindow.run(resetRun.ctx, ['pol-1'], { project: 'proj-alpha' })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas/pol-1/reset-window',
      expect.objectContaining({ method: 'POST' }),
      expect.anything(),
      'either',
    );
    expect(resetRun.io.output.join('')).toContain('generation 2');

    gatewayApiFetch.mockResolvedValueOnce(okResponse({ reconciledCount: 4, anomalies: 0 }));
    const reconcileRun = makeCtx();
    expect(await quotasReconcile.run(reconcileRun.ctx, [], {
      scope: 'project',
      project: 'proj-alpha',
      resource: 'storage',
    })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas/reconcile',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ scopeType: 'project', projectId: 'proj-alpha', resource: 'storage' }),
      }),
      expect.anything(),
      'either',
    );
    expect(reconcileRun.io.output.join('')).toContain('Reconciled 4 balance(s) (0 anomaly(ies))');
  });
});

describe('ADR-0049 error envelope handling', () => {
  it('prints KB_AUTH_FORBIDDEN with code/message/hint and exits 1 for denied kbl_pat_* mutations', async () => {
    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: 'quotas:write' },
      cause: 'Personal access tokens (kbl_pat_*) cannot mutate quota policies in secured mode.',
      hint: 'Sign in with an interactive CLI session (`kb auth login`) and retry.',
    });

    gatewayApiFetch.mockRejectedValueOnce(new GatewayApiError(forbidden));
    const human = makeCtx();
    const humanCode = await quotasSet.run(human.ctx, [], {
      metric: 'ai.cost_nano_usd',
      limit: '$25',
      window: 'day',
    });

    expect(humanCode).toBe(1);
    expect(human.io.errors.join(' ')).toContain('KB_AUTH_FORBIDDEN');
    expect(human.io.hints.join(' ')).toContain('kb auth login');

    gatewayApiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: forbidden }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    }));
    const json = makeCtx();
    const jsonCode = await quotasSet.run(json.ctx, [], {
      metric: 'ai.cost_nano_usd',
      limit: '$25',
      window: 'day',
      json: true,
    });

    expect(jsonCode).toBe(1);
    expect(json.io.json).toMatchObject([
      {
        ok: false,
        error: {
          code: 'KB_AUTH_FORBIDDEN',
          message: forbidden.message,
          hint: expect.stringMatching(/permission/i),
        },
      },
    ]);
  });

  it('exits 1 and emits { ok: false, error } on 401, 409, and 429 envelopes', async () => {
    const cases = [
      {
        status: 401,
        envelope: createErrorEnvelope('KB_AUTH_REQUIRED', {
          details: { gatewayUrl: 'http://127.0.0.1:4000' },
        }),
      },
      {
        status: 409,
        envelope: createErrorEnvelope('KB_QUOTA_BOOST_REQUEST_STALE', {
          details: { requestId: 'req-1', status: 'approved' },
        }),
      },
      {
        status: 429,
        envelope: createErrorEnvelope('KB_QUOTA_EXCEEDED', {
          details: {
            scopeType: 'tenant',
            resource: 'llm',
            metric: 'ai.cost_nano_usd',
            window: 'day',
            resetsAt: '2027-01-02T00:00:00.000Z',
            parentHealth: 'exhausted',
            retryable: false,
            recoveryActions: ['request_boost'],
          },
        }),
      },
    ];

    for (const testCase of cases) {
      gatewayApiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: testCase.envelope }), {
        status: testCase.status,
        headers: { 'Content-Type': 'application/json' },
      }));
      const json = makeCtx();
      const code = await quotasStatus.run(json.ctx, [], { json: true });
      expect(code).toBe(1);
      expect(json.io.json).toMatchObject([
        {
          ok: false,
          error: {
            code: testCase.envelope.code,
            message: testCase.envelope.message,
            hint: testCase.envelope.hint,
          },
        },
      ]);
    }
  });
});

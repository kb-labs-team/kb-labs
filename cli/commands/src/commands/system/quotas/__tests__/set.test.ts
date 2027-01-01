import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, type QuotaPolicyRecord } from '@kb-labs/core-platform';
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

import { quotasSet } from '../set.js';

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
    requestId: 'quotas-set-req',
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
    revision: 4,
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

describe('kb quotas set', () => {
  it('sends canonical parsed units on set ($25, 10GiB, 250k) and formats human confirmation', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policy: samplePolicy(), policyRevision: 4 }));
    const usdRun = makeCtx();
    expect(await quotasSet.run(usdRun.ctx, [], {
      metric: 'ai.cost_nano_usd',
      limit: '$25',
      window: 'day',
      mode: 'hard',
      scope: 'tenant',
      'scope-id': 'tenant-1',
      thresholds: '50,80,100',
      unpriced: 'configured_max_rate',
      'max-fallback-rate': '15.5',
    })).toBe(0);
    expect(JSON.parse(String(gatewayApiFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      scopeType: 'tenant',
      scopeId: 'tenant-1',
      limitCanonical: '25000000000',
      thresholdsPct: [50, 80, 100],
      unpricedModelPolicy: 'configured_max_rate',
      maxFallbackRatePer1MUsd: '15.5',
    });
    expect(usdRun.io.output.join('')).toContain('Set pol-1 [tenant:tenant-1]');
    expect(usdRun.io.output.join('')).toContain('(revision 4)');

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

  it('rejects invalid metric, window, scope, limit, and missing --max-fallback-rate', async () => {
    const handlerInvalidCases = [
      { metric: 'bogus.metric', limit: '$25', window: 'day' },
      { metric: 'ai.cost_nano_usd', limit: '-10', window: 'day' },
      { metric: 'ai.cost_nano_usd', limit: '$25', window: 'day', unpriced: 'configured_max_rate' },
    ];

    for (const flags of handlerInvalidCases) {
      const { ctx, io } = makeCtx();
      const code = await quotasSet.run(ctx, [], { ...flags, json: true });
      expect(code).toBe(2);
      expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } }]);
    }

    const choiceInvalidCases = [
      { metric: 'ai.cost_nano_usd', limit: '$25', window: 'decade' },
      { metric: 'ai.cost_nano_usd', limit: '$25', window: 'day', scope: 'org' },
    ];
    for (const flags of choiceInvalidCases) {
      const { ctx, io } = makeCtx();
      const code = await quotasSet.run(ctx, [], { ...flags, json: true });
      expect(code).toBe(3);
      expect(io.json).toMatchObject([{ ok: false }]);
    }
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });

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
});

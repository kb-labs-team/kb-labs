import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, type CallerQuotaStatus } from '@kb-labs/core-platform';
import { noopTraceContext, noopUI, type PluginContextV3 } from '@kb-labs/plugin-contracts';

const gatewayApiFetch = vi.hoisted(() => vi.fn());
const resolveActiveGateway = vi.hoisted(() => vi.fn());

vi.mock('@kb-labs/sdk/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/gateway')>()),
  gatewayApiFetch,
}));

vi.mock('@kb-labs/cli-runtime/gateway', () => ({
  resolveActiveGateway,
}));

import { quotasStatus } from '../status.js';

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
    requestId: 'quotas-status-req',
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

beforeEach(() => {
  gatewayApiFetch.mockReset();
  resolveActiveGateway.mockReset().mockResolvedValue({
    gatewayUrl: 'http://127.0.0.1:4000',
    platformRoot: '/platform-root',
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
        providerMismatchDebt: '500000000',
        policyOverage: '250000000',
        percentUsed: 54,
        resetsAt: '2027-01-02T00:00:00.000Z',
      },
    ],
    parentHealth: 'approaching',
    volatileKvWarning: true,
    evaluatedAtMs: 1798761600000,
  };

  it('renders calm human dual-unit status with debt/overage and matches API JSON schema in --json mode', async () => {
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
    expect(text).toContain('Debt $0.50');
    expect(text).toContain('Overage $0.25');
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

  it('renders unlimited message when no items are configured and suppresses parentHealth when healthy', async () => {
    const emptyStatus: CallerQuotaStatus = {
      items: [],
      parentHealth: 'healthy',
      volatileKvWarning: false,
      evaluatedAtMs: 1798761600000,
    };
    gatewayApiFetch.mockResolvedValueOnce(okResponse(emptyStatus));
    const human = makeCtx();
    expect(await quotasStatus.run(human.ctx, [], {})).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/account/quotas',
      expect.objectContaining({ method: 'GET' }),
      expect.anything(),
      'either',
    );
    const text = human.io.output.join('');
    expect(text).toContain('No quota limits configured (unlimited).');
    expect(text).not.toContain('Parent pool health');
    expect(text).not.toContain('volatile KV');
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

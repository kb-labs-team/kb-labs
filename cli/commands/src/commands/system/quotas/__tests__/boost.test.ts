import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope } from '@kb-labs/core-platform';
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

import { quotasBoost } from '../boost.js';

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
    requestId: 'quotas-boost-req',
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

function okResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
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

describe('kb quotas boost', () => {
  it('supports --percent and --amount ($10, 5GiB, 50k) on admin and project routes', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-1', percent: 25, policyRevision: 9 }));
    const boostPct = makeCtx();
    expect(await quotasBoost.run(boostPct.ctx, ['pol-1'], { percent: '25', reason: 'release' })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/pol-1/boost',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ percent: 25, reason: 'release' }) }),
      expect.anything(),
      'either',
    );
    expect(boostPct.io.output.join('')).toContain('Boosted policy pol-1 by +25% (revision 9)');

    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-1', deltaCanonical: '10000000000' }));
    const boostAmt = makeCtx();
    expect(await quotasBoost.run(boostAmt.ctx, ['pol-1'], { amount: '$10', project: 'proj-alpha', json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas/pol-1/boost',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ deltaCanonical: '10000000000' }) }),
      expect.anything(),
      'either',
    );
    expect(boostAmt.io.json).toEqual([{ ok: true, data: { policyId: 'pol-1', deltaCanonical: '10000000000' } }]);

    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-2', deltaCanonical: '5368709120' }));
    const boostBytes = makeCtx();
    expect(await quotasBoost.run(boostBytes.ctx, ['pol-2'], { amount: '5GiB' })).toBe(0);
    expect(boostBytes.io.output.join('')).toContain('+5368709120');
  });

  it('rejects missing policyId, missing/conflicting boost flags, and invalid values with exit code 2', async () => {
    const cases: Array<{ argv: string[]; flags: Record<string, string | boolean> }> = [
      { argv: [], flags: { percent: '25' } },
      { argv: ['pol-1'], flags: {} },
      { argv: ['pol-1'], flags: { percent: '25', amount: '$10' } },
      { argv: ['pol-1'], flags: { percent: '0' } },
      { argv: ['pol-1'], flags: { percent: '-5' } },
      { argv: ['pol-1'], flags: { percent: 'abc' } },
      { argv: ['pol-1'], flags: { amount: 'badunit' } },
    ];

    for (const c of cases) {
      const { ctx, io } = makeCtx();
      expect(await quotasBoost.run(ctx, c.argv, { ...c.flags, json: true })).toBe(2);
      expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } }]);
    }
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });

  it('surfaces ADR-0049 errors from gateway', async () => {
    const stale = createErrorEnvelope('KB_QUOTA_BOOST_REQUEST_STALE', {
      details: { requestId: 'req-1', status: 'expired' },
    });
    gatewayApiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: stale }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { ctx, io } = makeCtx();
    expect(await quotasBoost.run(ctx, ['pol-1'], { percent: '10', json: true })).toBe(1);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_QUOTA_BOOST_REQUEST_STALE' } }]);
  });
});

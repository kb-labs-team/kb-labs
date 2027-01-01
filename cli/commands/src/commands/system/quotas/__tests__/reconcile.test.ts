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

import { quotasReconcile } from '../reconcile.js';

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
    requestId: 'quotas-reconcile-req',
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

describe('kb quotas reconcile', () => {
  it('rejects invalid --scope or --resource flags (flag validation exit code 3)', async () => {
    for (const flags of [{ scope: 'org' }, { resource: 'gpu' }]) {
      const { ctx, io } = makeCtx();
      expect(await quotasReconcile.run(ctx, [], { ...flags, json: true })).toBe(3);
      expect(io.json).toMatchObject([{ ok: false }]);
    }
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });

  it('posts reconcile request to project or admin route and prints counts or JSON', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ reconciledCount: 4, anomalies: 1 }));
    const projectRun = makeCtx();
    expect(await quotasReconcile.run(projectRun.ctx, [], {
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
    expect(projectRun.io.output.join('')).toContain('Reconciled 4 balance(s) (1 anomaly(ies))');

    gatewayApiFetch.mockResolvedValueOnce(okResponse({}));
    const adminJson = makeCtx();
    expect(await quotasReconcile.run(adminJson.ctx, [], { json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/reconcile',
      expect.objectContaining({ method: 'POST', body: '{}' }),
      expect.anything(),
      'either',
    );
    expect(adminJson.io.json).toEqual([{ ok: true, data: {} }]);
  });

  it('surfaces ADR-0049 error envelopes on failure', async () => {
    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'quotas:write' } });
    gatewayApiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: forbidden }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { ctx, io } = makeCtx();
    expect(await quotasReconcile.run(ctx, [], { json: true })).toBe(1);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } }]);
  });
});

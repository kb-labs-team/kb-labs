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

import { quotasResetWindow } from '../reset-window.js';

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
    requestId: 'quotas-reset-req',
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

describe('kb quotas reset-window', () => {
  it('requires policyId argument (exit 2)', async () => {
    const { ctx, io } = makeCtx();
    expect(await quotasResetWindow.run(ctx, [], { json: true })).toBe(2);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } }]);
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });

  it('calls reset-window endpoint on project and admin routes and formats output', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-1', resetGeneration: 2 }));
    const projectRun = makeCtx();
    expect(await quotasResetWindow.run(projectRun.ctx, ['pol-1'], { project: 'proj-alpha' })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas/pol-1/reset-window',
      expect.objectContaining({ method: 'POST' }),
      expect.anything(),
      'either',
    );
    expect(projectRun.io.output.join('')).toContain('Reset window for policy pol-1 (generation 2)');

    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policyId: 'pol-2' }));
    const adminJson = makeCtx();
    expect(await quotasResetWindow.run(adminJson.ctx, ['pol-2'], { json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/pol-2/reset-window',
      expect.objectContaining({ method: 'POST' }),
      expect.anything(),
      'either',
    );
    expect(adminJson.io.json).toEqual([{ ok: true, data: { policyId: 'pol-2' } }]);
  });

  it('propagates ADR-0049 error envelopes', async () => {
    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'quotas:write' } });
    gatewayApiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: forbidden }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { ctx, io } = makeCtx();
    expect(await quotasResetWindow.run(ctx, ['pol-1'], { json: true })).toBe(1);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } }]);
  });
});

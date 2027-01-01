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

import { quotasUnset } from '../unset.js';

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
    requestId: 'quotas-unset-req',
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

beforeEach(() => {
  gatewayApiFetch.mockReset();
  resolveActiveGateway.mockReset().mockResolvedValue({
    gatewayUrl: 'http://127.0.0.1:4000',
    platformRoot: '/platform-root',
  });
});

describe('kb quotas unset', () => {
  it('requires policyId argument (exit 2)', async () => {
    const { ctx, io } = makeCtx();
    const code = await quotasUnset.run(ctx, [], { json: true });
    expect(code).toBe(2);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } }]);
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });

  it('handles 204 empty fallback on admin route and JSON body on project route', async () => {
    gatewayApiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const unsetJson = makeCtx();
    expect(await quotasUnset.run(unsetJson.ctx, ['pol-1'], { json: true })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/admin/quotas/pol-1',
      expect.objectContaining({ method: 'DELETE' }),
      expect.anything(),
      'either',
    );
    expect(unsetJson.io.json).toEqual([{ ok: true, data: { deleted: true, policyId: 'pol-1' } }]);

    gatewayApiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: { deleted: true, policyId: 'pol-2', policyRevision: 12 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const unsetHuman = makeCtx();
    expect(await quotasUnset.run(unsetHuman.ctx, ['pol-2'], { project: 'proj-alpha' })).toBe(0);
    expect(gatewayApiFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4000/api/v1/projects/proj-alpha/quotas/pol-2',
      expect.objectContaining({ method: 'DELETE' }),
      expect.anything(),
      'either',
    );
    expect(unsetHuman.io.output.join('')).toContain('Removed quota policy pol-2 (revision 12)');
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
    expect(await quotasUnset.run(ctx, ['pol-1'], { json: true })).toBe(1);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } }]);
  });
});

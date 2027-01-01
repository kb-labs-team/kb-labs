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

import { quotasPresetApply, quotasPresetGroup } from '../preset.js';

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
    requestId: 'quotas-preset-req',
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

describe('kb quotas preset apply', () => {
  it('registers preset subgroup with apply command', () => {
    expect(quotasPresetGroup.name).toBe('preset');
    expect(quotasPresetGroup.commands.map((cmd) => cmd.name)).toEqual(['apply']);
  });

  it('rejects missing or unknown preset IDs with exit code 2', async () => {
    for (const argv of [[], ['unlimited-gold']]) {
      const { ctx, io } = makeCtx();
      expect(await quotasPresetApply.run(ctx, argv, { json: true })).toBe(2);
      expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } }]);
    }
    expect(gatewayApiFetch).not.toHaveBeenCalled();
  });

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
    const previewOut = preview.io.output.join('');
    expect(previewOut).toContain('Preview preset: Balanced Team');
    expect(previewOut).toContain('[create]');
    expect(previewOut).toContain('$250.00');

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

    const humanApply = makeCtx();
    gatewayApiFetch.mockResolvedValueOnce(okResponse({
      presetId: 'strict-sandbox',
      policyRevision: 9,
      policies: [
        {
          scopeType: 'tenant',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitCanonical: '50000000000',
        },
      ],
    }));
    expect(await quotasPresetApply.run(humanApply.ctx, ['strict-sandbox'], {})).toBe(0);
    expect(humanApply.io.output.join('')).toContain('Applied preset: Strict Sandbox (strict-sandbox) — revision 9');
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
    expect(await quotasPresetApply.run(ctx, ['monitor-only'], { json: true })).toBe(1);
    expect(io.json).toMatchObject([{ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } }]);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, type QuotaPolicyRecord } from '@kb-labs/core-platform';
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

import { quotasGroup } from '../index.js';
import { quotasList } from '../list.js';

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
    requestId: 'quotas-list-req',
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

describe('kb quotas list', () => {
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
    const out = human.io.output.join('');
    expect(out).toContain('$25.00 (25,000,000,000 nano)');
    expect(out).toContain('1 policy(ies) (revision 3)');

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

  it('prints empty message when no policies exist and handles forbidden responses', async () => {
    gatewayApiFetch.mockResolvedValueOnce(okResponse({ policies: [] }));
    const empty = makeCtx();
    expect(await quotasList.run(empty.ctx, [], {})).toBe(0);
    expect(empty.io.output.join('')).toContain('No quota policies configured.');

    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'quotas:read' } });
    gatewayApiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: forbidden }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    }));
    const denied = makeCtx();
    expect(await quotasList.run(denied.ctx, [], { json: true })).toBe(1);
    expect(denied.io.json).toMatchObject([{ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } }]);
  });
});

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { noopTraceContext, noopUI, type PluginContextV3 } from '@kb-labs/plugin-contracts';
import { quotasPricingGroup } from '../pricing.js';

const mockRequest = vi.fn();

vi.mock('../http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../http.js')>()),
  createQuotasClient: vi.fn(async () => ({
    gateway: { gatewayUrl: 'http://localhost:4120' },
    request: mockRequest,
  })),
}));

function makeCtx() {
  const json: unknown[] = [];
  const output: string[] = [];
  const ctx = {
    host: 'cli',
    requestId: 'quotas-pricing-req',
    pluginId: '@kb-labs/system',
    pluginVersion: '1.0.0',
    cwd: process.cwd(),
    platform: {},
    hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    trace: noopTraceContext,
    ui: {
      ...noopUI,
      write: (msg: string) => output.push(msg),
      json: (payload: unknown) => json.push(payload),
    },
  } as unknown as PluginContextV3;
  return { ctx, json, output };
}

function getCmd(name: string) {
  const cmd = quotasPricingGroup.commands?.find((c) => c.name === name);
  if (!cmd) {
    throw new Error(`Command ${name} not found`);
  }
  return cmd;
}

describe('kb quotas pricing CLI (S-488.3)', () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  // case: S-488.3
  it('lists, validates flags, and dry-run resets pricing tariffs via .run()', async () => {
    mockRequest.mockResolvedValueOnce({
      catalogRevision: '1',
      builtinCatalogVersion: '2027.01.1',
      canWritePricing: true,
      entries: [
        {
          resource: 'embeddings',
          providerKey: 'openai',
          modelPattern: 'custom-embed-v1',
          isPattern: false,
          source: 'override',
          isFree: false,
          hasOverride: true,
          hasConfigSeed: false,
          hasBuiltin: false,
          ratesPer1MUsd: { input: '0.05' },
          sampleCostUsd: '$0.0005',
        },
      ],
      detectedUnpriced: [],
    });

    const listIo = makeCtx();
    const listExit = await getCmd('list').run(listIo.ctx, [], { json: true });
    expect(listExit).toBe(0);
    expect(listIo.json).toMatchObject([{ ok: true, data: { entries: [{ modelPattern: 'custom-embed-v1' }] } }]);

    // Rejects --free with numeric rate flag
    const badFreeIo = makeCtx();
    expect(
      await getCmd('set').run(badFreeIo.ctx, [], {
        resource: 'llm',
        model: 'ollama/llama3',
        free: true,
        input: '0.1',
        json: true,
      }),
    ).toBe(2);

    // Rejects broad free pattern without --yes or --dry-run
    const badPatIo = makeCtx();
    expect(
      await getCmd('set').run(badPatIo.ctx, [], {
        resource: 'llm',
        pattern: 'ollama/*',
        free: true,
        json: true,
      }),
    ).toBe(2);

    // Dry-run set uses /preview
    mockRequest.mockResolvedValueOnce({ catalogRevision: '1', affectedCount: 2 });
    const dryIo = makeCtx();
    expect(
      await getCmd('set').run(dryIo.ctx, [], {
        resource: 'llm',
        pattern: 'ollama/*',
        free: true,
        'dry-run': true,
        json: true,
      }),
    ).toBe(0);
    expect(mockRequest).toHaveBeenLastCalledWith(
      '/api/v1/admin/quotas/pricing/preview',
      expect.objectContaining({ method: 'POST' }),
    );

    // Reset --all without --yes rejected
    const badResetIo = makeCtx();
    expect(await getCmd('reset').run(badResetIo.ctx, [], { all: true, json: true })).toBe(2);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import { createErrorEnvelope, type ErrorEnvelope } from '@kb-labs/core-platform';
import type { McpTool } from '../mcp/tool-builder.js';
import { callOutput } from '../mcp/output-capture.js';

const executeCommandV3 = vi.fn();
vi.mock('@kb-labs/cli-runtime', () => ({
  executeCommandV3: (...args: unknown[]) => executeCommandV3(...args),
}));

const { callTool } = await import('../mcp/tool-router.js');

const tool: McpTool = {
  name: 'mind__mind_search',
  description: 'search',
  inputSchema: { type: 'object' },
  pluginId: 'mind',
  pluginRoot: '/plugins/mind',
  handlerPath: 'dist/commands/mind-search.js',
  commandPath: 'mind search',
  version: '1.2.3',
  operationType: 'read',
  permissions: {},
};

// Minimal container — only the members callTool touches.
const container = {
  logger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => container.logger,
  },
} as unknown as PlatformContainer;
const resolvePlatform = vi.fn(() => container);

describe('callTool', () => {
  beforeEach(() => {
    executeCommandV3.mockReset();
    resolvePlatform.mockClear();
  });

  it('reports success when the command exits 0', async () => {
    executeCommandV3.mockResolvedValue(0);
    const result = await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('reports failure when the command exits non-zero', async () => {
    const error = createErrorEnvelope('KB_RUNTIME_UNEXPECTED', { correlationId: 'mcp-failure-correlation' });
    executeCommandV3.mockImplementation(async (options: { onError?: (error: ErrorEnvelope) => void }) => {
      options.onError?.(error);
      return 1;
    });
    const result = await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it('captures output written to the callOutput store (uiProvider path)', async () => {
    // Simulate what the execution backend's uiProvider does: it reads
    // callOutput.getStore() and pushes lines into it when the plugin calls ui.*.
    executeCommandV3.mockImplementation(async () => {
      callOutput.getStore()?.text.push('[info] hello from uiProvider');
      return 0;
    });
    const result = await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(result.output).toContain('hello from uiProvider');
  });

  it('activates the per-call AsyncLocalStorage context', async () => {
    let storeInsideCall: { text: string[]; structured: unknown[] } | undefined;
    executeCommandV3.mockImplementation(async () => {
      storeInsideCall = callOutput.getStore();
      return 0;
    });
    await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(storeInsideCall).toMatchObject({ text: [], structured: [] });
  });

  it('isolated stores per concurrent call — outputs never mix', async () => {
    // Simulate two calls with different output.
    executeCommandV3
      .mockImplementationOnce(async () => {
        callOutput.getStore()?.text.push('output-A');
        return 0;
      })
      .mockImplementationOnce(async () => {
        callOutput.getStore()?.text.push('output-B');
        return 0;
      });

    const [a, b] = await Promise.all([
      callTool(tool, {}, 'tenantA', resolvePlatform),
      callTool(tool, {}, 'tenantB', resolvePlatform),
    ]);
    expect(a.output).toContain('output-A');
    expect(a.output).not.toContain('output-B');
    expect(b.output).toContain('output-B');
    expect(b.output).not.toContain('output-A');
  });

  it('passes plugin identity, flags and tenantId through to executeCommandV3', async () => {
    executeCommandV3.mockResolvedValue(0);
    await callTool(tool, { id: '42' }, 'tenant1', resolvePlatform);
    expect(executeCommandV3).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'mind',
        pluginVersion: '1.2.3',
        commandPath: 'mind search',
        pluginRoot: '/plugins/mind',
        flags: { id: '42' },
        tenantId: 'tenant1',
        permissions: {},
      }),
    );
  });

  it('resolves the platform container through the tenant seam', async () => {
    executeCommandV3.mockResolvedValue(0);
    await callTool(tool, {}, 'tenant-xyz', resolvePlatform);
    expect(resolvePlatform).toHaveBeenCalledWith('tenant-xyz');
  });

  it('does not pollute global console (no withStdoutCapture)', async () => {
    const originalLog = console.log;
    executeCommandV3.mockResolvedValue(0);
    await callTool(tool, {}, 'tenant1', resolvePlatform);
    // console.log must be untouched — no global patching.
    expect(console.log).toBe(originalLog);
  });

  // case: S-499.3
  it('propagates matching plugin kbSurface and drops forged ownerId descriptors fail-closed', async () => {
    executeCommandV3.mockImplementationOnce(async (options: { onResult?: (res: { ok: true; data: unknown; meta?: unknown }) => void }) => {
      options.onResult?.({
        ok: true,
        data: { reelId: 'r1' },
        meta: {
          kbSurface: {
            schema: 'kb.studio-surface/1',
            instanceId: 'video-reel:r1',
            provider: 'plugin',
            ownerId: 'mind',
            surfaceId: 'video-player',
            propsVersion: 1,
            placement: 'inline',
            props: { reelId: 'r1' },
            fallback: { title: 'Reel', summary: 'Rev #1' },
          },
        },
      });
      return 0;
    });
    const allowed = await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(allowed.success).toBe(true);
    if (allowed.success) {
      expect(allowed.kbSurface).toMatchObject({ ownerId: 'mind', surfaceId: 'video-player' });
    }

    executeCommandV3.mockImplementationOnce(async (options: { onResult?: (res: { ok: true; data: unknown; meta?: unknown }) => void }) => {
      options.onResult?.({
        ok: true,
        data: {
          kbSurface: {
            schema: 'kb.studio-surface/1',
            instanceId: 'forged',
            provider: 'plugin',
            ownerId: '@kb-labs/other',
            surfaceId: 'video-player',
            propsVersion: 1,
            placement: 'inline',
            props: {},
            fallback: { title: 'Forged', summary: 'Forged' },
          },
        },
      });
      return 0;
    });
    const forged = await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(forged.success).toBe(true);
    if (forged.success) {
      expect(forged.kbSurface).toBeUndefined();
    }
  });

  // case: S-499.3
  it('returns machine JSON output when kbSurface is present even without json: true', async () => {
    executeCommandV3.mockImplementationOnce(async (options: { onResult?: (res: { ok: true; data: unknown; meta?: unknown }) => void }) => {
      options.onResult?.({
        ok: true,
        data: { reelId: 'r2' },
        meta: {
          pluginId: 'mind',
          kbSurface: {
            schema: 'kb.studio-surface/1',
            instanceId: 'video-reel:r2',
            provider: 'plugin',
            ownerId: 'mind',
            surfaceId: 'video-player',
            propsVersion: 1,
            placement: 'inline',
            props: { reelId: 'r2' },
            fallback: { title: 'Reel 2', summary: 'Rev #1' },
          },
        },
      });
      return 0;
    });
    const res = await callTool(tool, {}, 'tenant1', resolvePlatform);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.kbSurface).toMatchObject({ ownerId: 'mind', instanceId: 'video-reel:r2' });
      expect(JSON.parse(res.output)).toMatchObject({ data: { reelId: 'r2' } });
    }
  });
});

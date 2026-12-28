import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { defaultQualityConfig } from '../../src/contracts/index.js';
import healthCmd from '../../src/cli/commands/health.js';
import { createTempWorkspace, withQualityConfig, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:health', () => {
  it('returns cached passing health score without re-running analyzers', async () => {
    const cachedHealth = {
      score: 90,
      grade: 'A',
      dimensions: { architecture: { score: 90, grade: 'A', details: [] } },
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/nonexistent-cache-hit' });
    const get = vi.fn().mockResolvedValue(cachedHealth);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set } });

    const res = await withQualityConfig(
      { ...defaultQualityConfig, thresholds: { health: 70, instability: 0.85 }, knip: { enabled: false } },
      () => healthCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } })),
    );
    expect(res).toEqual(cachedHealth);
    expect(set).not.toHaveBeenCalled();
  });

  it('computes real health score on cache miss and fails when below threshold', async () => {
    ws = createTempWorkspace('kb-quality-health-');
    ws.addPackage({
      relDir: 'core/core',
      name: '@kb-labs/core',
      files: { 'src/index.ts': "import '@kb-labs/studio';\nexport const core = 1;\n" },
    });
    ws.addPackage({
      relDir: 'studio/app',
      name: '@kb-labs/studio',
      files: { 'src/index.ts': 'export const studio = true;\n' },
    });

    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir });
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get: vi.fn().mockResolvedValue(null), set } });
    vi.mocked(ctx.api.shell.exec).mockResolvedValueOnce({
      code: 1,
      ok: false,
      stdout: JSON.stringify({
        files: Array.from({ length: 15 }, (_, idx) => `src/unused-${idx}.ts`),
        dependencies: Array.from({ length: 8 }, (_, idx) => ({ name: `unused-dep-${idx}`, packages: ['core/core'] })),
      }),
      stderr: '',
    });

    const res = await withQualityConfig(
      { ...defaultQualityConfig, thresholds: { health: 90, instability: 0.85 }, knip: { enabled: true } },
      () => healthCmd.execute(ctx as never, mockCLIInput({ flags: { refresh: true } })),
    );

    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Health score is below threshold',
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ code: 'KB_QUALITY_HEALTH_BELOW_THRESHOLD', severity: 'warning' }),
        ]),
      },
    });
    expect(set).toHaveBeenCalledOnce();
  });
});

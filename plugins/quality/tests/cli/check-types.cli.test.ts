import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import checkTypesCmd from '../../src/cli/commands/check-types.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:check-types', () => {
  it('returns cached clean type analysis without scanning workspace', async () => {
    const cached = {
      totalPackages: 2,
      packagesWithErrors: 0,
      totalErrors: 0,
      totalWarnings: 0,
      avgCoverage: 95,
      duration: 100,
      packages: [],
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/nonexistent-cache-hit' });
    const get = vi.fn().mockResolvedValue(cached);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set }, analytics: { track: vi.fn() } });

    const res = await checkTypesCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(res).toEqual(cached);
    expect(set).not.toHaveBeenCalled();
  });

  it('runs real TypeScript analysis on refresh and returns typed failure with per-package diagnostics', { timeout: 30_000 }, async () => {
    ws = createTempWorkspace('kb-quality-check-types-');
    ws.addPackage({
      relDir: 'kb-labs-fixture/packages/sdk',
      name: '@kb-labs/sdk',
      tsconfig: {
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
        },
        include: ['src/**/*.ts'],
      },
      files: {
        'src/index.ts': "export const bad: number = 'not-a-number';\n",
      },
    });

    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir });
    const set = vi.fn().mockResolvedValue(undefined);
    const track = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get: vi.fn().mockResolvedValue(null), set }, analytics: { track } });

    const res = await checkTypesCmd.execute(ctx as never, mockCLIInput({ flags: { refresh: true } }) as never);
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Type errors found',
        diagnostics: [{ code: 'KB_QUALITY_TYPE_ERRORS', path: '@kb-labs/sdk', message: expect.stringContaining('type error(s).') }],
      },
    });
  });
});

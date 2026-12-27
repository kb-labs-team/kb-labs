import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import checkBuildsCmd from '../../src/cli/commands/check-builds.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:check-builds', () => {
  it('returns cached passing result without scanning workspace', async () => {
    const cached = {
      totalPackages: 2,
      passing: 2,
      failing: 0,
      failures: [],
      staleBuilds: [],
      duration: 120,
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/nonexistent-cache-hit' });
    const get = vi.fn().mockResolvedValue(cached);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set }, analytics: { track: vi.fn() } });

    const res = await checkBuildsCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(res).toEqual(cached);
    expect(set).not.toHaveBeenCalled();
  });

  it('runs real build check on refresh and returns typed failure with diagnostics when build fails', async () => {
    ws = createTempWorkspace('kb-quality-check-builds-');
    ws.addPackage({
      relDir: 'kb-labs-fixture/packages/app',
      name: '@kb-labs/app',
      scripts: {
        build: 'node -e "console.error(\'TS2322: bad assignment\'); process.exit(1)"',
      },
    });

    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir });
    const set = vi.fn().mockResolvedValue(undefined);
    const track = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get: vi.fn().mockResolvedValue(null), set }, analytics: { track } });

    const res = await checkBuildsCmd.execute(ctx as never, mockCLIInput({ flags: { refresh: true } }) as never);
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Build failures found',
        diagnostics: [{ code: 'KB_QUALITY_BUILD_FAILED', path: '@kb-labs/app' }],
      },
    });
    expect(set).toHaveBeenCalledOnce();
    expect(track).toHaveBeenCalledOnce();
  });
});

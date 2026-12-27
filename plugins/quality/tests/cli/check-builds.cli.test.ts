import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  checkBuilds: vi.fn(),
}));

vi.mock('../../src/core/builds/index.js', () => ({
  checkBuilds: mocks.checkBuilds,
}));

import checkBuildsCmd from '../../src/cli/commands/check-builds.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('quality:check-builds', () => {
  it('returns cached passing result without re-running checkBuilds', async () => {
    const cached = {
      totalPackages: 2,
      passing: 2,
      failing: 0,
      failures: [],
      staleBuilds: [],
      duration: 120,
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const get = vi.fn().mockResolvedValue(cached);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set }, analytics: { track: vi.fn() } });

    const res = await checkBuildsCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(res).toEqual(cached);
    expect(mocks.checkBuilds).not.toHaveBeenCalled();
  });

  it('runs checkBuilds on refresh and returns typed failure with diagnostics when builds fail', async () => {
    const failed = {
      totalPackages: 2,
      passing: 1,
      failing: 1,
      failures: [{ package: '@kb-labs/app', error: 'TS2322: bad assignment' }],
      staleBuilds: [],
      duration: 300,
    };
    mocks.checkBuilds.mockResolvedValue(failed);
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  analyzeTypes: vi.fn(),
}));

vi.mock('../../src/core/types/index.js', () => ({
  analyzeTypes: mocks.analyzeTypes,
}));

import checkTypesCmd from '../../src/cli/commands/check-types.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('quality:check-types', () => {
  it('returns cached clean type analysis without invoking analyzeTypes', async () => {
    const cached = {
      totalPackages: 2,
      packagesWithErrors: 0,
      totalErrors: 0,
      totalWarnings: 0,
      avgCoverage: 95,
      duration: 100,
      packages: [],
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const get = vi.fn().mockResolvedValue(cached);
    Object.assign(ctx.platform, { cache: { get, set: vi.fn() }, analytics: { track: vi.fn() } });

    const res = await checkTypesCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(res).toEqual(cached);
    expect(mocks.analyzeTypes).not.toHaveBeenCalled();
  });

  it('returns typed failure with per-package diagnostics when type errors exist', async () => {
    mocks.analyzeTypes.mockResolvedValue({
      totalPackages: 1,
      packagesWithErrors: 1,
      totalErrors: 3,
      totalWarnings: 0,
      avgCoverage: 80,
      duration: 200,
      packages: [{ name: '@kb-labs/sdk', errors: 3, warnings: 0, coverage: 80, anyCount: 0, tsIgnoreCount: 0 }],
    });
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const set = vi.fn().mockResolvedValue(undefined);
    const track = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get: vi.fn().mockResolvedValue(null), set }, analytics: { track } });

    const res = await checkTypesCmd.execute(ctx as never, mockCLIInput({ flags: { refresh: true } }) as never);
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Type errors found',
        diagnostics: [{ code: 'KB_QUALITY_TYPE_ERRORS', path: '@kb-labs/sdk', message: '3 type error(s).' }],
      },
    });
  });
});

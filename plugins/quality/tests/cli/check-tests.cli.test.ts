import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  runTests: vi.fn(),
}));

vi.mock('../../src/core/tests/index.js', () => ({
  runTests: mocks.runTests,
}));

import checkTestsCmd from '../../src/cli/commands/check-tests.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('quality:check-tests', () => {
  it('returns cached passing result without executing runTests', async () => {
    const cached = {
      totalPackages: 1,
      passing: 1,
      failing: 0,
      skipped: 0,
      failures: [],
      duration: 50,
      summary: { totalTests: 5, passedTests: 5, failedTests: 0 },
      coverage: { avgCoverage: 0, packages: [] },
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const get = vi.fn().mockResolvedValue(cached);
    Object.assign(ctx.platform, { cache: { get, set: vi.fn() }, analytics: { track: vi.fn() } });

    const res = await checkTestsCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(res).toEqual(cached);
    expect(mocks.runTests).not.toHaveBeenCalled();
  });

  it('returns typed failure with diagnostics when tests fail on refresh', async () => {
    mocks.runTests.mockResolvedValue({
      totalPackages: 1,
      passing: 0,
      failing: 1,
      skipped: 0,
      failures: [{ package: '@kb-labs/core', error: 'AssertionError: expected 1 to be 2', failedTests: 1, totalTests: 3 }],
      duration: 250,
      summary: { totalTests: 3, passedTests: 2, failedTests: 1 },
      coverage: { avgCoverage: 0, packages: [] },
    });
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const set = vi.fn().mockResolvedValue(undefined);
    const track = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get: vi.fn().mockResolvedValue(null), set }, analytics: { track } });

    const res = await checkTestsCmd.execute(ctx as never, mockCLIInput({ flags: { refresh: true } }) as never);
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Test failures found',
        diagnostics: [{ code: 'KB_QUALITY_TESTS_FAILED', path: '@kb-labs/core' }],
      },
    });
  });
});

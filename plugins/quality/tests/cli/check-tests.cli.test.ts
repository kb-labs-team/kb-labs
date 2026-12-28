import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import checkTestsCmd from '../../src/cli/commands/check-tests.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:check-tests', () => {
  it('returns cached passing result without executing tests', async () => {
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
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/nonexistent-cache-hit' });
    const get = vi.fn().mockResolvedValue(cached);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set }, analytics: { track: vi.fn() } });

    const res = await checkTestsCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(res).toEqual(cached);
    expect(set).not.toHaveBeenCalled();
  });

  it('runs real test script on refresh and returns typed failure with diagnostics when tests fail', async () => {
    ws = createTempWorkspace('kb-quality-check-tests-');
    ws.addPackage({
      relDir: 'kb-labs-fixture/packages/core',
      name: '@kb-labs/core',
      scripts: {
        test: 'node -e "console.log(\'1 failed, 2 passed, 3 total\'); console.error(\'AssertionError: expected 1 to be 2\'); process.exit(1)"',
      },
    });

    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir });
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

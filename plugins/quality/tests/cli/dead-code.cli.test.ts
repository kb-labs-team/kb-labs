import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  runKnip: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  runKnip: mocks.runKnip,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import deadCodeCmd from '../../src/cli/commands/dead-code.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('quality:dead-code', () => {
  it('skips knip cleanly when disabled in config', async () => {
    mocks.useConfig.mockResolvedValue({ knip: { enabled: false } });
    const { ui, captured } = createCapturedUI();

    const result = await deadCodeCmd.execute(
      createMockContext({ ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: {} }),
    );

    expect(result).toEqual({});
    expect(mocks.runKnip).not.toHaveBeenCalled();
    expect(captured.success.some((entry) => entry.message.includes('knip is disabled'))).toBe(true);
  });

  it('returns report when clean and structured diagnostics when issues exist', async () => {
    mocks.useConfig.mockResolvedValue({ knip: { enabled: true } });
    const clean = { unusedFiles: [], unusedExports: [], unusedDependencies: [], unlistedDependencies: [], totalIssues: 0 };
    mocks.runKnip.mockResolvedValueOnce(clean);

    const cleanRes = await deadCodeCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(cleanRes).toEqual(clean);

    mocks.runKnip.mockResolvedValueOnce({
      unusedFiles: ['src/orphan.ts'],
      unusedExports: [{ file: 'src/index.ts', symbol: 'unusedFn' }],
      unusedDependencies: [],
      unlistedDependencies: [],
      totalIssues: 2,
    });
    const failRes = await deadCodeCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(failRes).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        diagnostics: [
          { code: 'KB_QUALITY_UNUSED_FILE', path: 'src/orphan.ts' },
          { code: 'KB_QUALITY_UNUSED_EXPORT', path: 'src/index.ts' },
        ],
      },
    });
  });
});

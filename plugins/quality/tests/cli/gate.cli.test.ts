import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  analyzeLayering: vi.fn(),
  history: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  analyzeLayering: mocks.analyzeLayering,
  QualitySnapshotStore: vi.fn().mockImplementation(function () {
    return { history: mocks.history };
  }),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import gateCmd from '../../src/cli/commands/gate.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue(undefined);
});

describe('quality:gate', () => {
  it('passes when no new violations exceed snapshot baseline and fails in strict mode', async () => {
    const violation = {
      file: 'src/a.ts',
      fromPackage: '@kb-labs/core',
      fromLayer: 0,
      toPackage: '@kb-labs/studio',
      toLayer: 4,
      importSpecifier: '@kb-labs/studio',
    };
    mocks.analyzeLayering.mockResolvedValue({
      violations: [violation],
      totalViolations: 1,
      affectedPackages: ['@kb-labs/core'],
      layerMap: {},
    });
    mocks.history.mockReturnValue({ latest: { counters: { layeringViolations: 1 } } });

    const passRes = await gateCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(passRes).toMatchObject({ passed: true, current: 1, baseline: 1, newViolations: 0 });

    const strictRes = await gateCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { strict: true } }),
    );
    expect(strictRes).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        diagnostics: [{ code: 'KB_QUALITY_LAYERING_VIOLATION', severity: 'error' }],
      },
    });
  });
});

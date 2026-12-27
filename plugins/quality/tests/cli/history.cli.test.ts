import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  QualitySnapshotStore: vi.fn().mockImplementation(function () {
    return { history: mocks.history };
  }),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import historyCmd from '../../src/cli/commands/history.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue(undefined);
});

describe('quality:history', () => {
  it('informs user when no snapshots exist', async () => {
    mocks.history.mockReturnValue({ snapshots: [], delta: null, latest: null });
    const { ui, captured } = createCapturedUI();

    const res = await historyCmd.execute(
      createMockContext({ ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: {} }),
    );

    expect(res).toEqual({});
    expect(captured.success.some((entry) => entry.message.includes('No snapshots yet'))).toBe(true);
  });

  it('returns recent snapshots reversed with delta in JSON mode', async () => {
    const older = {
      timestamp: '2026-01-01T00:00:00.000Z',
      score: 70,
      grade: 'C',
      git: { branch: 'main' },
      counters: { layeringViolations: 2, anyCount: 5, unusedFiles: 1, avgInstability: 0.4 },
    };
    const latest = {
      timestamp: '2026-01-02T00:00:00.000Z',
      score: 85,
      grade: 'B',
      git: { branch: 'main' },
      counters: { layeringViolations: 0, anyCount: 2, unusedFiles: 0, avgInstability: 0.3 },
    };
    const delta = { score: 15, layeringViolations: -2, anyCount: -3, unusedFiles: -1, avgInstability: -0.1 };
    mocks.history.mockReturnValue({ snapshots: [older, latest], delta, latest });

    const res = await historyCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true, limit: 1 } }),
    );

    expect(res).toEqual({ snapshots: [latest], delta, latest });
  });
});

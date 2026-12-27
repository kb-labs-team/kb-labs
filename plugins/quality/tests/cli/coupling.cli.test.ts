import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  analyzeCoupling: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  analyzeCoupling: mocks.analyzeCoupling,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import couplingCmd from '../../src/cli/commands/coupling.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue({ thresholds: { instability: 0.8 } });
  mocks.analyzeCoupling.mockReturnValue({
    avgInstability: 0.55,
    packages: [
      { name: '@kb-labs/core', afferent: 5, efferent: 1, instability: 0.17 },
      { name: '@kb-labs/app', afferent: 0, efferent: 4, instability: 1.0 },
    ],
  });
});

describe('quality:coupling', () => {
  it('returns raw report in JSON mode and sorts/renders packages in human mode', async () => {
    const jsonResult = await couplingCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true, top: 2 } }),
    );
    expect(jsonResult).toMatchObject({ avgInstability: 0.55 });
    expect(mocks.analyzeCoupling).toHaveBeenCalledWith({ rootDir: '/project', layerMap: undefined, topN: 2 });

    const { ui, captured } = createCapturedUI();
    const humanResult = await couplingCmd.execute(
      createMockContext({ ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { sort: 'coupled', top: 2 } }),
    );
    expect(humanResult).toEqual({});
    expect(captured.success.some((entry) => entry.message.includes('avg instability: 0.55'))).toBe(true);
  });
});

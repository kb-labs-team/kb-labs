import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  analyzeBuildOrder: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  analyzeBuildOrder: mocks.analyzeBuildOrder,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import buildOrderCmd from '../../src/cli/commands/build-order.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue(undefined);
});

describe('quality:build-order', () => {
  it('returns typed failure when circular dependencies block topological sort', async () => {
    mocks.analyzeBuildOrder.mockReturnValue({
      hasCircular: true,
      layers: [],
      sorted: [],
      packageCount: 2,
      layerCount: 0,
    });

    const result = await buildOrderCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true } }),
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Circular dependencies prevent a complete build order.',
      },
    });
  });

  it('returns build order report in JSON mode and emits layer output in human mode', async () => {
    const report = {
      hasCircular: false,
      layers: [['@kb-labs/core'], ['@kb-labs/sdk']],
      sorted: ['@kb-labs/core', '@kb-labs/sdk'],
      packageCount: 2,
      layerCount: 2,
    };
    mocks.analyzeBuildOrder.mockReturnValue(report);

    const jsonResult = await buildOrderCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(jsonResult).toEqual(report);

    const { ui, captured } = createCapturedUI();
    const scriptResult = await buildOrderCmd.execute(
      createMockContext({ ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { script: true } }),
    );
    expect(scriptResult).toEqual({});
    expect(captured.success.some((entry) => entry.message.includes('Layer 1'))).toBe(true);
  });
});

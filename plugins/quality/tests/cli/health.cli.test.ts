import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  analyzeLayering: vi.fn(),
  analyzeCoupling: vi.fn(),
  runKnip: vi.fn(),
  analyzeTypes: vi.fn(),
  calculateHealth: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  analyzeLayering: mocks.analyzeLayering,
  analyzeCoupling: mocks.analyzeCoupling,
  runKnip: mocks.runKnip,
  analyzeTypes: mocks.analyzeTypes,
  calculateHealth: mocks.calculateHealth,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import healthCmd from '../../src/cli/commands/health.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue({ thresholds: { health: 70 }, knip: { enabled: false } });
});

describe('quality:health', () => {
  it('returns cached passing health score without re-running analyzers', async () => {
    const cachedHealth = {
      score: 90,
      grade: 'A',
      dimensions: { architecture: { score: 90, grade: 'A', details: [] } },
    };
    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const get = vi.fn().mockResolvedValue(cachedHealth);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set } });

    const res = await healthCmd.execute(ctx as never, mockCLIInput({ flags: { json: true } }));
    expect(res).toEqual(cachedHealth);
    expect(mocks.analyzeLayering).not.toHaveBeenCalled();
  });

  it('computes health score on cache miss and fails when below threshold', async () => {
    const computed = {
      score: 50,
      grade: 'D',
      dimensions: { types: { score: 40, grade: 'F', details: ['errors present'] } },
    };
    mocks.analyzeLayering.mockResolvedValue({ violations: [], totalViolations: 0, affectedPackages: [], layerMap: {} });
    mocks.analyzeTypes.mockResolvedValue({ totalErrors: 2, packages: [] });
    mocks.analyzeCoupling.mockReturnValue({ avgInstability: 0.5, packages: [] });
    mocks.calculateHealth.mockReturnValue(computed);

    const ctx = createMockContext({ ui: createCapturedUI().ui, cwd: '/project' });
    const get = vi.fn().mockResolvedValue(null);
    const set = vi.fn().mockResolvedValue(undefined);
    Object.assign(ctx.platform, { cache: { get, set } });

    const res = await healthCmd.execute(ctx as never, mockCLIInput({ flags: { refresh: true } }));
    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Health score is below threshold',
        diagnostics: [{ code: 'KB_QUALITY_HEALTH_BELOW_THRESHOLD', severity: 'warning' }],
      },
    });
    expect(set).toHaveBeenCalledOnce();
  });
});

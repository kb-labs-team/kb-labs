import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  buildDependencyGraph: vi.fn(),
  getReverseDependencies: vi.fn(),
  getImpactAnalysis: vi.fn(),
}));

vi.mock('../../src/core/graph/index.js', () => ({
  buildDependencyGraph: mocks.buildDependencyGraph,
  getReverseDependencies: mocks.getReverseDependencies,
  getImpactAnalysis: mocks.getImpactAnalysis,
}));

import visualizeCmd from '../../src/cli/commands/visualize.js';

const graph = {
  nodes: new Map([
    ['@kb-labs/core', { name: '@kb-labs/core', deps: new Set<string>() }],
    ['@kb-labs/app', { name: '@kb-labs/app', deps: new Set<string>(['@kb-labs/core']) }],
  ]),
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.buildDependencyGraph.mockReturnValue(graph);
  mocks.getReverseDependencies.mockReturnValue(new Set(['@kb-labs/app']));
  mocks.getImpactAnalysis.mockReturnValue(new Set(['@kb-labs/app']));
});

describe('quality:visualize', () => {
  it('writes DOT edges and returns the dependency graph', async () => {
    const { ui, captured } = createCapturedUI();
    const res = await visualizeCmd.execute(
      createMockContext({ ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { dot: true } }) as never,
    );

    expect(res).toEqual({ graph });
    expect(captured.writes.some((line) => line.includes('digraph dependencies'))).toBe(true);
    expect(captured.writes.some((line) => line.includes('"_kb-labs_app" -> "_kb-labs_core"'))).toBe(true);
  });

  it('supports stats and reverse dependency modes', async () => {
    const statsUi = createCapturedUI();
    await visualizeCmd.execute(
      createMockContext({ ui: statsUi.ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { stats: true } }) as never,
    );
    expect(statsUi.captured.success.some((entry) => entry.message.includes('Graph statistics calculated'))).toBe(true);

    const revUi = createCapturedUI();
    await visualizeCmd.execute(
      createMockContext({ ui: revUi.ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { reverse: true, package: '@kb-labs/core' } }) as never,
    );
    expect(mocks.getReverseDependencies).toHaveBeenCalledWith(graph, '@kb-labs/core');
    expect(revUi.captured.success.some((entry) => entry.message.includes('Reverse dependencies found'))).toBe(true);
  });
});

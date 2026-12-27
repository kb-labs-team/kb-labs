import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  buildDependencyGraph: vi.fn(),
  findCircularDependencies: vi.fn(),
}));

vi.mock('../../src/core/graph/index.js', () => ({
  buildDependencyGraph: mocks.buildDependencyGraph,
  findCircularDependencies: mocks.findCircularDependencies,
}));

import cyclesCmd from '../../src/cli/commands/cycles.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.buildDependencyGraph.mockReturnValue({ nodes: new Map() });
});

describe('quality:cycles', () => {
  it('returns empty cycles array and success message when graph is acyclic', async () => {
    mocks.findCircularDependencies.mockReturnValue([]);
    const { ui, captured } = createCapturedUI();

    const result = await cyclesCmd.execute(
      createMockContext({ ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: {} }) as never,
    );

    expect(result).toEqual({ cycles: [] });
    expect(captured.success.some((entry) => entry.message.includes('No circular dependencies found'))).toBe(true);
  });

  it('returns typed failure with diagnostics when cycles exist', async () => {
    mocks.findCircularDependencies.mockReturnValue([['@kb-labs/a', '@kb-labs/b']]);

    const result = await cyclesCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
      mockCLIInput({ flags: { json: true } }) as never,
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Circular dependencies found',
        diagnostics: [{
          code: 'KB_QUALITY_DEPENDENCY_CYCLE',
          severity: 'error',
          message: '@kb-labs/a -> @kb-labs/b',
        }],
      },
    });
  });
});

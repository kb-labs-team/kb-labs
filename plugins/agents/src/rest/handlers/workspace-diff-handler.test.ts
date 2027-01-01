import { describe, expect, it, vi } from 'vitest';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';

const mocks = vi.hoisted(() => ({
  getAgentWorkspace: vi.fn(),
  inspectWorkspaceDiff: vi.fn(),
}));

vi.mock('../../workspace/agent-workspace.js', () => ({
  getAgentWorkspace: mocks.getAgentWorkspace,
  inspectWorkspaceDiff: mocks.inspectWorkspaceDiff,
}));

import workspaceDiffHandler from './workspace-diff-handler.js';

describe('rest/handlers/workspace-diff-handler', () => {
  it('returns available: false without throwing when a run has no isolated workspace', async () => {
    mocks.getAgentWorkspace.mockResolvedValueOnce(undefined);
    const ctx = { cwd: '/tmp/project' } as unknown as PluginContextV3;

    const result = await workspaceDiffHandler.execute(ctx, { params: { runId: 'run-no-wt' } } as unknown as RestInput<unknown>);
    expect(result).toEqual({
      available: false,
      workspaceId: null,
      baseCommit: null,
      changedFiles: [],
      diff: '',
    });
    expect(mocks.inspectWorkspaceDiff).not.toHaveBeenCalled();
  });

  it('returns available: true with workspace diff data when an isolated workspace exists', async () => {
    const ws = {
      workspaceId: 'ws-1',
      rootPath: '/tmp/ws-1',
      baseCommit: 'abc1234567890abcdef1234567890abcdef12345',
      projectRoot: '/tmp/project',
      ownerRunId: 'run-1',
    };
    mocks.getAgentWorkspace.mockResolvedValueOnce(ws);
    mocks.inspectWorkspaceDiff.mockResolvedValueOnce({
      baseCommit: ws.baseCommit,
      changedFiles: ['src/index.ts'],
      diff: '@@ -1 +1 @@\n-old\n+new',
    });
    const ctx = { cwd: '/tmp/project' } as unknown as PluginContextV3;

    const result = await workspaceDiffHandler.execute(ctx, { params: { runId: 'run-1' } } as unknown as RestInput<unknown>);
    expect(result).toEqual({
      available: true,
      workspaceId: 'ws-1',
      baseCommit: ws.baseCommit,
      changedFiles: ['src/index.ts'],
      diff: '@@ -1 +1 @@\n-old\n+new',
    });
    expect(mocks.inspectWorkspaceDiff).toHaveBeenCalledWith(ws);
  });
});

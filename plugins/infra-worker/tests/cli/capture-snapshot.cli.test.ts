import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import captureSnapshotCommand from '../../src/cli/commands/capture-snapshot.js';

describe('@kb-labs/infra-worker capture-snapshot CLI command', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  // audit: infra-worker capture-snapshot forwards all snapshot flags and reports captured id
  it('captures a snapshot with workspace, environment, namespace, and sourcePath', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    const result = await captureSnapshotCommand.execute(ctx, {
      argv: [],
      flags: {
        'workspace-id': 'ws_alpha',
        'environment-id': 'env_beta',
        namespace: 'runs/ci',
        'source-path': '/workspace/src',
      },
    });

    expect(result).toEqual({ snapshotId: 'snap_mock_1' });
    expect(ctx.api.snapshot.capture).toHaveBeenCalledWith({
      workspaceId: 'ws_alpha',
      environmentId: 'env_beta',
      namespace: 'runs/ci',
      sourcePath: '/workspace/src',
    });
    expect(ctx.ui.success).toHaveBeenCalledWith('Snapshot captured: snap_mock_1');
  });

  // audit: infra-worker capture-snapshot handles minimal flags with undefined optional fields
  it('captures a snapshot when optional flags are omitted', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    const result = await captureSnapshotCommand.execute(ctx, {
      argv: [],
      flags: {},
    });

    expect(result).toEqual({ snapshotId: 'snap_mock_1' });
    expect(ctx.api.snapshot.capture).toHaveBeenCalledWith({
      workspaceId: undefined,
      environmentId: undefined,
      namespace: undefined,
      sourcePath: undefined,
    });
  });

  // audit: infra-worker capture-snapshot propagates snapshot API failures
  it('propagates errors thrown by ctx.api.snapshot.capture', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    vi.mocked(ctx.api.snapshot.capture).mockRejectedValueOnce(new Error('snapshot backend unavailable'));

    await expect(
      captureSnapshotCommand.execute(ctx, {
        argv: [],
        flags: { 'workspace-id': 'ws_fail' },
      }),
    ).rejects.toThrow('snapshot backend unavailable');
    expect(ctx.ui.success).not.toHaveBeenCalled();
  });
});

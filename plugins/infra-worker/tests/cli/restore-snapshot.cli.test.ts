import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import restoreSnapshotCommand from '../../src/cli/commands/restore-snapshot.js';

describe('@kb-labs/infra-worker restore-snapshot CLI command', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  // audit: infra-worker restore-snapshot rejects missing required --snapshot-id before API call
  it('throws when required --snapshot-id flag is missing', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    await expect(
      restoreSnapshotCommand.execute(ctx, {
        argv: [],
        flags: {},
      }),
    ).rejects.toThrow('Missing required flag: --snapshot-id');
    expect(ctx.api.snapshot.restore).not.toHaveBeenCalled();
  });

  // audit: infra-worker restore-snapshot forwards all restore parameters and reports restored id
  it('restores a snapshot with target workspace, environment, path, and overwrite flag', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    const result = await restoreSnapshotCommand.execute(ctx, {
      argv: [],
      flags: {
        'snapshot-id': 'snap_42',
        'workspace-id': 'ws_42',
        'environment-id': 'env_42',
        'target-path': '/restore/here',
        overwrite: true,
      },
    });

    expect(result).toMatchObject({
      snapshotId: 'snap_42',
      restoredAt: expect.any(String),
    });
    expect(ctx.api.snapshot.restore).toHaveBeenCalledWith({
      snapshotId: 'snap_42',
      workspaceId: 'ws_42',
      environmentId: 'env_42',
      targetPath: '/restore/here',
      overwrite: true,
    });
    expect(ctx.ui.success).toHaveBeenCalledWith('Snapshot restored: snap_42');
  });
});

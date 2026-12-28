import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import prepareInfraCommand from '../../src/cli/commands/prepare-infra.js';

describe('@kb-labs/infra-worker prepare-infra CLI command', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  // audit: infra-worker prepare-infra materializes only workspace by default
  it('materializes a workspace without provisioning environment or snapshot by default', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    const result = await prepareInfraCommand.execute(ctx, {
      argv: [],
      flags: {
        'source-ref': 'repo://main',
        'base-path': '/work/main',
      },
    });

    expect(result).toEqual({
      workspaceId: 'ws_mock_1',
      environmentId: undefined,
      snapshotId: undefined,
    });
    expect(ctx.api.workspace.materialize).toHaveBeenCalledWith({
      sourceRef: 'repo://main',
      basePath: '/work/main',
    });
    expect(ctx.api.environment.create).not.toHaveBeenCalled();
    expect(ctx.api.workspace.attach).not.toHaveBeenCalled();
    expect(ctx.api.snapshot.capture).not.toHaveBeenCalled();
    expect(ctx.ui.success).toHaveBeenCalledWith(
      'Infrastructure prepared',
      expect.objectContaining({
        sections: [
          {
            header: 'Identifiers',
            items: ['workspaceId: ws_mock_1', 'environmentId: -', 'snapshotId: -'],
          },
        ],
      }),
    );
  });

  // audit: infra-worker prepare-infra orchestrates env creation, attach, and snapshot capture
  it('provisions environment, attaches workspace, and captures snapshot when enabled', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/infra-worker', host: 'cli' });
    cleanups.push(cleanup);

    const result = await prepareInfraCommand.execute(ctx, {
      argv: [],
      flags: {
        'source-ref': 'repo://release',
        'create-environment': true,
        'template-id': 'node24',
        'ttl-ms': 300_000,
        'capture-snapshot': true,
        namespace: 'runs/release',
      },
    });

    expect(result).toEqual({
      workspaceId: 'ws_mock_1',
      environmentId: 'env_mock_1',
      snapshotId: 'snap_mock_1',
    });
    expect(ctx.api.environment.create).toHaveBeenCalledWith({
      templateId: 'node24',
      ttlMs: 300_000,
      workspacePath: '/tmp/ws_mock_1',
    });
    expect(ctx.api.workspace.attach).toHaveBeenCalledWith({
      workspaceId: 'ws_mock_1',
      environmentId: 'env_mock_1',
    });
    expect(ctx.api.snapshot.capture).toHaveBeenCalledWith({
      workspaceId: 'ws_mock_1',
      environmentId: 'env_mock_1',
      namespace: 'runs/release',
    });
  });
});

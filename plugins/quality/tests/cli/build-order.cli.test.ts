import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import buildOrderCmd from '../../src/cli/commands/build-order.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:build-order', () => {
  it('returns typed failure when circular dependencies block topological sort', async () => {
    ws = createTempWorkspace('kb-quality-build-order-cycle-');
    ws.addPackage({ relDir: 'core/a', name: '@kb-labs/a', dependencies: { '@kb-labs/b': 'workspace:*' } });
    ws.addPackage({ relDir: 'core/b', name: '@kb-labs/b', dependencies: { '@kb-labs/a': 'workspace:*' } });

    const result = await buildOrderCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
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
    ws = createTempWorkspace('kb-quality-build-order-ok-');
    ws.addPackage({ relDir: 'core/core', name: '@kb-labs/core' });
    ws.addPackage({ relDir: 'sdk/sdk', name: '@kb-labs/sdk', dependencies: { '@kb-labs/core': 'workspace:*' } });

    const jsonResult = await buildOrderCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(jsonResult).toEqual({
      hasCircular: false,
      circular: [],
      layers: [['@kb-labs/core'], ['@kb-labs/sdk']],
      sorted: ['@kb-labs/core', '@kb-labs/sdk'],
      packageCount: 2,
      layerCount: 2,
    });

    const { ui, captured } = createCapturedUI();
    const scriptResult = await buildOrderCmd.execute(
      createMockContext({ ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { script: true } }),
    );
    expect(scriptResult).toEqual({});
    expect(captured.success.some((entry) => entry.message.includes('Layer 1'))).toBe(true);
  });
});

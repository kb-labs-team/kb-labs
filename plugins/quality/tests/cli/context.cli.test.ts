import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import contextCmd from '../../src/cli/commands/context.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:context', () => {
  it('returns workspace layer summary when no package is given', async () => {
    ws = createTempWorkspace('kb-quality-context-summary-');
    ws.addPackage({ relDir: 'core/a', name: '@kb-labs/core' });
    ws.addPackage({
      relDir: 'plugins/app/main',
      name: '@kb-labs/app',
      dependencies: { '@kb-labs/core': 'workspace:*' },
    });

    const res = await contextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(res).toEqual({
      totalPackages: 2,
      byLayer: {
        core: ['@kb-labs/core'],
        plugins: ['@kb-labs/app'],
      },
    });
  });

  it('computes coupling and dependents for a package and rejects unknown package names', async () => {
    ws = createTempWorkspace('kb-quality-context-pkg-');
    ws.addPackage({ relDir: 'core/a', name: '@kb-labs/core' });
    ws.addPackage({
      relDir: 'plugins/app/main',
      name: '@kb-labs/app',
      dependencies: { '@kb-labs/core': 'workspace:*' },
    });

    const ctxRes = await contextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { package: '@kb-labs/core', json: true } }),
    );
    expect(ctxRes).toMatchObject({
      name: '@kb-labs/core',
      layer: 0,
      dir: 'core/a',
      dependents: ['@kb-labs/app'],
      dependencies: [],
      coupling: { afferent: 1, efferent: 0, instability: 0 },
    });

    const errRes = await contextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { package: '@kb-labs/missing' } }),
    );
    expect(errRes).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_INPUT_INVALID',
        message: 'Package not found: @kb-labs/missing',
      },
    });
  });
});

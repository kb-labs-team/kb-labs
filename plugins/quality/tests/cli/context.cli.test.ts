import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  scanWorkspace: vi.fn(),
  buildPackageMap: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('../../src/core/index.js', () => ({
  scanWorkspace: mocks.scanWorkspace,
  buildPackageMap: mocks.buildPackageMap,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import contextCmd from '../../src/cli/commands/context.js';

const pkgCore = { name: '@kb-labs/core', layer: 0, dir: '/project/core/a', deps: [], devDeps: [] };
const pkgApp = { name: '@kb-labs/app', layer: 3, dir: '/project/plugins/app', deps: ['@kb-labs/core'], devDeps: [] };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue(undefined);
  mocks.scanWorkspace.mockReturnValue([pkgCore, pkgApp]);
  mocks.buildPackageMap.mockReturnValue(new Map([
    [pkgCore.name, pkgCore],
    [pkgApp.name, pkgApp],
  ]));
});

describe('quality:context', () => {
  it('returns workspace layer summary when no package is given', async () => {
    const res = await contextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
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
    const ctxRes = await contextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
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
      createMockContext({ ui: createCapturedUI().ui, cwd: '/project' }) as never,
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

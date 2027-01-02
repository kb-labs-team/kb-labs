import { describe, expect, it, vi } from 'vitest';

const setUserConfigValue = vi.hoisted(() => vi.fn(async (opts: { filePath: string; dryRun?: boolean }) => ({
  filePath: opts.filePath,
  changed: true,
  dryRun: Boolean(opts.dryRun),
})));
const unsetUserConfigValue = vi.hoisted(() => vi.fn(async (opts: { filePath: string; dryRun?: boolean }) => ({
  filePath: opts.filePath,
  changed: true,
  dryRun: Boolean(opts.dryRun),
})));

vi.mock('@kb-labs/core-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kb-labs/core-config')>(),
  setUserConfigValue,
  unsetUserConfigValue,
}));
vi.mock('../../config/shared', () => ({
  resolveConfigRoots: async () => ({ platformRoot: '/tmp/kb-platform' }),
  userConfigFileForScope: async () => '/tmp/kb-platform/.kb/kb.config.jsonc',
}));

import { adapterUnbind } from '../commands/unbind.js';

describe('kb marketplace unbind', () => {
  // case: S-016.6
  it('writes explicit null to platform.adapters.<slot> so generated config defaults stay overridden', async () => {
    setUserConfigValue.mockClear();
    unsetUserConfigValue.mockClear();

    const exitCode = await adapterUnbind.run(
      { cwd: '/tmp/kb-platform', ui: { success: vi.fn(), json: vi.fn(), write: vi.fn() } } as never,
      ['llm'],
      { json: true, 'dry-run': false },
    );

    expect(exitCode).toBe(0);
    expect(setUserConfigValue).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '/tmp/kb-platform/.kb/kb.config.jsonc',
      path: ['platform', 'adapters', 'llm'],
      value: null,
      dryRun: false,
    }));
    expect(unsetUserConfigValue).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '/tmp/kb-platform/.kb/kb.config.jsonc',
      path: ['platform', 'adapterOptions', 'llm'],
      dryRun: false,
    }));
  });
});

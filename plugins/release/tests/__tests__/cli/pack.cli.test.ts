import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLoader: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), succeed: vi.fn(), fail: vi.fn() })),
    useConfig: vi.fn().mockResolvedValue({ registry: 'http://127.0.0.1:1', bump: 'patch' }),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import packCommand from '../../../src/cli/commands/pack.js';
import { initTempGitRepo, type TempGitRepo } from '../helpers/fixture-helpers.js';

let repo: TempGitRepo | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

describe('release:pack', () => {
  it('returns the same typed verification failure in human and JSON modes', async () => {
    repo = initTempGitRepo('kb-pack-cli-', {
      packages: [{
        dir: 'packages/sdk',
        name: '@kb-labs/sdk',
        version: '1.0.0',
        extraPackageJson: { main: 'dist/missing.js', files: ['dist'] },
        files: { 'dist/placeholder.js': 'export const ok = true;\n' },
      }],
    });

    const jsonResult = await packCommand.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: repo.root }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    const textResult = await packCommand.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: repo.root }) as never,
      mockCLIInput({ flags: {} }),
    );

    expect(jsonResult).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(jsonResult).toEqual(textResult);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLoader: vi.fn(() => ({
      start: vi.fn(),
      stop: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
    })),
    useConfig: vi.fn(),
  };
});

import { useConfig } from '@kb-labs/sdk';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import buildCommand from '../../../src/cli/commands/build.js';
import { initTempGitRepo, type TempGitRepo } from '../helpers/fixture-helpers.js';

let repo: TempGitRepo;

beforeEach(() => {
  vi.resetAllMocks();
  repo = initTempGitRepo('kb-build-cli-', {
    packages: [{ dir: 'packages/sdk', name: '@kb-labs/sdk', version: '1.0.0', scripts: { build: 'echo ok' } }],
  });
  vi.mocked(useConfig).mockResolvedValue({
    registry: 'http://127.0.0.1:1',
    bump: 'patch',
    flows: { platform: {} },
  } as never);
});

afterEach(() => {
  repo.cleanup();
});

function createContextWithShell(shellExec: ReturnType<typeof vi.fn>) {
  const { ui } = createCapturedUI();
  const ctx = createMockContext({ ui, cwd: repo.root });
  (ctx as unknown as { api: { shell: { exec: typeof shellExec } } }).api.shell.exec = shellExec;
  return ctx;
}

describe('release:build', () => {
  it('BB-01: runs the configured build.script with NODE_ENV=production', async () => {
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      build: { script: 'build:affected' },
      flows: { platform: {} },
    } as never);
    const shellExec = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '', ok: true });
    const ctx = createContextWithShell(shellExec);

    const result = await buildCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'platform' } }));

    expect(result).toMatchObject({ ok: true });
    expect(shellExec).toHaveBeenCalledWith(
      'pnpm',
      ['run', 'build:affected'],
      expect.objectContaining({ env: { NODE_ENV: 'production' } }),
    );
  });

  it('keeps stdout diagnostics when a configured build fails with stderr warnings', async () => {
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      build: { script: 'build:affected' },
      flows: { platform: {} },
    } as never);
    const shellExec = vi.fn().mockResolvedValue({
      code: 1,
      stdout: 'ERROR in ./src/main.tsx\nModule not found',
      stderr: 'Warning: optional manifest metadata unavailable',
      ok: false,
    });
    const ctx = createContextWithShell(shellExec);

    const result = await buildCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'platform', json: true } }));

    expect(result).toMatchObject({
      ok: false,
      error: {
        cause: expect.stringContaining('ERROR in ./src/main.tsx\nModule not found'),
      },
    });
    expect((result as { error: { cause: string } }).error.cause).toContain('Warning: optional manifest metadata unavailable');
  });

  it('BB-02: falls back to buildPackages (per-package strategy) when no build.script is configured', async () => {
    const shellExec = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '', ok: true });
    const ctx = createContextWithShell(shellExec);

    const result = await buildCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'platform' } }));

    expect(result).toMatchObject({ ok: true });
    expect(shellExec).toHaveBeenCalledWith(
      'pnpm',
      ['run', 'build'],
      expect.objectContaining({ cwd: repo.packagePaths['@kb-labs/sdk'] }),
    );
  });

  it('BB-03: returns the same typed build failure in human and JSON modes', async () => {
    const shellExec = vi.fn().mockResolvedValue({ code: 1, stdout: '', stderr: 'compile failed', ok: false });

    const jsonResult = await buildCommand.execute(
      createContextWithShell(shellExec) as never,
      mockCLIInput({ flags: { flow: 'platform', json: true } }),
    );
    const textResult = await buildCommand.execute(
      createContextWithShell(shellExec) as never,
      mockCLIInput({ flags: { flow: 'platform' } }),
    );

    expect(jsonResult).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(jsonResult).toEqual(textResult);
  });

  it('carries the failed package build output in the failure cause', async () => {
    repo.cleanup();
    repo = initTempGitRepo('kb-build-cli-multi-', {
      packages: [
        { dir: 'packages/sdk', name: '@kb-labs/sdk', version: '1.0.0', scripts: { build: 'echo ok' } },
        {
          dir: 'packages/studio-app',
          name: '@kb-labs/studio-app',
          version: '1.0.0',
          scripts: { build: 'echo fail' },
          extraPackageJson: { dependencies: { '@kb-labs/sdk': 'workspace:*' } },
        },
      ],
    });
    const shellExec = vi.fn(async (_cmd: string, _args: string[], options?: { cwd?: string }) => {
      if (options?.cwd === repo.packagePaths['@kb-labs/studio-app']) {
        return {
          code: 1,
          stdout: 'ERROR in ./src/main.tsx\nModule not found',
          stderr: '',
          ok: false,
        };
      }
      return { code: 0, stdout: '', stderr: '', ok: true };
    });

    const result = await buildCommand.execute(
      createContextWithShell(shellExec) as never,
      mockCLIInput({ flags: { flow: 'platform', json: true } }),
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        cause: '@kb-labs/studio-app:\nERROR in ./src/main.tsx\nModule not found',
        diagnostics: [{ code: 'RELEASE_PACKAGE_BUILD_FAILED', message: 'Build failed for @kb-labs/studio-app.' }],
      },
    });
  });
});

import { vi } from 'vitest';
import { execa } from 'execa';
import { initTempGitRepo, type TempGitRepo } from './helpers/fixture-helpers.js';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  const loader = { start: vi.fn(), stop: vi.fn(), succeed: vi.fn(), fail: vi.fn() };
  return {
    ...actual,
    defineCommand: (command: { handler: unknown }) => command.handler,
    useConfig: vi.fn().mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      flows: { platform: {} },
    }),
    useLoader: vi.fn(() => loader),
  };
});

import buildCommand from '../../src/cli/commands/build.js';

export function createFailingBuildRepo(): TempGitRepo {
  return initTempGitRepo('kb-release-build-failure-', {
    workspaceGlobs: ['failing-package'],
    packages: [{
      dir: 'failing-package',
      name: '@kb-labs/failing-build-fixture',
      version: '1.0.0',
      scripts: { build: 'node build-failure.mjs' },
      files: {
        'build-failure.mjs': [
          "console.log('FIXTURE_BUILD_STDOUT_ERROR: module resolution failed');",
          "console.error('FIXTURE_BUILD_STDERR_WARNING: optional metadata unavailable');",
          'process.exitCode = 1;',
          '',
        ].join('\n'),
      },
    }],
  });
}

export async function runFailingBuild(tempRoot: string) {
  const mockShell = {
    async exec(command: string, args: string[] = [], options: { cwd?: string; env?: Record<string, string> } = {}) {
      const result = await execa(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        reject: false,
      });
      return {
        code: result.exitCode ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
        ok: result.exitCode === 0,
      };
    },
  };
  const handlerContext = { cwd: tempRoot, api: { shell: mockShell }, platform: {} };
  return buildCommand.execute(handlerContext as never, {
    flags: { flow: 'platform', json: true },
  } as never);
}

import { vi } from 'vitest';
import { execa } from 'execa';

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => fixture.root),
}));

vi.mock('../../src/core/index.js', async () => {
  const actual = await import('../../src/core/build.js');
  return {
    planRelease: vi.fn(),
    buildPackages: actual.buildPackages,
    mergeConfigWithFlow: vi.fn((config: unknown) => config),
  };
});

vi.mock('@kb-labs/sdk', () => {
  const loader = { start: vi.fn(), stop: vi.fn(), succeed: vi.fn(), fail: vi.fn() };
  return {
    defineCommand: (command: { handler: unknown }) => command.handler,
    useConfig: vi.fn().mockResolvedValue({}),
    useLoader: vi.fn(() => loader),
  };
});

import { planRelease } from '../../src/core/index.js';
import buildCommand from '../../src/cli/commands/build.js';

export async function runFailingBuild(tempRoot: string, packagePath: string) {
  fixture.root = tempRoot;
  vi.mocked(planRelease).mockResolvedValue({
    packages: [{ name: '@kb-labs/failing-build-fixture', path: packagePath }],
  } as never);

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

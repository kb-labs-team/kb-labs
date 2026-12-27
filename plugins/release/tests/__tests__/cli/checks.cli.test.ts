import { spawnSync } from 'node:child_process';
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

vi.mock('../../../src/shared/run-preflight.js', () => ({ runPreflightFor: vi.fn() }));

import { useConfig } from '@kb-labs/sdk';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { runPreflightFor } from '../../../src/shared/run-preflight.js';
import checksCommand from '../../../src/cli/commands/checks.js';
import { initTempGitRepo, type TempGitRepo } from '../helpers/fixture-helpers.js';

let repo: TempGitRepo;

function createContextWithRealShell(onExec?: () => void) {
  const { ui } = createCapturedUI();
  const ctx = createMockContext({ ui, cwd: repo.root });
  const shellExec = async (command: string, args: string[] = [], options?: { cwd?: string; env?: Record<string, string> }) => {
    onExec?.();
    const res = spawnSync(command, args, {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      encoding: 'utf-8',
    });
    return {
      code: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      ok: res.status === 0,
    };
  };
  (ctx as unknown as { api: { shell: { exec: typeof shellExec } } }).api.shell.exec = shellExec;
  return ctx;
}

beforeEach(() => {
  vi.resetAllMocks();
  repo = initTempGitRepo('kb-checks-cli-', {
    packages: [{ dir: 'packages/a', name: '@scope/a', version: '1.0.0' }],
  });
  vi.mocked(useConfig).mockResolvedValue({
    registry: 'http://127.0.0.1:1',
    bump: 'patch',
    checks: [{ id: 'dist-exports', command: process.execPath, args: ['-e', 'process.exit(0)'] }],
  } as never);
});

afterEach(() => {
  repo.cleanup();
});

describe('release:checks', () => {
  it('CB-01: all required checks pass — ok:true', async () => {
    const ctx = createContextWithRealShell();
    const result = await checksCommand.execute(ctx as never, mockCLIInput({ flags: { json: true } }));

    expect(result).toMatchObject({ ok: true });
  });

  it('CB-02 (regression): a failed optional check must not fail the overall run', async () => {
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      checks: [
        { id: 'dist-exports', command: process.execPath, args: ['-e', 'process.exit(0)'] },
        { id: 'pack-install', optional: true, command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(1)'] },
      ],
    } as never);

    const ctx = createContextWithRealShell();
    const result = await checksCommand.execute(ctx as never, mockCLIInput({ flags: { json: true } }));

    expect(result).toMatchObject({ ok: true, failed: ['pack-install'] });
    expect(result).not.toHaveProperty('result');
  });

  it('CB-03: a failed required (non-optional) check still fails the overall run', async () => {
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      checks: [
        { id: 'dist-exports', command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(1)'] },
      ],
    } as never);

    const ctx = createContextWithRealShell();
    const result = await checksCommand.execute(ctx as never, mockCLIInput({ flags: { json: true } }));

    expect(result).toMatchObject({
      ok: false,
      error: { diagnostics: [expect.objectContaining({ message: expect.stringContaining('dist-exports') })] },
    });
  });

  it('returns the same typed failure for failed checks in human and JSON modes', async () => {
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      checks: [
        { id: 'dist-exports', command: process.execPath, args: ['-e', 'console.error("missing export"); process.exit(1)'] },
      ],
    } as never);

    const jsonResult = await checksCommand.execute(
      createContextWithRealShell() as never,
      mockCLIInput({ flags: { json: true } }),
    );
    const textResult = await checksCommand.execute(
      createContextWithRealShell() as never,
      mockCLIInput({ flags: {} }),
    );

    expect(jsonResult).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(jsonResult).toEqual(textResult);
  });

  it('CB-04: --flow selects flow checks instead of the global check list', async () => {
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      checks: [{ id: 'global-fail', command: process.execPath, args: ['-e', 'process.exit(1)'] }],
      flows: {
        platform: {
          checks: [{ id: 'dist-exports', command: process.execPath, args: ['-e', 'process.exit(0)'] }],
        },
      },
    } as never);

    const ctx = createContextWithRealShell();
    const result = await checksCommand.execute(ctx as never, mockCLIInput({ flags: { json: true, flow: 'platform' } }));

    expect(result).toMatchObject({ ok: true, results: [expect.objectContaining({ id: 'dist-exports', ok: true })] });
  });

  it('CB-04: --json exposes a run report with ALL failing packages and classification, exit semantics unchanged', async () => {
    repo.cleanup();
    repo = initTempGitRepo('kb-checks-cli-multi-', {
      packages: [
        { dir: 'packages/a', name: '@scope/a', version: '1.0.0' },
        { dir: 'packages/b', name: '@scope/b', version: '1.0.0' },
      ],
    });
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      flows: {
        platform: {
          checks: [{
            id: 'pack-install',
            runIn: 'perPackage',
            command: process.execPath,
            args: [
              '-e',
              'const p = process.cwd(); if (p.endsWith("/a")) { console.error("ERROR: local staging registry unreachable at http://localhost:4873"); } else { console.error("Process terminated: timeout"); } process.exit(1);',
            ],
          }],
        },
      },
    } as never);

    const ctx = createContextWithRealShell();
    const result = await checksCommand.execute(ctx as never, mockCLIInput({ flags: { json: true, flow: 'platform' } }));

    expect(result).toMatchObject({
      ok: false,
      error: {
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('pack-install (@scope/a)'),
            path: repo.packagePaths['@scope/a'],
          }),
          expect.objectContaining({
            message: expect.stringContaining('pack-install (@scope/b)'),
            path: repo.packagePaths['@scope/b'],
          }),
        ]),
      },
    });
  });

  it('CB-05: --preflight failing stops before checks run; without the flag preflight is never invoked', async () => {
    let checkRan = false;
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'patch',
      checks: [{
        id: 'marker',
        runIn: 'repoRoot',
        command: process.execPath,
        args: ['-e', 'console.log("CHECK_RAN"); process.exit(0)'],
      }],
    } as never);
    const error = { code: 'KB_RELEASE_DOCKER_UNAVAILABLE', area: 'release', stage: 'preflight', severity: 'error', retryable: true, message: 'Docker is not available.', cause: 'down', hint: 'Start Docker' };
    vi.mocked(runPreflightFor).mockResolvedValue({
      ok: false,
      durationMs: 5,
      checks: [{ id: 'docker', status: 'failed', durationMs: 5, message: 'Docker daemon not reachable', error }],
    } as never);

    const ctx = createContextWithRealShell(() => {
      checkRan = true;
    });

    const result = await checksCommand.execute(ctx as never, mockCLIInput({ flags: { json: true, preflight: true } }));

    expect(checkRan).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      error: { diagnostics: [expect.objectContaining({ message: expect.stringContaining('preflight:docker') })] },
    });

    await checksCommand.execute(createContextWithRealShell() as never, mockCLIInput({ flags: { json: true } }));
    expect(runPreflightFor).toHaveBeenCalledTimes(1);
  });

  it('returns the same typed preflight failure in human and JSON modes', async () => {
    const error = { code: 'KB_RELEASE_DOCKER_UNAVAILABLE', area: 'release', stage: 'preflight', severity: 'error', retryable: true, message: 'Docker is not available.', cause: 'down', hint: 'Start Docker' };
    vi.mocked(runPreflightFor).mockResolvedValue({
      ok: false,
      durationMs: 5,
      checks: [{ id: 'docker', status: 'failed', durationMs: 5, message: 'Docker daemon not reachable', error }],
    } as never);

    const jsonResult = await checksCommand.execute(
      createContextWithRealShell() as never,
      mockCLIInput({ flags: { json: true, preflight: true } }),
    );
    const textResult = await checksCommand.execute(
      createContextWithRealShell() as never,
      mockCLIInput({ flags: { preflight: true } }),
    );

    expect(jsonResult).toMatchObject({ ok: false, error: { code: 'KB_RELEASE_DOCKER_UNAVAILABLE' } });
    expect(jsonResult).toEqual(textResult);
  });

  it('CB-06: --preflight passing proceeds to checks', async () => {
    vi.mocked(runPreflightFor).mockResolvedValue({ ok: true, durationMs: 1, checks: [] } as never);
    const result = await checksCommand.execute(
      createContextWithRealShell() as never,
      mockCLIInput({ flags: { json: true, preflight: true } }),
    );
    expect(result).toMatchObject({ ok: true, results: [expect.objectContaining({ id: 'dist-exports', ok: true })] });
  });
});

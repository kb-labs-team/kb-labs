import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { createFailingBuildRepo, runFailingBuild } from '@kb-labs/release/testing/build-failure';
import { wrapCliResult } from '@kb-labs/plugin-runtime';
import { executeCommandV3 } from '../v3/execute-command.js';

let repo: ReturnType<typeof createFailingBuildRepo> | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
  vi.clearAllMocks();
});

describe('release build failure diagnostics through a real package build', () => {
  it('returns the package stdout error in JSON when stderr contains only a warning', async () => {
    repo = createFailingBuildRepo();
    const tempRoot = repo.root;
    const json = vi.fn();
    const platformContainer = {
      executionBackend: {
        async execute(request: { descriptor: { requestId: string } }) {
          const result = await runFailingBuild(tempRoot);
          const now = Date.now();
          const wrapped = wrapCliResult({
            ok: true,
            data: result,
            executionMeta: {
              startTime: now,
              endTime: now,
              duration: 0,
              pluginId: '@kb-labs/release',
              pluginVersion: 'test',
              requestId: request.descriptor.requestId,
            },
          }, request.descriptor as never);
          if (wrapped.ok) {
            throw new Error('fixture build was expected to return a typed failure');
          }
          return { ok: false as const, error: { envelope: wrapped.error }, executionTimeMs: 1 };
        },
      },
    };

    const exitCode = await executeCommandV3({
      binaryName: 'kb',
      pluginId: '@kb-labs/release',
      pluginVersion: 'test',
      commandPath: 'release build run',
      handlerPath: 'dist/cli/commands/build.js',
      pluginRoot: join(tempRoot, 'plugin'),
      argv: [],
      flags: { flow: 'platform', json: true },
      cwd: tempRoot,
      ui: { json } as never,
      platform: {} as never,
      platformContainer: platformContainer as never,
    });
    const jsonOutput = JSON.stringify(json.mock.calls[0]?.[0]);

    expect(exitCode).toBe(1);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: 'KB_RUNTIME_COMMAND_FAILED',
        cause: expect.stringContaining('FIXTURE_BUILD_STDOUT_ERROR: module resolution failed'),
      }),
    }));
    expect(jsonOutput).toContain('FIXTURE_BUILD_STDERR_WARNING: optional metadata unavailable');
  });
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wrapCliResult } from '@kb-labs/plugin-runtime';
import { executeCommandV3 } from '../v3/execute-command.js';

let tempRoot: string | undefined;

afterEach(() => {
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
  vi.clearAllMocks();
});

describe('release build failure diagnostics through executeCommandV3', () => {
  it('returns the package stdout error in JSON when stderr contains only a warning', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kb-cli-build-failure-'));
    const scriptPath = join(tempRoot, 'build-failure.mjs');
    writeFileSync(
      scriptPath,
      [
        "console.log('FIXTURE_BUILD_STDOUT_ERROR: module resolution failed');",
        "console.error('FIXTURE_BUILD_STDERR_WARNING: optional metadata unavailable');",
        'process.exitCode = 1;',
        '',
      ].join('\n'),
      'utf8',
    );
    const root = tempRoot;
    const json = vi.fn();
    const platformContainer = {
      executionBackend: {
        async execute(request: { descriptor: { requestId: string } }) {
          const proc = spawnSync(process.execPath, [scriptPath], { cwd: root, encoding: 'utf8' });
          const cause = [proc.stdout.trim(), proc.stderr.trim()].filter(Boolean).join('\n');
          const now = Date.now();
          const wrapped = wrapCliResult({
            ok: true,
            data: {
              ok: false,
              error: {
                code: 'KB_RUNTIME_COMMAND_FAILED',
                message: 'Build failed',
                cause,
              },
            },
            executionMeta: {
              startTime: now,
              endTime: now,
              duration: 0,
              pluginId: '@kb-labs/fixture',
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
      pluginId: '@kb-labs/fixture',
      pluginVersion: 'test',
      commandPath: 'fixture build run',
      handlerPath: 'dist/cli/commands/build.js',
      pluginRoot: join(root, 'plugin'),
      argv: [],
      flags: { flow: 'platform', json: true },
      cwd: root,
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

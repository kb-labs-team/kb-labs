import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_QUALITY_POLICY } from '../../src/contracts/index.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  evaluateDevkitProvider,
  normalizeDevkitIssueFile,
  runTargetedDevkitPackageCheck,
  unwrapDevkitJson,
} from '../../src/core/devkit-provider.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/devkit-provider — JSON envelope unwrapping, config/binary honesty, and standards mapping', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('unwraps exit-0 and exit-1 kb-devkit JSON envelopes and normalizes macOS private paths', () => {
    expect(unwrapDevkitJson('')).toBeNull();
    expect(unwrapDevkitJson('plain text error')).toBeNull();
    expect(unwrapDevkitJson('{corrupt')).toBeNull();

    const exitZero = unwrapDevkitJson<{ ok: boolean }>('{"ok":true,"data":{"ok":true}}');
    expect(exitZero).toEqual({ ok: true, data: { ok: true } });

    const exitOne = unwrapDevkitJson<{ packages: Record<string, unknown> }>(
      JSON.stringify({
        ok: false,
        error: {
          code: 'KB_DEVKIT_STANDARDS_VIOLATIONS',
          message: '2 checks failed',
          data: { packages: { '@acme/a': { ok: false } } },
        },
      }),
    );
    expect(exitOne).toEqual({
      ok: false,
      errorCode: 'KB_DEVKIT_STANDARDS_VIOLATIONS',
      errorMessage: '2 checks failed',
      data: { packages: { '@acme/a': { ok: false } } },
    });

    expect(
      normalizeDevkitIssueFile('/private/var/folders/xx/repo/packages/a/src/index.ts', '/var/folders/xx/repo'),
    ).toBe('packages/a/src/index.ts');
  });

  // case: S-475.2
  it('distinguishes missing devkit.yaml, missing binary (127), fatal check error, and ready violations', async () => {
    const noConfigWs = await createTempQualityWorkspace();
    workspaces.push(noConfigWs);
    const noConfigRes = await evaluateDevkitProvider(
      await createExecutionEnv(noConfigWs.ctx),
      DEFAULT_QUALITY_POLICY,
    );
    expect(noConfigRes.health).toMatchObject({ id: 'devkit', available: false, status: 'unavailable' });
    expect(noConfigRes.standards).toEqual([]);

    let mode: 'enoent' | 'fatal' | 'ready' = 'enoent';
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (!cmd.includes('kb-devkit')) {
          return null;
        }
        if (mode === 'enoent') {
          return { code: 127, stdout: '', stderr: 'command not found: kb-devkit', ok: false };
        }
        if (mode === 'fatal') {
          return {
            code: 2,
            stdout: JSON.stringify({ ok: false, error: { code: 'KB_DEVKIT_CONFIG_INVALID', message: 'bad yaml' } }),
            stderr: '',
            ok: false,
          };
        }
        if (args[0] === 'deps') {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { packages: [{ name: '@acme/a', category: 'core' }] } }),
            stderr: '',
            ok: true,
          };
        }
        return {
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'KB_DEVKIT_STANDARDS_VIOLATIONS', message: 'violations found' },
            data: {
              packages: {
                '@acme/a': {
                  ok: false,
                  issues: [
                    { check: 'deps', severity: 'error', file: `${ws.dir}/packages/a/src/index.ts`, line: 3, message: 'Illegal dep', fix: 'Remove dep' },
                    { check: 'tsconfig', severity: 'warning', message: 'Non-blocking warning' },
                  ],
                },
              },
            },
          }),
          stderr: '',
          ok: false,
        };
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const env = await createExecutionEnv(ws.ctx);

    const missingBin = await evaluateDevkitProvider(env, DEFAULT_QUALITY_POLICY, 'sha1', true);
    expect(missingBin.health).toMatchObject({ available: false, status: 'unavailable' });

    mode = 'fatal';
    const fatalErr = await evaluateDevkitProvider(env, DEFAULT_QUALITY_POLICY, 'sha1', true);
    expect(fatalErr.health).toMatchObject({ available: true, status: 'error', reason: 'bad yaml' });
    expect(fatalErr.standards).toHaveLength(1);
    expect(fatalErr.standards[0]?.status).toBe('error');

    mode = 'ready';
    const ready = await evaluateDevkitProvider(env, DEFAULT_QUALITY_POLICY, 'sha1', true);
    expect(ready.health).toMatchObject({ available: true, status: 'ready' });
    expect(ready.depsGraph?.packages).toHaveLength(1);
    const depsStd = ready.standards.find((s) => s.id === 'devkit:deps')!;
    expect(depsStd.status).toBe('breached');
    expect(depsStd.violations[0]).toMatchObject({ path: 'packages/a/src/index.ts', line: 3 });
    expect(ready.standards.find((s) => s.id === 'devkit:tsconfig')?.status).toBe('met');

    const targeted = await runTargetedDevkitPackageCheck(env, ['@acme/a']);
    expect(targeted.ok).toBe(false);
    expect(targeted.findings[0]).toMatchObject({ pkg: '@acme/a', check: 'deps', file: 'packages/a/src/index.ts' });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import briefShowCommand from '../../src/cli/commands/brief-show.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type BriefShowResponse,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.3 — CLI `kb quality brief show`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.3
  it('resolves `--paths` and `--package` targets and separates human `ctx.ui.sideBox` from `--json` mode', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 30, error: 50 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['packages/core/**'], layer: 0, allowOnly: [] },
        {
          id: 'alpha',
          label: 'Alpha',
          globs: ['packages/alpha/**'],
          layer: 1,
          allowOnly: ['core'],
          forbid: ['legacy'],
          isolateSiblings: true,
        },
      ],
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('packages/alpha/package.json', JSON.stringify({ name: '@acme/alpha', version: '1.0.0' }));
    await ws.writeRawFile('packages/alpha/src/index.ts', makeTsCodeLines(18, 'export const a_'));
    await ws.writeRawFile('packages/alpha/src/index.test.ts', makeTsCodeLines(10, 'export const t_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed alpha package']);

    const pathsRes = (await briefShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({
        flags: {
          paths: 'packages/alpha/src/index.ts,packages/alpha/src/new-module.ts',
          json: true,
        },
      }),
    )) as BriefShowResponse;

    expect(pathsRes.policyPath).toBe(QUALITY_POLICY_PATH);
    expect(pathsRes.targets).toHaveLength(2);
    expect(pathsRes.targets[0]).toMatchObject({
      path: 'packages/alpha/src/index.ts',
      exists: true,
      packageName: '@acme/alpha',
      zoneId: 'alpha',
      codeLines: 18,
      remainingToWarn: 12,
      remainingToError: 32,
      allowedImports: ['core'],
      forbiddenImports: ['legacy'],
      isolateSiblings: true,
    });
    expect(pathsRes.targets[1]).toMatchObject({
      path: 'packages/alpha/src/new-module.ts',
      exists: false,
      codeLines: 0,
      remainingToError: 50,
    });
    expect(ws.cliCtx.ui.sideBox).not.toHaveBeenCalled();

    const pkgHumanRes = (await briefShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { package: '@acme/alpha' } }),
    )) as BriefShowResponse;

    expect(pkgHumanRes.targets.map((t) => t.path)).toEqual([
      'packages/alpha/src/index.test.ts',
      'packages/alpha/src/index.ts',
    ]);
    expect(ws.cliCtx.ui.sideBox).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ws.cliCtx.ui.sideBox).mock.calls[0]?.[0]).toMatchObject({
      title: 'Quality Agent Brief',
      summary: { Policy: QUALITY_POLICY_PATH, Targets: '2' },
    });
  });

  // case: S-475.3
  it('returns `KB_RUNTIME_INPUT_INVALID` failure with zero side effects when `--package` matches no source files', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    await ws.writeRawFile('packages/alpha/package.json', JSON.stringify({ name: '@acme/alpha' }));
    await ws.writeRawFile('packages/alpha/src/index.ts', 'export const ok = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial package']);

    const failRes = (await briefShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { package: '@acme/nonexistent-pkg', json: true } }),
    )) as CommandFailure;

    expect(failRes.ok).toBe(false);
    expect(failRes.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);
    expect(failRes.error.message).toContain('@acme/nonexistent-pkg');
    expect(await ws.rawFileExists(QUALITY_POLICY_PATH)).toBe(false);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
  });
});

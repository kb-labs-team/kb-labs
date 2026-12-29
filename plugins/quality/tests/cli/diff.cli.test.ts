import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import diffCommand from '../../src/cli/commands/diff.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityDiffResponse,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.3 — CLI `kb quality diff`', () => {
  const workspaces: TempQualityWorkspace[] = [];
  const unsafeCastExpr = ['as', 'any'].join(' ');

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.3
  it('passes clean diffs and fails breached diffs with `QUALITY_GATE_FAILED` + structured `error.diagnostics`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 25, error: 40 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['src/core/**'], layer: 0, allowOnly: [] },
        { id: 'app', label: 'App', globs: ['src/app/**'], layer: 1, allowOnly: ['core'] },
      ],
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('src/core/base.ts', 'export const BASE = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: baseline commit']);

    ws.git(['checkout', '-b', 'feat/diff-check']);
    await ws.writeRawFile('src/app/clean.ts', 'import { BASE } from "../core/base.js";\nexport const VAL = BASE + 1;\n');

    const cleanRes = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: {} }),
    )) as QualityDiffResponse;
    expect(cleanRes.passed).toBe(true);
    expect(cleanRes.breaches).toEqual([]);
    expect(ws.cliCtx.ui.success).toHaveBeenCalledTimes(1);

    await ws.writeRawFile('src/app/giant.ts', makeTsCodeLines(45, 'export const big_'));
    await ws.writeRawFile('src/core/base.ts', `import { VAL } from "../app/clean.js";\nexport const BAD = ({} ${unsafeCastExpr}).v ?? VAL;\n`);
    const policyBefore = await ws.readRawFile(QUALITY_POLICY_PATH);

    const breachedRes = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;

    expect(breachedRes.ok).toBe(false);
    expect(breachedRes.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBefore);
    expect(breachedRes.error.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'QUALITY_BUDGET_EXCEEDED',
          severity: 'error',
          path: 'src/app/giant.ts',
        }),
        expect.objectContaining({
          code: 'QUALITY_DIFF_GUARD_NO_EXPLICIT_AS_ANY',
          severity: 'error',
          path: 'src/core/base.ts',
          line: 2,
        }),
        expect.objectContaining({
          code: 'QUALITY_ZONE_BOUNDARY_BREACH',
          severity: 'error',
          path: 'src/core/base.ts',
          line: 1,
        }),
      ]),
    );
  });

  // case: S-475.3
  it('isolates `--staged` index blobs from working-tree edits and rejects non-Git directories with `KB_RUNTIME_INPUT_INVALID`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    await ws.writeRawFile('src/index.ts', 'export const seed = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial seed']);

    await ws.writeRawFile('src/feature.ts', 'export const stagedClean = true;\n');
    ws.git(['add', 'src/feature.ts']);
    await ws.writeRawFile('src/feature.ts', `export const dirtyWorktree = ({} ${unsafeCastExpr}).bad;\n`);

    const stagedPass = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { staged: true, json: true } }),
    )) as QualityDiffResponse;
    expect(stagedPass.passed).toBe(true);
    expect(stagedPass.stagedOnly).toBe(true);

    const worktreeFail = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;
    expect(worktreeFail.ok).toBe(false);
    expect(worktreeFail.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);

    const nonGitWs = await createTempQualityWorkspace({ initGit: false });
    workspaces.push(nonGitWs);
    await nonGitWs.writeRawFile('src/app.ts', 'export const x = 1;\n');

    const nonGitRes = (await diffCommand.execute(
      nonGitWs.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;
    expect(nonGitRes.ok).toBe(false);
    expect(nonGitRes.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import briefShowCommand from '../../src/cli/commands/brief-show.js';
import diffCommand from '../../src/cli/commands/diff.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type BriefShowResponse,
  type QualityDiffResponse,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.3 — Agent pre-edit brief show & diff-centric guardrails', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.3
  it('returns accurate budget headroom, oversized hotspot directives, scoped ceiling membership, and exact conventions from `kb quality brief show`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 40, error: 60 },
        testFileLines: { warn: 100, error: 150 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'foundation', label: 'Foundation', globs: ['packages/foundation/**'], layer: 0, allowOnly: [] },
        { id: 'legacy', label: 'Legacy', globs: ['packages/legacy/**'], layer: 0, allowOnly: [] },
        {
          id: 'features',
          label: 'Features',
          globs: ['packages/features/**'],
          layer: 1,
          allowOnly: ['foundation'],
          forbid: ['legacy'],
          isolateSiblings: true,
          forbidNodeBuiltins: true,
        },
      ],
      ratchets: {
        'budgets:prod-file-error': {
          granularity: 'scoped',
          ceilingTotal: 1,
          initialTotal: 1,
          entries: {
            'packages/features/alpha/hotspot.ts': 1,
          },
          lockedAt: '2026-12-29T00:00:00.000Z',
          reason: 'Legacy alpha controller under decomposition',
        },
      },
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('packages/features/alpha/hotspot.ts', makeTsCodeLines(72, 'export const hot_'));
    await ws.writeRawFile('packages/features/alpha/view.ts', makeTsCodeLines(50, 'export const view_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed zones, scoped ceiling, and initial hotspot']);

    // Second commit on hotspot.ts so it has multi-commit churn + error-budget excess
    await ws.writeRawFile('packages/features/alpha/hotspot.ts', makeTsCodeLines(75, 'export const hot_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'fix: patch legacy hotspot']);

    const briefResult = (await briefShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({
        flags: {
          paths:
            'packages/features/alpha/hotspot.ts,packages/features/alpha/view.ts,packages/features/alpha/new-helper.ts',
          json: true,
        },
      }),
    )) as BriefShowResponse;

    expect(briefResult.targets).toHaveLength(3);

    // 1. Oversized hotspot covered by active scoped debt ceiling
    const hotspotTarget = briefResult.targets[0]!;
    expect(hotspotTarget).toMatchObject({
      path: 'packages/features/alpha/hotspot.ts',
      exists: true,
      zoneId: 'features',
      codeLines: 75,
      remainingToWarn: -35,
      remainingToError: -15,
      isHotspot: true,
      underCeiling: true,
      allowedImports: ['foundation'],
      isolateSiblings: true,
      forbidNodeBuiltins: true,
    });
    expect(hotspotTarget.directive.trim().length).toBeGreaterThan(15);
    expect(hotspotTarget.forbiddenImports).toEqual(['legacy']);

    const expectedGuardIds = policy.diffGuards.filter((g) => g.enabled).map((g) => g.id);
    expect(hotspotTarget.activeConventions.map((conv) => conv.id)).toEqual(expectedGuardIds);

    // 2. Unlisted control file in warn band (not oversized error, not under ceiling)
    const unlistedView = briefResult.targets[1]!;
    expect(unlistedView).toMatchObject({
      path: 'packages/features/alpha/view.ts',
      exists: true,
      zoneId: 'features',
      codeLines: 50,
      remainingToWarn: -10,
      remainingToError: 10,
      underCeiling: false,
      allowedImports: ['foundation'],
      isolateSiblings: true,
      forbidNodeBuiltins: true,
    });

    // 3. Planned new file (does not exist yet)
    const planned = briefResult.targets[2]!;
    expect(planned).toMatchObject({
      path: 'packages/features/alpha/new-helper.ts',
      exists: false,
      codeLines: 0,
      remainingToWarn: 40,
      remainingToError: 60,
      isHotspot: false,
      underCeiling: false,
      zoneId: 'features',
    });
  });

  // case: S-475.3
  it('resolves divergent git merge-base, validates exact diagnostics, enforces the 2x2 --staged vs working-tree conflicting-blob matrix, and handles edge cases side-effect-free', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const unsafeCastExpr = ['as', 'any'].join(' ');

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 30, error: 50 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['src/core/**'], layer: 0, allowOnly: [] },
        {
          id: 'plugins',
          label: 'Plugins',
          globs: ['src/plugins/**'],
          layer: 1,
          allowOnly: ['core'],
          isolateSiblings: true,
          forbidNodeBuiltins: true,
        },
        { id: 'ui', label: 'UI', globs: ['src/ui/**'], layer: 2, allowOnly: ['core'], forbidNodeBuiltins: true },
      ],
      agentGuardrails: {
        blockOversizedGrowth: true,
        maxOversizedGrowthLines: 5,
        enforceDiffGuards: true,
        enforceRatchets: true,
      },
    };

    await ws.writeRawFile('.gitignore', 'dist/\n');
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('src/core/base.ts', 'export const BASE = 1;\n');
    await ws.writeRawFile('src/core/obsolete.ts', 'export const OBSOLETE = true;\n');
    await ws.writeRawFile('src/core/pure-rename.ts', 'export const PURE_RENAME = 1;\n');
    // File with pre-existing legacy unsafe cast on line 1 (must NOT trigger when untouched in context!)
    await ws.writeRawFile(
      'src/core/legacy-cast.ts',
      `export const legacyVal = ({} ${unsafeCastExpr}).ok;\n` + makeTsCodeLines(8, 'export const ctx_'),
    );
    // Legacy oversized file (60 lines >= 50 error budget) already committed on main
    await ws.writeRawFile('src/core/legacy-big.ts', makeTsCodeLines(60));
    await ws.writeRawFile(
      'src/plugins/p1/index.ts',
      'import { BASE } from "../../core/base.js";\nexport const P1 = BASE;\n',
    );
    await ws.writeRawFile('src/plugins/p2/index.ts', 'export const P2 = 2;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: baseline on main']);
    const expectedMergeBaseSha = ws.git(['rev-parse', 'HEAD']).trim();

    // Branch feat/agent-change, then advance main independently so main tip != merge-base!
    ws.git(['checkout', '-b', 'feat/agent-change']);
    ws.git(['checkout', 'main']);
    await ws.writeRawFile('src/core/main-diverged.ts', makeTsCodeLines(55, 'export const main_'));
    ws.git(['add', 'src/core/main-diverged.ts']);
    ws.git(['commit', '-m', 'feat: independent oversized commit on main after branch point']);
    const divergedMainTipSha = ws.git(['rev-parse', 'HEAD']).trim();
    expect(divergedMainTipSha).not.toBe(expectedMergeBaseSha);
    ws.git(['checkout', 'feat/agent-change']);

    // 1. Compliant changes covering:
    //    - rename of legacy-big.ts with +5 lines (60 -> 65, exact allowed maxOversizedGrowthLines threshold!)
    //    - pure rename without content modification (`pure-rename.ts` -> `pure-renamed.ts`)
    //    - deletion of `src/core/obsolete.ts`
    //    - clean edit at bottom of `src/core/legacy-cast.ts` leaving pre-existing line-1 `as any` untouched
    //    - ignored oversized untracked file `dist/huge-bundle.ts` (120 lines, ignored by .gitignore)
    ws.git(['mv', 'src/core/legacy-big.ts', 'src/core/legacy-renamed.ts']);
    await ws.writeRawFile('src/core/legacy-renamed.ts', makeTsCodeLines(65));
    ws.git(['mv', 'src/core/pure-rename.ts', 'src/core/pure-renamed.ts']);
    ws.git(['rm', 'src/core/obsolete.ts']);
    await ws.writeRawFile(
      'src/core/legacy-cast.ts',
      `export const legacyVal = ({} ${unsafeCastExpr}).ok;\n` +
        makeTsCodeLines(8, 'export const ctx_') +
        'export const cleanAppended = 99;\n',
    );
    await ws.writeRawFile('src/plugins/p1/helper.ts', 'export const helper = () => 123;\n');
    await ws.writeRawFile('dist/huge-bundle.ts', makeTsCodeLines(120, 'export const dist_'));

    const cleanDiff = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as QualityDiffResponse;

    expect(cleanDiff.passed).toBe(true);
    expect(cleanDiff.baseRef).toBe('main');
    expect(cleanDiff.mergeBaseSha).toBe(expectedMergeBaseSha);
    expect(cleanDiff.mergeBaseSha).not.toBe(divergedMainTipSha);
    expect(cleanDiff.changedFilesChecked).toBeGreaterThanOrEqual(4);
    expect(cleanDiff.breaches).toEqual([]);

    // Explicit --base pointing directly to expectedMergeBaseSha also passes identically
    const explicitBaseDiff = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { base: expectedMergeBaseSha, json: true } }),
    )) as QualityDiffResponse;
    expect(explicitBaseDiff.passed).toBe(true);
    expect(explicitBaseDiff.baseRef).toBe(expectedMergeBaseSha);
    expect(explicitBaseDiff.mergeBaseSha).toBe(expectedMergeBaseSha);

    // Invalid --base ref returns typed CommandFailure with zero side effects
    const policyBeforeInvalidBase = await ws.readRawFile(QUALITY_POLICY_PATH);
    const invalidBaseRes = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { base: 'refs/heads/nonexistent-branch-xyz', json: true } }),
    )) as CommandFailure;
    expect(invalidBaseRes.ok).toBe(false);
    expect(invalidBaseRes.error.code.length).toBeGreaterThan(0);
    expect(invalidBaseRes.error.message.trim().length).toBeGreaterThan(0);
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBeforeInvalidBase);

    // 2. Simultaneous breaches with exact per-diagnostic verification & zero side effects:
    //    (a) untracked oversized file (55 lines >= 50)
    //    (b) diff-guard violation (unsafe cast) on line 2 of src/ui/panel.ts
    //    (c) sibling-isolation breach (p1 importing p2 on line 1)
    //    (d) zone-boundary breach (core importing ui on line 1)
    //    (e) oversized growth +10 > 5 on renamed legacy-renamed.ts (60 -> 70)
    await ws.writeRawFile('src/plugins/p1/untracked-giant.ts', makeTsCodeLines(55));
    await ws.writeRawFile('src/ui/panel.ts', `export const x = 1;\nexport const bad = ({} ${unsafeCastExpr}).foo;\n`);
    await ws.writeRawFile(
      'src/plugins/p1/index.ts',
      'import { P2 } from "../p2/index.js";\nexport const P1 = P2;\n',
    );
    await ws.writeRawFile(
      'src/core/base.ts',
      'import { x } from "../ui/panel.js";\nexport const BASE = x;\n',
    );
    await ws.writeRawFile('src/core/legacy-renamed.ts', makeTsCodeLines(70));

    const policyBytesBeforeFail = await ws.readRawFile(QUALITY_POLICY_PATH);
    const indexBeforeFail = ws.git(['diff', '--cached', '--name-status']);

    const failedDiff = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;

    expect(failedDiff.ok).toBe(false);
    expect(failedDiff.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBytesBeforeFail);
    expect(ws.git(['diff', '--cached', '--name-status'])).toBe(indexBeforeFail);

    const diagnostics = failedDiff.error.diagnostics ?? [];
    expect(diagnostics.length).toBeGreaterThanOrEqual(5);
    for (const diag of diagnostics) {
      expect(diag.message.trim().length).toBeGreaterThan(5);
      expect(typeof diag.hint).toBe('string');
      expect((diag.hint ?? '').trim().length).toBeGreaterThan(5);
    }

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'QUALITY_BUDGET_EXCEEDED',
          severity: 'error',
          path: 'src/plugins/p1/untracked-giant.ts',
        }),
        expect.objectContaining({
          code: 'QUALITY_OVERSIZED_GROWTH',
          severity: 'error',
          path: 'src/core/legacy-renamed.ts',
        }),
        expect.objectContaining({
          code: 'QUALITY_DIFF_GUARD_NO_EXPLICIT_AS_ANY',
          severity: 'error',
          path: 'src/ui/panel.ts',
          line: 2,
        }),
        expect.objectContaining({
          code: 'QUALITY_SIBLING_ISOLATION_BREACH',
          severity: 'error',
          path: 'src/plugins/p1/index.ts',
          line: 1,
        }),
        expect.objectContaining({
          code: 'QUALITY_ZONE_BOUNDARY_BREACH',
          severity: 'error',
          path: 'src/core/base.ts',
          line: 1,
        }),
      ]),
    );
    const growthDiag = diagnostics.find((d) => d.code === 'QUALITY_OVERSIZED_GROWTH');
    expect(growthDiag?.message).toContain('+10');

    // 3. 2x2 `--staged` vs working-tree conflicting-blob matrix on the SAME file path (`src/ui/conflict.ts`):
    ws.git(['reset', '--hard', expectedMergeBaseSha]);
    ws.git(['clean', '-fd']);

    // Matrix Case A: Index staged blob = CLEAN, Working-tree file = DIRTY (`as any`)
    await ws.writeRawFile('src/ui/conflict.ts', 'export const cleanBlob = 1;\n');
    ws.git(['add', 'src/ui/conflict.ts']);
    await ws.writeRawFile('src/ui/conflict.ts', `export const dirtyWorktree = ({} ${unsafeCastExpr}).bad;\n`);

    const stagedCleanWorktreeDirty = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { staged: true, json: true } }),
    )) as QualityDiffResponse;
    expect(stagedCleanWorktreeDirty.passed).toBe(true);
    expect(stagedCleanWorktreeDirty.stagedOnly).toBe(true);
    expect(stagedCleanWorktreeDirty.changedFilesChecked).toBe(1);

    const worktreeDirtyRes = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;
    expect(worktreeDirtyRes.ok).toBe(false);
    expect(worktreeDirtyRes.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(worktreeDirtyRes.error.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'QUALITY_DIFF_GUARD_NO_EXPLICIT_AS_ANY',
          path: 'src/ui/conflict.ts',
          line: 1,
        }),
      ]),
    );

    // Matrix Case B: Index staged blob = DIRTY (`as any`), Working-tree file = CLEAN
    ws.git(['add', 'src/ui/conflict.ts']);
    await ws.writeRawFile('src/ui/conflict.ts', 'export const cleanWorktreeNow = 2;\n');

    const stagedDirtyWorktreeClean = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { staged: true, json: true } }),
    )) as CommandFailure;
    expect(stagedDirtyWorktreeClean.ok).toBe(false);
    expect(stagedDirtyWorktreeClean.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(stagedDirtyWorktreeClean.error.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'QUALITY_DIFF_GUARD_NO_EXPLICIT_AS_ANY',
          path: 'src/ui/conflict.ts',
          line: 1,
        }),
      ]),
    );

    const worktreeCleanRes = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as QualityDiffResponse;
    expect(worktreeCleanRes.passed).toBe(true);
    expect(worktreeCleanRes.stagedOnly).toBe(false);

    // 4. Scoped ratchet breach via `quality diff` (`enforceRatchets: true`):
    //    Freeze `src/core/legacy-big.ts` under ceiling 1, shrink `legacy-big.ts` below budget,
    //    and bloat unlisted `src/plugins/p2/index.ts` to 55 lines (>= 50 error budget)!
    ws.git(['reset', '--hard', expectedMergeBaseSha]);
    ws.git(['clean', '-fd']);
    const ratchetPolicy: QualityPolicy = {
      ...policy,
      ratchets: {
        'budgets:prod-file-error': {
          granularity: 'scoped',
          ceilingTotal: 1,
          initialTotal: 1,
          entries: { 'src/core/legacy-big.ts': 1 },
          lockedAt: '2026-12-29T00:00:00.000Z',
        },
      },
    };
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(ratchetPolicy));
    await ws.writeRawFile('src/core/legacy-big.ts', makeTsCodeLines(20));
    await ws.writeRawFile('src/plugins/p2/index.ts', makeTsCodeLines(55, 'export const p2_'));

    const ratchetDiffFail = (await diffCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as CommandFailure;
    expect(ratchetDiffFail.ok).toBe(false);
    expect(ratchetDiffFail.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(ratchetDiffFail.error.diagnostics?.some((d) => d.path === 'src/plugins/p2/index.ts')).toBe(true);
  });
});

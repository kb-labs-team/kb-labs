import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import {
  createExecutionEnv,
  evaluateQualityDiff,
  serializeQualityPolicy,
} from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

const TS_IGNORE_LINE = `// ${['@', 'ts-ignore'].join('')} unsafe suppression`;

describe('core/diff-evaluator — merge-base, staged isolation, -M renames, untracked budgets, diff-guards, and strict mode', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.3
  it('rejects non-Git directories and invalid base refs with KB_RUNTIME_INPUT_INVALID and zero side effects', async () => {
    const nonGit = await createTempQualityWorkspace({ initGit: false });
    workspaces.push(nonGit);
    await expect(evaluateQualityDiff(await createExecutionEnv(nonGit.ctx))).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
    });

    const gitWs = await createTempQualityWorkspace();
    workspaces.push(gitWs);
    await gitWs.writeRawFile('src/a.ts', 'export const a = 1;\n');
    gitWs.git(['add', '.']);
    gitWs.git(['commit', '-m', 'feat: init']);
    await expect(
      evaluateQualityDiff(await createExecutionEnv(gitWs.ctx), { baseRef: 'refs/heads/no-such-branch' }),
    ).rejects.toMatchObject({ code: QUALITY_ERROR_CODES.INVALID_INPUT });
  });

  // case: S-475.3
  it('evaluates merge-base diffs, -M renames, untracked oversized files, diff guards, staged isolation, and strict mode', async () => {
    const ws = await createTempQualityWorkspace({ branch: 'main' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 20, error: 30 },
        testFileLines: { warn: 40, error: 60 },
        maxNestingWarn: 5,
      },
      agentGuardrails: {
        blockOversizedGrowth: true,
        maxOversizedGrowthLines: 5,
        enforceDiffGuards: true,
        enforceRatchets: true,
      },
      ratchets: {
        'budgets:prod-file-error': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'src/legacy.ts': 1 },
        },
      },
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('src/legacy.ts', makeTsCodeLines(35));
    await ws.writeRawFile('src/retired.ts', makeTsCodeLines(34));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: base on main']);
    const forkSha = ws.git(['rev-parse', 'HEAD']).trim();

    ws.git(['checkout', '-b', 'codex/feature']);
    ws.git(['mv', 'src/legacy.ts', 'src/legacy-renamed.ts']);
    await ws.writeRawFile('src/legacy-renamed.ts', makeTsCodeLines(38));
    ws.git(['rm', 'src/retired.ts']);
    ws.git(['add', '-A']);
    ws.git(['commit', '-m', 'refactor: rename legacy (+3 <= 5) and remove retired oversized file']);

    // Advance main independently so merge-base differs from main tip
    ws.git(['checkout', 'main']);
    await ws.writeRawFile('src/main-only.ts', makeTsCodeLines(45));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: unrelated oversized commit on main']);
    ws.git(['checkout', 'codex/feature']);

    const env = await createExecutionEnv(ws.ctx);
    const cleanBranchDiff = await evaluateQualityDiff(env);
    expect(cleanBranchDiff.passed).toBe(true);
    expect(cleanBranchDiff.mergeBaseSha).toBe(forkSha);
    expect(cleanBranchDiff.burnedDown).toEqual([
      { standardId: 'budgets:prod-file-error', path: 'src/retired.ts', delta: -1 },
    ]);

    // In --strict mode, ratcheted/pre-existing oversized file fails the gate
    const strictDiff = await evaluateQualityDiff(env, { strict: true });
    expect(strictDiff.passed).toBe(false);
    expect(strictDiff.breaches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'QUALITY_BUDGET_EXCEEDED', path: 'src/legacy-renamed.ts' }),
      ]),
    );

    // Stage a clean change while keeping dirty working-tree violations & an untracked giant file
    await ws.writeRawFile('src/staged-clean.ts', makeTsCodeLines(10));
    ws.git(['add', 'src/staged-clean.ts']);
    await ws.writeRawFile('src/staged-clean.ts', `${makeTsCodeLines(10)}${TS_IGNORE_LINE}\n`);
    await ws.writeRawFile('src/untracked-giant.ts', makeTsCodeLines(32));
    await ws.writeRawFile('src/legacy-renamed.ts', makeTsCodeLines(45));

    const stagedRes = await evaluateQualityDiff(env, { stagedOnly: true });
    expect(stagedRes.passed).toBe(true);
    expect(stagedRes.stagedOnly).toBe(true);
    expect(stagedRes.breaches).toEqual([]);

    const workingRes = await evaluateQualityDiff(env);
    expect(workingRes.passed).toBe(false);
    expect(workingRes.breaches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'QUALITY_DIFF_GUARD_NO_TS_IGNORE', path: 'src/staged-clean.ts', line: 11 }),
        expect.objectContaining({ code: 'QUALITY_BUDGET_EXCEEDED', path: 'src/untracked-giant.ts' }),
        expect.objectContaining({ code: 'QUALITY_OVERSIZED_GROWTH', path: 'src/legacy-renamed.ts' }),
      ]),
    );
  });
});

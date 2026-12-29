import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import {
  applyRatchetMutationToPolicy,
  computeBudgetPreview,
  detectWorkspaceWritable,
  loadQualityPolicy,
  normalizeQualityPolicy,
  serializeQualityPolicy,
  validateModularityBudgets,
  writeQualityPolicy,
  type PreviewableFile,
  type RawStandardFinding,
} from '../../src/core/policy-store.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/policy-store — budget validation, sorted serialization, EROFS patch mode, 3 previews, and anti-whack-a-mole', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('normalizes partial policies, rejects warn > error budgets, and serializes sorted nested keys', () => {
    expect(normalizeQualityPolicy(null)).toEqual(DEFAULT_QUALITY_POLICY);

    expect(() =>
      validateModularityBudgets({
        prodFileLines: { warn: 900, error: 600 },
        testFileLines: { warn: 900, error: 1400 },
        maxNestingWarn: 6,
      }),
    ).toThrowError(expect.objectContaining({ code: QUALITY_ERROR_CODES.INVALID_INPUT }));

    expect(() =>
      normalizeQualityPolicy({ budgets: { maxNestingWarn: 0 } }),
    ).toThrowError(expect.objectContaining({ code: QUALITY_ERROR_CODES.INVALID_INPUT }));

    const policy = normalizeQualityPolicy({
      ratchets: {
        'z:rule': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 99,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'src/z.ts': 2, 'src/a.ts': 1, 'src/zero.ts': 0 },
        },
      },
    });
    expect(policy.ratchets['z:rule']).toMatchObject({
      ceilingTotal: 3,
      initialTotal: 3,
      entries: { 'src/a.ts': 1, 'src/z.ts': 2 },
    });

    const serialized = serializeQualityPolicy(policy);
    expect(serialized.endsWith('\n')).toBe(true);
    const parsedEntries = JSON.parse(serialized).ratchets['z:rule'].entries as Record<string, number>;
    expect(Object.keys(parsedEntries)).toEqual(['src/a.ts', 'src/z.ts']);
  });

  // case: S-475.4
  it('persists .kb/quality.json on writable workspaces and returns patchJson on EROFS read-only workspaces', async () => {
    const writableWs = await createTempQualityWorkspace();
    workspaces.push(writableWs);
    const writableEnv = await createExecutionEnv(writableWs.ctx);

    const writeOk = await writeQualityPolicy(writableEnv, DEFAULT_QUALITY_POLICY);
    expect(writeOk.isWorkspaceWritable).toBe(true);
    expect(await writableWs.rawFileExists(QUALITY_POLICY_PATH)).toBe(true);
    expect((await loadQualityPolicy(writableEnv)).exists).toBe(true);

    const roWs = await createTempQualityWorkspace({ readOnlyWrites: true });
    workspaces.push(roWs);
    const roEnv = await createExecutionEnv(roWs.ctx);
    const roRes = await writeQualityPolicy(roEnv, DEFAULT_QUALITY_POLICY);
    expect(roRes.isWorkspaceWritable).toBe(false);
    expect(roRes.patchJson).toContain('"schema": "kb.quality-policy/1"');
    expect(await roWs.rawFileExists(QUALITY_POLICY_PATH)).toBe(false);
    expect(await detectWorkspaceWritable(roEnv)).toBe(false);
  });

  // case: S-475.4
  it('computes all 3 budget preview transitions and blocks anti-whack-a-mole unlisted path breaches on tighten', () => {
    const files: PreviewableFile[] = [
      { path: 'src/a.ts', role: 'prod', codeLines: 120 },
      { path: 'src/b.ts', role: 'prod', codeLines: 90 },
    ];

    // 1. Lowering budget 900 -> 80 without ceiling recommends offer-freeze (2)
    const freezePreview = computeBudgetPreview(files, DEFAULT_QUALITY_POLICY, {
      budgets: { prodFileLines: { warn: 50, error: 80 }, testFileLines: { warn: 200, error: 400 }, maxNestingWarn: 6 },
    });
    expect(freezePreview.transition).toMatchObject({ kind: 'offer-freeze', recommendedCeiling: 2 });

    const finding = (p: string): RawStandardFinding => ({
      key: p,
      scopeKey: p,
      kind: 'file',
      path: p,
      message: 'over',
    });
    const frozen = applyRatchetMutationToPolicy(
      {
        ...DEFAULT_QUALITY_POLICY,
        budgets: { prodFileLines: { warn: 50, error: 80 }, testFileLines: { warn: 200, error: 400 }, maxNestingWarn: 6 },
      },
      'budgets:prod-file-error',
      'freeze',
      [finding('src/a.ts'), finding('src/b.ts')],
    ).nextPolicy;

    // 2. Raising budget 80 -> 100 drops errors from 2 to 1 (< ceiling 2) -> offer-tighten (1)
    const tightenPreview = computeBudgetPreview(files, frozen, {
      budgets: { prodFileLines: { warn: 60, error: 100 }, testFileLines: { warn: 200, error: 400 }, maxNestingWarn: 6 },
    });
    expect(tightenPreview.transition).toMatchObject({ kind: 'offer-tighten', recommendedCeiling: 1 });

    // 3. Raising budget 80 -> 200 drops errors to 0 (< ceiling 2) -> offer-lock-strict (0)
    const strictPreview = computeBudgetPreview(files, frozen, {
      budgets: { prodFileLines: { warn: 150, error: 200 }, testFileLines: { warn: 200, error: 400 }, maxNestingWarn: 6 },
    });
    expect(strictPreview.transition).toMatchObject({ kind: 'offer-lock-strict', recommendedCeiling: 0 });

    // Anti-whack-a-mole: fixing src/b.ts while breaking unlisted src/c.ts keeps total=2, but tighten MUST reject!
    expect(() =>
      applyRatchetMutationToPolicy(frozen, 'budgets:prod-file-error', 'tighten', [
        finding('src/a.ts'),
        finding('src/c.ts'),
      ]),
    ).toThrowError(expect.objectContaining({ code: QUALITY_ERROR_CODES.INVALID_INPUT }));

    const tightened = applyRatchetMutationToPolicy(frozen, 'budgets:prod-file-error', 'tighten', [finding('src/a.ts')]);
    expect(tightened.newCeiling).toBe(1);
    expect(tightened.nextPolicy.ratchets['budgets:prod-file-error']?.entries).toEqual({ 'src/a.ts': 1 });

    const locked: QualityPolicy = applyRatchetMutationToPolicy(
      tightened.nextPolicy,
      'budgets:prod-file-error',
      'lock-strict',
      [],
    ).nextPolicy;
    expect(locked.ratchets['budgets:prod-file-error']).toBeUndefined();
  });
});

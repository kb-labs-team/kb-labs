import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import {
  applyRatchetMutationToPolicy,
  computeBudgetPreview,
  loadQualityPolicy,
  normalizeQualityPolicy,
  saveQualityRatchetRecord,
  saveQualitySettingsState,
  serializeQualityPolicy,
  validateModularityBudgets,
  type PreviewableFile,
  type RawStandardFinding,
} from '../../src/core/policy-store.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/policy-store — budget validation, kb.config.jsonc plugins.quality loading, documentDatabase ratchets, 3 previews, and anti-whack-a-mole', () => {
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
  it('merges kb.config.jsonc plugins.quality with documentDatabase ratchets & settings_state while never writing repository files', async () => {
    const ws = await createTempQualityWorkspace({
      readOnlyWrites: true,
      config: {
        budgets: {
          prodFileLines: { warn: 400, error: 700 },
          testFileLines: { warn: 800, error: 1200 },
          maxNestingWarn: 5,
        },
        ratchets: {
          'budgets:prod-file-error': {
            granularity: 'scoped',
            initialTotal: 2,
            ceilingTotal: 2,
            lockedAt: '2026-12-29T00:00:00.000Z',
            entries: { 'src/a.ts': 1, 'src/b.ts': 1 },
          },
        },
      },
    });
    workspaces.push(ws);

    const env = await createExecutionEnv(ws.ctx);
    const initialLoad = await loadQualityPolicy(env);
    expect(initialLoad.hasCustomConfig).toBe(true);
    expect(initialLoad.policy.budgets.prodFileLines).toEqual({ warn: 400, error: 700 });
    expect(initialLoad.policy.ratchets['budgets:prod-file-error']?.ceilingTotal).toBe(2);

    // Tighten ratchet in documentDatabase even on a readOnlyWrites filesystem (zero repo files touched!)
    await saveQualityRatchetRecord(env, 'budgets:prod-file-error', {
      granularity: 'scoped',
      initialTotal: 2,
      ceilingTotal: 1,
      lockedAt: '2026-12-30T00:00:00.000Z',
      entries: { 'src/a.ts': 1 },
    });
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']).toMatchObject({
      ceilingTotal: 1,
      entries: { 'src/a.ts': 1 },
    });

    // Retire ratchet to strict (0) — overrides baseline ratchets from config
    await saveQualityRatchetRecord(env, 'budgets:prod-file-error', null);
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']).toBeUndefined();

    // Standalone PUT /settings override persists in documentDatabase, and persistOverride: false clears it back to plugins.quality
    await saveQualitySettingsState(env, {
      ...initialLoad.policy,
      budgets: {
        prodFileLines: { warn: 300, error: 500 },
        testFileLines: { warn: 800, error: 1200 },
        maxNestingWarn: 5,
      },
    });
    expect((await loadQualityPolicy(env)).policy.budgets.prodFileLines).toEqual({ warn: 300, error: 500 });

    await saveQualitySettingsState(env, initialLoad.policy, { persistOverride: false });
    expect((await loadQualityPolicy(env)).policy.budgets.prodFileLines).toEqual({ warn: 400, error: 700 });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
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

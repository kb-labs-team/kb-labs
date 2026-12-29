import { afterEach, describe, expect, it } from 'vitest';
import { ActivityService } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_CONFIG_SECTION,
  QUALITY_ERROR_CODES,
} from '../../src/contracts/index.js';
import {
  getQualitySettings,
  listQualityDebt,
  mutateQualityRatchet,
  previewQualitySettings,
  refreshQualityProviders,
  updateQualitySettings,
} from '../../src/core/quality-governance.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/quality-governance — provider refresh, settings preview/update, ratchet mutations, Activity milestones, and debt list', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('validates governance inputs and executes preview -> update -> freeze -> tighten -> lock-strict with Activity milestones', async () => {
    const ws = await createTempQualityWorkspace({
      role: 'project-admin',
      shellInterceptor: (cmd) => {
        if (cmd.includes('knip')) {
          return { code: 1, stdout: JSON.stringify({ files: ['src/orphan.ts'], issues: [] }), stderr: '', ok: false };
        }
        return null;
      },
    });
    const svc = new ActivityService(ws.activityDocs);
    ws.activityService.execute = (ctx, op, input) => svc.execute(ctx, op, input);
    workspaces.push(ws);

    await ws.writeRawFile('knip.json', '{}\n');
    await ws.writeRawFile('src/big.ts', makeTsCodeLines(45));
    await ws.writeRawFile('src/orphan.ts', 'export const dead = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed governance workspace']);

    const env = await createExecutionEnv(ws.ctx);

    await expect(refreshQualityProviders(env, { provider: 'invalid' as 'all' })).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
    });
    await expect(listQualityDebt(env, { kind: 'bad-kind' })).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
    });

    const initial = await getQualitySettings(env);
    expect(initial.hasCustomConfig).toBe(false);
    expect(initial.configSection).toBe(QUALITY_CONFIG_SECTION);

    const preview = await previewQualitySettings(env, {
      budgets: {
        prodFileLines: { warn: 20, error: 35 },
        testFileLines: { warn: 40, error: 80 },
        maxNestingWarn: 5,
      },
    });
    expect(preview.transition).toMatchObject({ kind: 'offer-freeze', recommendedCeiling: 1 });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const updated = await updateQualitySettings(env, {
      policy: {
        ...DEFAULT_QUALITY_POLICY,
        budgets: {
          prodFileLines: { warn: 20, error: 35 },
          testFileLines: { warn: 40, error: 80 },
          maxNestingWarn: 5,
        },
      },
    });
    expect(updated.ok).toBe(true);
    expect(updated.configSection).toBe(QUALITY_CONFIG_SECTION);
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    await expect(
      mutateQualityRatchet(env, { standardId: 'diff-guard:no-ts-ignore', action: 'freeze' }),
    ).rejects.toMatchObject({ code: QUALITY_ERROR_CODES.INVALID_INPUT });

    const frozen = await mutateQualityRatchet(env, {
      standardId: 'budgets:prod-file-error',
      action: 'freeze',
      reason: 'Freeze big.ts during refactor',
    });
    expect(frozen).toMatchObject({ previousCeiling: null, newCeiling: 1 });

    const refreshed = await refreshQualityProviders(env, { provider: 'knip' });
    expect(refreshed.providers.find((p) => p.id === 'knip')?.status).toBe('ready');

    const debt = await listQualityDebt(env, { kind: 'all' });
    expect(debt.items.map((d) => d.category)).toEqual(['hotspot', 'ceiling', 'dead-code']);
    expect(debt.items[0]?.rank).toBe(1);

    await ws.writeRawFile('src/big.ts', makeTsCodeLines(15));
    const tightened = await mutateQualityRatchet(env, {
      standardId: 'budgets:prod-file-error',
      action: 'tighten',
    });
    expect(tightened).toMatchObject({ previousCeiling: 1, newCeiling: 0 });

    const locked = await mutateQualityRatchet(env, {
      standardId: 'budgets:prod-file-error',
      action: 'lock-strict',
    });
    expect(locked).toMatchObject({ previousCeiling: 0, newCeiling: 0 });

    const history = await ws.getActivitySnapshot('history');
    const eventTypes = history.records.map((r) => ('type' in r ? r.type : '')).filter(Boolean);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'quality.policy.updated',
        'quality.ceiling.frozen',
        'quality.ceiling.tightened',
        'quality.ceiling.locked-strict',
      ]),
    );
  });
});

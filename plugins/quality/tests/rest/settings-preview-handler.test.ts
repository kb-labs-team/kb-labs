import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy, serializeQualityPolicy } from '../../src/core/index.js';
import settingsPreviewHandler from '../../src/rest/handlers/settings-preview-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 — REST `POST /v1/plugins/quality/settings/preview`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('blocks `developer` (`403`) and computes `offer-freeze`, `offer-tighten`, and `offer-lock-strict` for `project-admin` with 0 disk mutations', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    await ws.writeRawFile('src/high.ts', makeTsCodeLines(110));
    await ws.writeRawFile('src/mid.ts', makeTsCodeLines(85));
    await ws.writeRawFile('src/low.ts', makeTsCodeLines(20));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed files for budget preview']);

    const dev = ws.withRole('developer');
    await expect(
      settingsPreviewHandler.execute(dev.ctx, { body: { budgets: DEFAULT_QUALITY_POLICY.budgets } }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const freezePreview = await settingsPreviewHandler.execute(ws.ctx, {
      body: {
        budgets: {
          prodFileLines: { warn: 50, error: 80 },
          testFileLines: { warn: 200, error: 300 },
          maxNestingWarn: 6,
        },
      },
    });
    expect(freezePreview.prodErrorCount).toBe(2);
    expect(freezePreview.transition).toEqual({
      kind: 'offer-freeze',
      recommendedCeiling: 2,
      deltaFiles: 2,
    });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const frozenPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 50, error: 80 }, testFileLines: { warn: 200, error: 300 }, maxNestingWarn: 6 },
      ratchets: {
        'budgets:prod-file-error': {
          granularity: 'scoped',
          initialTotal: 2,
          ceilingTotal: 2,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'src/high.ts': 1, 'src/mid.ts': 1 },
        },
      },
    };
    const savedBytes = serializeQualityPolicy(frozenPolicy);
    ws.setPluginConfig(frozenPolicy as unknown as Record<string, unknown>);
    const env = await createExecutionEnv(ws.ctx);

    const tightenPreview = await settingsPreviewHandler.execute(ws.ctx, {
      body: {
        budgets: { prodFileLines: { warn: 60, error: 100 }, testFileLines: { warn: 200, error: 300 }, maxNestingWarn: 6 },
      },
    });
    expect(tightenPreview.transition).toMatchObject({ kind: 'offer-tighten', recommendedCeiling: 1 });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(savedBytes);

    const strictPreview = await settingsPreviewHandler.execute(ws.ctx, {
      body: {
        budgets: { prodFileLines: { warn: 90, error: 140 }, testFileLines: { warn: 200, error: 300 }, maxNestingWarn: 6 },
      },
    });
    expect(strictPreview.transition).toMatchObject({ kind: 'offer-lock-strict', recommendedCeiling: 0 });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(savedBytes);
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });

  // case: S-475.4
  it('rejects inverted thresholds (`warn > error`) with `400 KB_RUNTIME_INPUT_INVALID`', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    await expect(
      settingsPreviewHandler.execute(ws.ctx, {
        body: {
          budgets: {
            prodFileLines: { warn: 120, error: 80 },
            testFileLines: { warn: 200, error: 300 },
            maxNestingWarn: 6,
          },
        },
      }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
  });
});

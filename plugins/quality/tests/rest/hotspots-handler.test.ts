import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import hotspotsHandler from '../../src/rest/handlers/hotspots-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.2 — REST `GET /v1/plugins/quality/hotspots`', () => {
  const workspaces: TempQualityWorkspace[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('filters hotspots by `filter`, `zone`, `search`, and `limit` across Git churn history with zero Activity noise', async () => {
    const ws = await createTempQualityWorkspace({ role: 'viewer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 20, error: 40 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['src/core/**'], layer: 0 },
        { id: 'ui', label: 'UI', globs: ['src/ui/**'], layer: 1 },
      ],
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('src/core/over-budget.ts', makeTsCodeLines(46, 'export const ob_'));
    await ws.writeRawFile('src/ui/fast-grower.ts', makeTsCodeLines(4, 'export const fg_'));
    await ws.writeRawFile('src/core/tiny.ts', 'export const tiny = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: baseline hotspots']);

    await ws.writeRawFile('src/ui/fast-grower.ts', makeTsCodeLines(16, 'export const fg_'));
    ws.git(['add', 'src/ui/fast-grower.ts']);
    ws.git(['commit', '-m', 'feat: grow ui module']);

    const overBudget = await hotspotsHandler.execute(ws.ctx, {
      query: { window: '30d', filter: 'over-budget' },
    });
    expect(overBudget.items.map((i) => i.path)).toEqual(['src/core/over-budget.ts']);
    expect(overBudget.items[0]?.budgetStatus).toBe('error');

    const uiFast = await hotspotsHandler.execute(ws.ctx, {
      query: { filter: 'fastest-growing', zone: 'ui' },
    });
    expect(uiFast.items).toHaveLength(1);
    expect(uiFast.items[0]).toMatchObject({
      path: 'src/ui/fast-grower.ts',
      zoneId: 'ui',
      netDelta: 16,
    });

    const searched = await hotspotsHandler.execute(ws.ctx, {
      query: { search: 'fast-grower' },
    });
    expect(searched.items.map((i) => i.path)).toEqual(['src/ui/fast-grower.ts']);

    const limited = await hotspotsHandler.execute(ws.ctx, {
      query: { filter: 'all', limit: '1' },
    });
    expect(limited.totalCount).toBe(3);
    expect(limited.items).toHaveLength(1);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
  });

  // case: S-475.2
  it('returns `400 KB_RUNTIME_INPUT_INVALID` on invalid `window` and `403 KB_AUTH_FORBIDDEN` without `access`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    await expect(
      hotspotsHandler.execute(ws.ctx, { query: { window: '365d' } }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });

    const noAccess = createTestContext({
      pluginId: '@kb-labs/quality',
      host: 'rest',
      cwd: ws.dir,
      caller: { authenticated: true, principalId: 'no-perm', principalType: 'user', permissions: [] },
    });
    cleanups.push(noAccess.cleanup);

    await expect(hotspotsHandler.execute(noAccess.ctx, { query: {} })).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});

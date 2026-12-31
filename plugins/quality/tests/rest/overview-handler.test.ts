import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  QUALITY_ERROR_CODES,
  QUALITY_HISTORY_COLLECTION,
  type TrackBHistoryEntry,
} from '../../src/contracts/index.js';
import overviewHandler from '../../src/rest/handlers/overview-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.2 — REST `GET /v1/plugins/quality/overview`', () => {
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
  it('returns deterministic window metrics, verdict, and commit-keyed Track B history persistence', async () => {
    const ws = await createTempQualityWorkspace({ role: 'viewer' });
    workspaces.push(ws);

    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400 * 1000).toISOString();
    await ws.writeRawFile('src/engine.ts', makeTsCodeLines(12, 'export const e_'));
    await ws.writeRawFile('src/engine.test.ts', makeTsCodeLines(6, 'export const t_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial commit'], {
      GIT_AUTHOR_DATE: twentyDaysAgo,
      GIT_COMMITTER_DATE: twentyDaysAgo,
    });
    const sha1 = ws.git(['rev-parse', 'HEAD']).trim();

    const ov1 = await overviewHandler.execute(ws.ctx, { query: { window: '30d' } });
    expect(ov1.metrics).toMatchObject({ prodLines: 12, testLines: 6, testToProdRatio: 0.5 });

    await ws.writeRawFile('src/engine.ts', makeTsCodeLines(18, 'export const e_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: expand engine']);
    const sha2 = ws.git(['rev-parse', 'HEAD']).trim();
    await ws.cache.clear();

    const ov30d = await overviewHandler.execute(ws.ctx, { query: { window: '30d' } });
    expect(ov30d.meta).toMatchObject({
      isGitRepo: true,
      headSha: sha2,
      window: '30d',
      availableCommitsInWindow: 2,
    });
    expect(ov30d.verdict).toMatchObject({
      tone: 'healthy',
      standardsBreached: 0,
      standardsUnderCeiling: 0,
    });
    expect(ov30d.metrics).toMatchObject({
      prodLines: 18,
      testLines: 6,
      prodLinesDelta: 18,
      filesOverBudget: 0,
    });
    expect(ov30d.trends).toEqual([
      expect.objectContaining({ commitSha: sha1, prodLines: 12, violationsTotal: 0 }),
      expect.objectContaining({ commitSha: sha2, prodLines: 18, violationsTotal: 0 }),
    ]);

    const ov7d = await overviewHandler.execute(ws.ctx, { query: { window: '7d' } });
    expect(ov7d.meta.availableCommitsInWindow).toBe(1);
    expect(ov7d.metrics.prodLinesDelta).toBe(6);

    const storedHistory = await ws.documentDatabase.find<TrackBHistoryEntry & { id: string; createdAt: number; updatedAt: number }>(
      QUALITY_HISTORY_COLLECTION,
      {},
    );
    expect(storedHistory).toHaveLength(2);
    expect(storedHistory.map((e) => e.commitSha).sort()).toEqual([sha1, sha2].sort());
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
  });

  // case: S-475.2
  it('returns `400 KB_RUNTIME_INPUT_INVALID` on bad `window` and `403 KB_AUTH_FORBIDDEN` without `access`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    await expect(
      overviewHandler.execute(ws.ctx, { query: { window: '2w' } }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });

    const noAccess = createTestContext({
      pluginId: '@kb-labs/quality',
      host: 'rest',
      cwd: ws.dir,
      caller: { authenticated: false, principalId: 'anon', principalType: 'user', permissions: [] },
    });
    cleanups.push(noAccess.cleanup);

    await expect(overviewHandler.execute(noAccess.ctx, { query: {} })).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import type { PluginContextV3 } from '@kb-labs/sdk';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_CONFIG_SECTION,
  QUALITY_ERROR_CODES,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy } from '../../src/core/index.js';
import ratchetsPostHandler from '../../src/rest/handlers/ratchets-post-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 & S-475.7 — REST `POST /v1/plugins/quality/ratchets`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('blocks `viewer` on all actions and `developer` on `freeze` with 0 mutations, and rejects missing payload with `400`', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/big.ts', makeTsCodeLines(50));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized file']);
    const env = await createExecutionEnv(ws.ctx);

    const viewer = ws.withRole('viewer');
    for (const action of ['freeze', 'tighten', 'lock-strict'] as const) {
      await expect(
        ratchetsPostHandler.execute(viewer.ctx, { body: { action, standardId: 'budgets:prod-file-error' } }),
      ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
      expect((await loadQualityPolicy(env)).policy.ratchets).toEqual({});
    }

    const dev = ws.withRole('developer');
    await expect(
      ratchetsPostHandler.execute(dev.ctx, { body: { action: 'freeze', standardId: 'budgets:prod-file-error' } }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });
    expect((await loadQualityPolicy(env)).policy.ratchets).toEqual({});

    const executeRaw = ratchetsPostHandler.execute as (ctx: PluginContextV3, input: unknown) => Promise<unknown>;
    await expect(executeRaw(dev.ctx, {})).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
    expect((await loadQualityPolicy(env)).policy.ratchets).toEqual({});
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });

  // case: S-475.7
  it('allows `project-admin` `freeze` and `developer` `tighten`/`lock-strict` in documentDatabase while publishing Activity History milestones', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/a.ts', makeTsCodeLines(46));
    await ws.writeRawFile('src/b.ts', makeTsCodeLines(44));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed two oversized files']);

    const freezeRes = await ratchetsPostHandler.execute(ws.ctx, {
      body: { action: 'freeze', standardId: 'budgets:prod-file-error', reason: 'Admin baseline freeze' },
    });
    expect(freezeRes).toMatchObject({
      ok: true,
      previousCeiling: null,
      newCeiling: 2,
      configSection: QUALITY_CONFIG_SECTION,
    });

    const dev = ws.withRole('developer');
    await ws.writeRawFile('src/a.ts', makeTsCodeLines(12));
    await ws.cache.clear();

    const tightenRes = await ratchetsPostHandler.execute(dev.ctx, {
      body: { action: 'tighten', standardId: 'budgets:prod-file-error' },
    });
    expect(tightenRes).toMatchObject({ ok: true, previousCeiling: 2, newCeiling: 1 });

    await ws.writeRawFile('src/b.ts', makeTsCodeLines(12));
    await ws.cache.clear();

    const lockRes = await ratchetsPostHandler.execute(dev.ctx, {
      body: { action: 'lock-strict', standardId: 'budgets:prod-file-error' },
    });
    expect(lockRes).toMatchObject({ ok: true, previousCeiling: 1, newCeiling: 0 });

    const finalPolicy = (await loadQualityPolicy(await createExecutionEnv(ws.ctx))).policy;
    expect(finalPolicy.ratchets['budgets:prod-file-error']).toBeUndefined();
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const history = await ws.ctx.platform.activity!.snapshot({ view: 'history' });
    const eventTypes = history.records
      .filter((r) => r.recordType === 'event')
      .map((r) => r.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'quality.ceiling.frozen',
        'quality.ceiling.tightened',
        'quality.ceiling.locked-strict',
      ]),
    );
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import type { PluginContextV3 } from '@kb-labs/sdk';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ACTIVITY_CHOICES,
  QUALITY_ERROR_CODES,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy } from '../../src/core/index.js';
import ratchetRequestsPostHandler from '../../src/rest/handlers/ratchet-requests-post-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.6 — REST `POST /v1/plugins/quality/ratchets/requests`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.6
  it('rejects `viewer` with `403` and rejects missing or clean standards with `400` and 0 Activity records', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/legacy.ts', makeTsCodeLines(48));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed repo']);

    const viewer = ws.withRole('viewer');
    await expect(
      ratchetRequestsPostHandler.execute(viewer.ctx, {
        body: { standardId: 'budgets:prod-file-error', reason: 'Viewer escalation' },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', statusCode: 403 });

    const executeRaw = ratchetRequestsPostHandler.execute as (
      ctx: PluginContextV3,
      input: unknown,
    ) => Promise<unknown>;
    await expect(executeRaw(ws.ctx, {})).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });

    await expect(
      ratchetRequestsPostHandler.execute(ws.ctx, {
        body: { standardId: 'budgets:test-file-error', reason: 'Standard has zero breaches' },
      }),
    ).rejects.toMatchObject({ code: QUALITY_ERROR_CODES.INVALID_INPUT, statusCode: 400 });

    await expect(
      ratchetRequestsPostHandler.execute(ws.ctx, {
        body: { standardId: 'unknown:standard', reason: 'Does not exist' },
      }),
    ).rejects.toMatchObject({ code: QUALITY_ERROR_CODES.INVALID_INPUT, statusCode: 400 });

    expect((await ws.ctx.platform.activity!.snapshot({ view: 'live' })).records).toHaveLength(0);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'inbox' })).records).toHaveLength(0);
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
    expect((await loadQualityPolicy(await createExecutionEnv(ws.ctx))).policy.ratchets).toEqual({});
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });

  // case: S-475.6
  it('allows `developer` to create a pending `operatorOnly` Activity Inbox choice interaction without mutating project debt ceilings', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/legacy.ts', makeTsCodeLines(55));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized legacy module']);

    const created = await ratchetRequestsPostHandler.execute(ws.ctx, {
      body: {
        standardId: 'budgets:prod-file-error',
        reason: 'Legacy module split scheduled for next sprint',
      },
    });

    expect(created).toMatchObject({
      ok: true,
      standardId: 'budgets:prod-file-error',
      standardRefId: 'budgets--prod-file-error',
      proposedCeiling: 1,
      status: 'pending',
    });
    expect((await loadQualityPolicy(await createExecutionEnv(ws.ctx))).policy.ratchets).toEqual({});
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const inbox = await ws.ctx.platform.activity!.snapshot({ view: 'inbox' });
    expect(inbox.records).toEqual([
      expect.objectContaining({
        recordType: 'interaction',
        id: created.interactionId,
        activityId: created.activityId,
        operatorOnly: true,
        choices: [...QUALITY_ACTIVITY_CHOICES],
      }),
    ]);
  });
});

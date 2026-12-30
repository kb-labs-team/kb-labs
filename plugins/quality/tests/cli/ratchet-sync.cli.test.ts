import { afterEach, describe, expect, it } from 'vitest';
import { ActivityService, mockCLIInput, type ActivityContext } from '@kb-labs/sdk/testing';
import ratchetRequestCommand from '../../src/cli/commands/ratchet-request.js';
import ratchetSyncCommand from '../../src/cli/commands/ratchet-sync.js';
import {
  DEFAULT_QUALITY_POLICY,
  type CreateRatchetExceptionResponse,
  type QualityPolicy,
  type SyncRatchetExceptionsResponse,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy } from '../../src/core/index.js';
import { createTempQualityWorkspace, makeTsCodeLines, type TempQualityWorkspace } from '../helpers/real-git-env.js';

const OPERATOR_CTX: ActivityContext = {
  tenantId: 'local',
  projectId: 'proj-quality-test',
  actorId: 'studio-operator',
  actorType: 'human',
  localOperator: true,
  permissions: ['activity.read', 'activity.answer'],
};

describe('S-475.6 — CLI `kb quality ratchet sync`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.6
  it('leaves project ceilings untouched on `reject-decompose` (`cancelled`) and persists scoped ceiling + `quality.ceiling.frozen` on `approve-freeze`', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);
    const activitySvc = new ActivityService(ws.activityDocs);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/legacy-adapter.ts', makeTsCodeLines(50, 'export const ad_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized adapter']);

    const env = await createExecutionEnv(ws.ctx);

    const reqReject = (await ratchetRequestCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:prod-file-error', reason: 'First request to reject', json: true } }),
    )) as CreateRatchetExceptionResponse;

    await activitySvc.execute(OPERATOR_CTX, 'activity.interaction.answer', {
      id: reqReject.interactionId,
      expectedVersion: 1,
      answer: 'reject-decompose',
      requestKey: `op-rej-${reqReject.interactionId}`,
    });

    const syncReject = (await ratchetSyncCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { 'request-id': reqReject.interactionId } }),
    )) as SyncRatchetExceptionsResponse;

    expect(syncReject).toMatchObject({ ok: true, processedCount: 1, approvedCount: 0, rejectedCount: 1 });
    expect(ws.cliCtx.ui.success).toHaveBeenCalledTimes(1);
    expect((await loadQualityPolicy(env)).policy.ratchets).toEqual({});
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const historyAfterReject = await ws.ctx.platform.activity!.snapshot({ view: 'history' });
    expect(historyAfterReject.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ recordType: 'activity', id: reqReject.activityId, status: 'cancelled', outcome: 'rejected' }),
      ]),
    );

    const reqApprove = (await ratchetRequestCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:prod-file-error', reason: 'Approved temporary freeze', json: true } }),
    )) as CreateRatchetExceptionResponse;
    await activitySvc.execute(OPERATOR_CTX, 'activity.interaction.answer', {
      id: reqApprove.interactionId,
      expectedVersion: 1,
      answer: 'approve-freeze',
      requestKey: `op-app-${reqApprove.interactionId}`,
    });

    const syncApprove = (await ratchetSyncCommand.execute(ws.cliCtx, mockCLIInput({ flags: { json: true } }))) as SyncRatchetExceptionsResponse;
    expect(syncApprove).toMatchObject({ ok: true, processedCount: 1, approvedCount: 1, rejectedCount: 0 });

    const savedPolicy = (await loadQualityPolicy(env)).policy;
    expect(savedPolicy.ratchets['budgets:prod-file-error']).toMatchObject({
      ceilingTotal: 1,
      reason: 'Approved temporary freeze',
      entries: { 'src/legacy-adapter.ts': 1 },
    });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const historyAfterApprove = await ws.ctx.platform.activity!.snapshot({ view: 'history' });
    expect(historyAfterApprove.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ recordType: 'activity', id: reqApprove.activityId, status: 'completed', outcome: 'approved' }),
        expect.objectContaining({ recordType: 'event', type: 'quality.ceiling.frozen' }),
      ]),
    );
  });

  // case: S-475.6
  it('reconciles approved freezes cleanly into documentDatabase even when the workspace filesystem is read-only', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(46));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized']);

    const req = (await ratchetRequestCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { standard: 'budgets:prod-file-error', reason: 'Readonly sync test', json: true } }),
    )) as CreateRatchetExceptionResponse;
    await new ActivityService(ws.activityDocs).execute(OPERATOR_CTX, 'activity.interaction.answer', {
      id: req.interactionId,
      expectedVersion: 1,
      answer: 'approve-freeze',
      requestKey: `op-ro-${req.interactionId}`,
    });

    const roDev = ws.withRole('developer', { readOnlyWrites: true });
    const roSync = (await ratchetSyncCommand.execute(
      roDev.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as SyncRatchetExceptionsResponse;

    expect(roSync).toMatchObject({ ok: true, approvedCount: 1, pendingCount: 0 });
    expect((await loadQualityPolicy(await createExecutionEnv(ws.ctx))).policy.ratchets['budgets:prod-file-error']).toMatchObject({
      ceilingTotal: 1,
      entries: { 'src/oversized.ts': 1 },
    });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });
});

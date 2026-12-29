import { afterEach, describe, expect, it } from 'vitest';
import { ActivityService, type ActivityContext } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy } from '../../src/core/index.js';
import ratchetRequestsPostHandler from '../../src/rest/handlers/ratchet-requests-post-handler.js';
import ratchetRequestsSyncHandler from '../../src/rest/handlers/ratchet-requests-sync-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

const OPERATOR_CTX: ActivityContext = {
  tenantId: 'local',
  projectId: 'proj-quality-test',
  actorId: 'studio-operator',
  actorType: 'human',
  localOperator: true,
  permissions: ['activity.read', 'activity.answer'],
};

describe('S-475.6 — REST `POST /v1/plugins/quality/ratchets/requests/sync`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.6
  it('blocks `viewer` with `403` and lets `developer` reconcile both `reject-decompose` and `approve-freeze` decisions into documentDatabase', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);
    const activitySvc = new ActivityService(ws.activityDocs);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/legacy.ts', makeTsCodeLines(52));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized legacy']);
    const env = await createExecutionEnv(ws.ctx);

    const viewer = ws.withRole('viewer');
    await expect(ratchetRequestsSyncHandler.execute(viewer.ctx, {})).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });

    const req1 = await ratchetRequestsPostHandler.execute(ws.ctx, {
      body: { standardId: 'budgets:prod-file-error', reason: 'Attempt 1 rejected by lead' },
    });
    await activitySvc.execute(OPERATOR_CTX, 'activity.interaction.answer', {
      id: req1.interactionId,
      expectedVersion: 1,
      answer: 'reject-decompose',
      requestKey: `op-rej-${req1.interactionId}`,
    });

    const syncRejected = await ratchetRequestsSyncHandler.execute(ws.ctx, {
      body: { interactionId: req1.interactionId },
    });
    expect(syncRejected).toMatchObject({
      ok: true,
      processedCount: 1,
      approvedCount: 0,
      rejectedCount: 1,
      outcomes: [expect.objectContaining({ interactionId: req1.interactionId, decision: 'reject-decompose', appliedCeiling: null })],
    });
    expect((await loadQualityPolicy(env)).policy.ratchets).toEqual({});

    const req2 = await ratchetRequestsPostHandler.execute(ws.ctx, {
      body: { standardId: 'budgets:prod-file-error', reason: 'Approved Q1 debt ceiling' },
    });
    await activitySvc.execute(OPERATOR_CTX, 'activity.interaction.answer', {
      id: req2.interactionId,
      expectedVersion: 1,
      answer: 'approve-freeze',
      requestKey: `op-app-${req2.interactionId}`,
    });

    const syncApproved = await ratchetRequestsSyncHandler.execute(ws.ctx, {});
    expect(syncApproved).toMatchObject({
      ok: true,
      processedCount: 1,
      approvedCount: 1,
      rejectedCount: 0,
      outcomes: [expect.objectContaining({ interactionId: req2.interactionId, decision: 'approve-freeze', appliedCeiling: 1 })],
    });

    const savedPolicy = (await loadQualityPolicy(env)).policy;
    expect(savedPolicy.ratchets['budgets:prod-file-error']?.entries).toEqual({ 'src/legacy.ts': 1 });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });

  // case: S-475.6
  it('persists approved ceilings into documentDatabase without touching disk even on read-only workspace filesystems', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/readonly-legacy.ts', makeTsCodeLines(48));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed readonly test']);

    const req = await ratchetRequestsPostHandler.execute(ws.ctx, {
      body: { standardId: 'budgets:prod-file-error', reason: 'Read-only container freeze' },
    });
    await new ActivityService(ws.activityDocs).execute(OPERATOR_CTX, 'activity.interaction.answer', {
      id: req.interactionId,
      expectedVersion: 1,
      answer: 'approve-freeze',
      requestKey: `op-ro-${req.interactionId}`,
    });

    const roDev = ws.withRole('developer', { readOnlyWrites: true });
    const roSync = await ratchetRequestsSyncHandler.execute(roDev.ctx, {});

    expect(roSync.ok).toBe(true);
    expect(roSync.approvedCount).toBe(1);
    const outcome = roSync.outcomes[0]!;
    expect(outcome.appliedCeiling).toBe(1);
    const persisted = (await loadQualityPolicy(await createExecutionEnv(ws.ctx))).policy;
    expect(persisted.ratchets['budgets:prod-file-error']?.entries).toEqual({ 'src/readonly-legacy.ts': 1 });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });
});

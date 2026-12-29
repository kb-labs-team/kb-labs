import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_ERROR_CODES,
  QUALITY_EXCEPTION_REQUESTS_COLLECTION,
  QUALITY_POLICY_PATH,
} from '../../src/contracts/index.js';
import {
  buildStandardActivityReference,
  publishGovernanceMilestone,
  requestRatchetException,
  resolveQualityStandardReference,
  syncRatchetExceptionDecisions,
} from '../../src/core/activity-governance.js';
import { evaluateQualityDiff } from '../../src/core/diff-evaluator.js';
import { loadQualityPolicy, serializeQualityPolicy } from '../../src/core/policy-store.js';
import { getQualityBrief, listQualityDebt } from '../../src/core/quality-governance.js';
import { getQualityOverview, getQualityStandards } from '../../src/core/quality-service.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import { createTempQualityWorkspace, makeTsCodeLines, type TempQualityWorkspace } from '../helpers/real-git-env.js';

function enforceStrictSqliteDdlBeforeQuery(ws: TempQualityWorkspace): void {
  const ensured = new Set<string>();
  const rawEnsure = ws.documentDatabase.ensureCollection.bind(ws.documentDatabase);
  const rawFind = ws.documentDatabase.find.bind(ws.documentDatabase);
  const rawUpdateOne = ws.documentDatabase.updateOne.bind(ws.documentDatabase);
  ws.documentDatabase.ensureCollection = async (collection, spec) => {
    ensured.add(collection);
    return rawEnsure(collection, spec);
  };
  ws.documentDatabase.find = (async (collection, filter, options) => {
    if (collection === QUALITY_EXCEPTION_REQUESTS_COLLECTION && !ensured.has(collection)) {
      throw new Error(`SQLITE_ERROR: no such table: ${collection}`);
    }
    return rawFind(collection, filter, options);
  }) as typeof ws.documentDatabase.find;
  ws.documentDatabase.updateOne = (async (collection, filter, update, options) => {
    if (collection === QUALITY_EXCEPTION_REQUESTS_COLLECTION && !ensured.has(collection)) {
      throw new Error(`SQLITE_ERROR: no such table: ${collection}`);
    }
    return rawUpdateOne(collection, filter, update, options);
  }) as typeof ws.documentDatabase.updateOne;
}

describe('core/activity-governance — Inbox exception workflow, reference resolution, and zero-noise reads', () => {
  const workspaces: TempQualityWorkspace[] = [];
  afterEach(async () => {
    while (workspaces.length > 0) await workspaces.pop()!.cleanup();
  });

  // case: S-475.6
  it('enforces SQLite DDL, validates requests, blocks machine self-approval, freezes on approve-freeze, and cancels on reject-decompose', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    enforceStrictSqliteDdlBeforeQuery(ws);
    workspaces.push(ws);

    const basePolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 30 }, testFileLines: { warn: 20, error: 30 }, maxNestingWarn: 6 },
    };
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(basePolicy));
    await ws.writeRawFile('src/giant.ts', makeTsCodeLines(40));
    await ws.writeRawFile('src/clean.test.ts', makeTsCodeLines(10));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized prod file and clean test']);

    const env = await createExecutionEnv(ws.ctx);
    const policyBefore = await ws.readRawFile(QUALITY_POLICY_PATH);

    await expect(requestRatchetException(env, { standardId: 'budgets:prod-file-error', reason: '  ' })).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
    });
    await expect(requestRatchetException(env, { standardId: 'budgets:test-file-error', reason: 'Clean standard check' })).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
    });
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBefore);

    const created = await requestRatchetException(env, {
      standardId: 'budgets:prod-file-error',
      reason: 'Legacy parser awaiting split in next sprint',
    });
    expect(created).toMatchObject({
      ok: true,
      standardId: 'budgets:prod-file-error',
      standardRefId: 'budgets--prod-file-error',
      proposedCeiling: 1,
      status: 'pending',
    });
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBefore);

    const live = await ws.getActivitySnapshot('live');
    expect(live.records).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.activityId, status: 'waiting' })]),
    );
    const inbox = await ws.getActivitySnapshot('inbox');
    expect(inbox.records).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.interactionId, kind: 'choice', operatorOnly: true })]),
    );

    await expect(ws.answerActivityAsMachine(created.interactionId, 'approve-freeze')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBefore);

    await ws.answerActivityAsOperator(created.interactionId, 'approve-freeze');
    const syncedApprove = await syncRatchetExceptionDecisions(env);
    expect(syncedApprove).toMatchObject({ approvedCount: 1, rejectedCount: 0, pendingCount: 0 });
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']).toMatchObject({
      ceilingTotal: 1,
      entries: { 'src/giant.ts': 1 },
      thresholdSnapshot: 30,
    });
    expect((await ws.getActivitySnapshot('history')).records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'quality.ceiling.frozen',
          references: [buildStandardActivityReference('budgets:prod-file-error', 'Inspect Production files under 30 code lines')],
        }),
      ]),
    );

    await ws.writeRawFile('src/big.test.ts', makeTsCodeLines(35));
    const policyBeforeReject = await ws.readRawFile(QUALITY_POLICY_PATH);
    const secondReq = await requestRatchetException(env, {
      standardId: 'budgets:test-file-error',
      reason: 'Requesting temporary test budget freeze',
    });
    await ws.answerActivityAsOperator(secondReq.interactionId, 'reject-decompose');
    expect(await syncRatchetExceptionDecisions(env)).toMatchObject({ approvedCount: 0, rejectedCount: 1, pendingCount: 0 });
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(policyBeforeReject);
    expect((await ws.getActivitySnapshot('history')).records).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: secondReq.activityId, status: 'cancelled' })]),
    );
  });

  // case: S-475.7
  it('fails open without Activity, resolves standard references (200 vs 404), and emits zero Activity records on reads', async () => {
    const offlineWs = await createTempQualityWorkspace({ enableActivity: false });
    workspaces.push(offlineWs);
    const offlineEnv = await createExecutionEnv(offlineWs.ctx);
    await expect(
      publishGovernanceMilestone(offlineEnv, { type: 'quality.policy.updated', summary: 'Offline update' }),
    ).resolves.toBeUndefined();

    const ws = await createTempQualityWorkspace();
    enforceStrictSqliteDdlBeforeQuery(ws);
    workspaces.push(ws);
    await ws.writeRawFile('src/app.ts', makeTsCodeLines(12));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial clean app']);
    const env = await createExecutionEnv(ws.ctx);

    expect(buildStandardActivityReference('budgets:prod-file-error').entityRef.kind).toBe(QUALITY_ACTIVITY_REF_KIND);
    expect(await resolveQualityStandardReference(env, 'budgets--prod-file-error')).toMatchObject({
      id: 'budgets--prod-file-error',
      standardId: 'budgets:prod-file-error',
      status: 'met',
    });
    await expect(resolveQualityStandardReference(env, 'unknown--nonexistent')).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.NOT_FOUND,
      statusCode: 404,
    });

    await getQualityOverview(env, '30d');
    await getQualityStandards(env);
    await getQualityBrief(env, { paths: ['src/app.ts'] });
    await evaluateQualityDiff(env);
    await listQualityDebt(env, { kind: 'all' });

    expect((await ws.getActivitySnapshot('live')).records).toHaveLength(0);
    expect((await ws.getActivitySnapshot('inbox')).records).toHaveLength(0);
    expect((await ws.getActivitySnapshot('history')).records).toHaveLength(0);
  });

  // case: S-475.6
  it('clamps stale approvals against moved scopes, added unapproved files, threshold drift, and read-only recovery', async () => {
    const ws = await createTempQualityWorkspace({ role: 'developer' });
    enforceStrictSqliteDdlBeforeQuery(ws);
    workspaces.push(ws);

    const basePolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 30 }, testFileLines: { warn: 20, error: 30 }, maxNestingWarn: 6 },
    };
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(basePolicy));
    await ws.writeRawFile('src/original.ts', makeTsCodeLines(40));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed original oversized file']);

    const env = await createExecutionEnv(ws.ctx);

    // 1. Scope moved (original fixed, unapproved file added): stale approval must NOT ratchet unapproved file!
    const movedReq = await requestRatchetException(env, {
      standardId: 'budgets:prod-file-error',
      reason: 'Request for original.ts only',
    });
    await ws.writeRawFile('src/original.ts', makeTsCodeLines(10));
    await ws.writeRawFile('src/unapproved.ts', makeTsCodeLines(42));
    await ws.answerActivityAsOperator(movedReq.interactionId, 'approve-freeze');
    const movedSync = await syncRatchetExceptionDecisions(env);
    expect(movedSync.outcomes[0]).toMatchObject({ appliedCeiling: 0, isWorkspaceWritable: true });
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']).toBeUndefined();

    // 2. Threshold drift after request: stale approval must NOT overwrite policy under new budget!
    const driftReq = await requestRatchetException(env, {
      standardId: 'budgets:prod-file-error',
      reason: 'Request under error=30 threshold',
    });
    await ws.writeRawFile(
      QUALITY_POLICY_PATH,
      serializeQualityPolicy({
        ...basePolicy,
        budgets: { ...basePolicy.budgets, prodFileLines: { warn: 15, error: 25 } },
      }),
    );
    await ws.answerActivityAsOperator(driftReq.interactionId, 'approve-freeze');
    const driftSync = await syncRatchetExceptionDecisions(env);
    expect(driftSync.outcomes[0]).toMatchObject({ appliedCeiling: 0 });
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']).toBeUndefined();

    // 3. Read-only workspace sync emits patchJson, zero misleading frozen History events, and recovers once writable!
    const roReq = await requestRatchetException(env, {
      standardId: 'budgets:prod-file-error',
      reason: 'Read-only recovery check',
    });
    await ws.answerActivityAsOperator(roReq.interactionId, 'approve-freeze');
    const roEnv = await createExecutionEnv(ws.withRole('developer', { readOnlyWrites: true }).ctx);
    const roSync = await syncRatchetExceptionDecisions(roEnv);
    expect(roSync.outcomes[0]).toMatchObject({ isWorkspaceWritable: false, appliedCeiling: 1 });
    expect(roSync.outcomes[0]?.patchJson).toContain('src/unapproved.ts');
    const historyDuringRo = await ws.getActivitySnapshot('history');
    expect(historyDuringRo.records.filter((r) => r.recordType === 'event' && r.type === 'quality.ceiling.frozen')).toHaveLength(0);

    // Subsequent writable sync recovers and persists the approved scoped ceiling!
    const recoveredSync = await syncRatchetExceptionDecisions(env);
    expect(recoveredSync.outcomes[0]).toMatchObject({ isWorkspaceWritable: true, appliedCeiling: 1 });
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']).toMatchObject({
      ceilingTotal: 1,
      entries: { 'src/unapproved.ts': 1 },
    });
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BaseDocument, PluginContextV3 } from '@kb-labs/sdk';
import {
  ActivityHost,
  ActivityService,
  InMemoryDocumentDatabase,
  bindPluginActivity,
  createMockTrace,
  issueActivityScope,
  mockCache,
  mockLogger,
  type ActivityContext,
  type MockCacheInstance,
} from '@kb-labs/sdk/testing';

type PluginCallerContext = PluginContextV3['caller'];
import { afterEach, describe, expect, it } from 'vitest';
import {
  QA_COLLECTIONS,
  QA_ERROR_CODES,
  QA_USER_OVERRIDABLE_SETTINGS,
  qaSettingsSchema,
} from '../../src/contracts/index.js';
import { listAcceptedApprovalReceipts } from '../../src/core/index.js';
import overviewHandler from '../../src/rest/handlers/overview-handler.js';
import casesHandler from '../../src/rest/handlers/cases-handler.js';
import caseDetailHandler from '../../src/rest/handlers/case-detail-handler.js';
import runsHandler from '../../src/rest/handlers/runs-handler.js';
import proposalsHandler from '../../src/rest/handlers/proposals-handler.js';
import proposalDetailHandler from '../../src/rest/handlers/proposal-detail-handler.js';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import proposalDecideHandler from '../../src/rest/handlers/proposal-decide-handler.js';
import attentionHandler from '../../src/rest/handlers/attention-handler.js';

const tempDirs: string[] = [];

function createFixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'qa-s477-rest-'));
  tempDirs.push(repo);
  mkdirSync(join(repo, 'docs', 'qa', 'scenarios'), { recursive: true });
  writeFileSync(
    join(repo, 'docs', 'qa', 'scenarios', 'S-187.md'),
    [
      '---',
      'id: S-187',
      'title: Register repository without polluting .kb files',
      'persona: solo-developer',
      'area: installer',
      'priority: P0',
      'status: active',
      'release: true',
      'modes: [local, secured]',
      'surfaces: [cli, studio]',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-187.1 | Register repository | Zero .kb files are created on disk |',
    ].join('\n'),
  );
  return repo;
}

function makeCaller(options: {
  principalId: string;
  principalType: PluginCallerContext['principalType'];
  source?: string;
  userId?: string;
  permissions: string[];
}): PluginCallerContext {
  const permSet = new Set(options.permissions);
  const hasPermission = (slug: string) =>
    permSet.has('*') || permSet.has(slug) || permSet.has(`plugin:@kb-labs/qa:${slug}`);

  return {
    authenticated: true,
    principalId: options.principalId,
    principalType: options.principalType,
    source: options.source,
    tenantId: 'acme',
    projectId: 'prj_acme_1',
    userId: options.userId,
    permissions: permSet,
    hasPermission,
    requirePermission(slug: string) {
      if (!hasPermission(slug)) {
        throw Object.assign(new Error(`Missing permission plugin:@kb-labs/qa:${slug}`), {
          statusCode: 403,
          code: 'KB_AUTH_FORBIDDEN',
        });
      }
    },
  };
}

function makeRestContext(options: {
  cwd: string;
  db: InMemoryDocumentDatabase;
  cache: MockCacheInstance;
  caller: PluginCallerContext;
  runtimeMode?: 'local' | 'secured';
  headers?: Record<string, string>;
  activity?: PluginContextV3['platform']['activity'];
}): PluginContextV3 {
  return {
    host: 'rest',
    requestId: 'req-1',
    pluginId: '@kb-labs/qa',
    pluginVersion: '2.0.0',
    projectId: 'prj_acme_1',
    tenantId: 'acme',
    runtimeMode: options.runtimeMode ?? 'secured',
    cwd: options.cwd,
    caller: options.caller,
    trace: createMockTrace(),
    hostContext: {
      host: 'rest',
      method: 'POST',
      path: '/v1/plugins/qa/proposals',
      requestId: 'req-1',
      traceId: 'tr-1',
      securedMode: (options.runtimeMode ?? 'secured') === 'secured',
      headers: options.headers ?? { origin: 'http://127.0.0.1:4000' },
    },
    ui: {} as PluginContextV3['ui'],
    platform: {
      logger: mockLogger(),
      cache: options.cache,
      documentDatabase: options.db,
      ...(options.activity ? { activity: options.activity } : {}),
    } as unknown as PluginContextV3['platform'],
    runtime: {} as PluginContextV3['runtime'],
    api: {} as PluginContextV3['api'],
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('S-477.3 & S-477.4 — QA REST handlers, Tier-2 RBAC, browser-only approval guard, and kb.config.jsonc schema', () => {
  // case: S-477.3
  it('supports idempotent proposal creation, updates attention count, blocks viewer/developer/PAT/self-approval, and issues kb.qa-approval/v1 for browser-session admin', async () => {
    const cwd = createFixtureRepo();
    const db = new InMemoryDocumentDatabase();
    const cache = mockCache();

    const viewerCaller = makeCaller({
      principalId: 'user:viewer-1',
      principalType: 'user',
      source: 'browser-session',
      userId: 'viewer-1',
      permissions: ['plugin:@kb-labs/qa:access'],
    });
    const agentTokenCaller = makeCaller({
      principalId: 'token:agent-dev',
      principalType: 'pat',
      source: 'api-token',
      userId: 'owner-1',
      permissions: ['plugin:@kb-labs/qa:access', 'plugin:@kb-labs/qa:propose', 'plugin:@kb-labs/qa:verify'],
    });
    const developerBrowserCaller = makeCaller({
      principalId: 'user:dev-1',
      principalType: 'user',
      source: 'browser-session',
      userId: 'dev-1',
      permissions: ['plugin:@kb-labs/qa:access', 'plugin:@kb-labs/qa:propose', 'plugin:@kb-labs/qa:verify'],
    });
    const wildcardAdminPatCaller = makeCaller({
      principalId: 'token:admin-pat',
      principalType: 'user',
      source: 'api-token',
      userId: 'owner-1',
      permissions: ['*'],
    });
    const ownerBrowserAdminCaller = makeCaller({
      principalId: 'user:owner-1',
      principalType: 'user',
      source: 'browser-session',
      userId: 'owner-1',
      permissions: ['*'],
    });

    // Viewer cannot create proposals
    await expect(
      proposalCreateHandler.execute(
        makeRestContext({ cwd, db, cache, caller: viewerCaller }),
        { body: { caseId: 'S-187', reason: 'Try from viewer' } },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'KB_AUTH_FORBIDDEN' });

    // Agent API token with `propose` creates proposal idempotently
    const created1 = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller }),
      { body: { caseId: 'S-187', reason: 'Split repeat install over existing version' } },
    );
    const created2 = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller }),
      { body: { caseId: 'S-187', reason: 'Split repeat install over existing version' } },
    );
    expect(created2.id).toBe(created1.id);
    expect(created1.status).toBe('pending');

    // Attention reflects 1 pending proposal
    const attentionBefore = await attentionHandler.execute(
      makeRestContext({ cwd, db, cache, caller: viewerCaller }),
      {},
    );
    expect(attentionBefore.count).toBe(1);
    expect(attentionBefore.pendingProposals).toBe(1);

    // Overview, Cases, Case Detail, Runs, Proposals read routes succeed
    const overview = await overviewHandler.execute(
      makeRestContext({ cwd, db, cache, caller: viewerCaller }),
      {},
    );
    expect(overview.counts.pendingProposals).toBe(1);
    expect(overview.pendingReviews).toHaveLength(1);

    const casesList = await casesHandler.execute(
      makeRestContext({ cwd, db, cache, caller: viewerCaller }),
      { query: { scope: 'release' } },
    );
    expect('items' in casesList && casesList.items[0]?.id).toBe('S-187');

    const detail = await caseDetailHandler.execute(
      makeRestContext({ cwd, db, cache, caller: viewerCaller }),
      { params: { caseId: 'S-187' } },
    );
    expect(detail.case.id).toBe('S-187');
    expect(detail.case.agentBrief).toContain('S-187.1');

    const runs = await runsHandler.execute(
      makeRestContext({ cwd, db, cache, caller: viewerCaller }),
      {},
    );
    expect(runs.comparisonState).toBe('empty');

    // Developer in browser is rejected on decide (403)
    await expect(
      proposalDecideHandler.execute(
        makeRestContext({ cwd, db, cache, caller: developerBrowserCaller }),
        { params: { proposalId: created1.id }, body: { action: 'accept' } },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'KB_AUTH_FORBIDDEN' });

    // Admin PAT with wildcard `*` is REJECTED on decide (403 — prevents agent self-approval!)
    await expect(
      proposalDecideHandler.execute(
        makeRestContext({
          cwd,
          db,
          cache,
          caller: wildcardAdminPatCaller,
          headers: { authorization: 'Bearer kbl_pat_secret123' },
        }),
        { params: { proposalId: created1.id }, body: { action: 'accept' } },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'KB_AUTH_FORBIDDEN' });

    // Unknown proposal ID returns 404 QA_PROPOSAL_NOT_FOUND
    await expect(
      proposalDecideHandler.execute(
        makeRestContext({ cwd, db, cache, caller: ownerBrowserAdminCaller }),
        { params: { proposalId: 'prop_nonexistent' }, body: { action: 'accept' } },
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: QA_ERROR_CODES.PROPOSAL_NOT_FOUND });

    // Stale expectedRevision returns 409 QA_PROPOSAL_CONFLICT
    await expect(
      proposalDecideHandler.execute(
        makeRestContext({ cwd, db, cache, caller: ownerBrowserAdminCaller }),
        { params: { proposalId: created1.id }, body: { action: 'accept', expectedRevision: 99 } },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: QA_ERROR_CODES.PROPOSAL_CONFLICT });

    // Authenticated human browser-session admin accepts the agent's proposal and receives kb.qa-approval/v1
    const decided = await proposalDecideHandler.execute(
      makeRestContext({ cwd, db, cache, caller: ownerBrowserAdminCaller }),
      {
        params: { proposalId: created1.id },
        body: { action: 'accept', expectedRevision: 1, note: 'Approved repeat-install split' },
      },
    );
    expect(decided.proposal.status).toBe('accepted');
    expect(decided.approvalReceipt?.schema).toBe('kb.qa-approval/v1');
    expect(decided.pendingCount).toBe(0);

    // Conflicting follow-up decision (`defer` on already `accepted`) returns 409 QA_PROPOSAL_CONFLICT
    await expect(
      proposalDecideHandler.execute(
        makeRestContext({ cwd, db, cache, caller: ownerBrowserAdminCaller }),
        { params: { proposalId: created1.id }, body: { action: 'defer' } },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: QA_ERROR_CODES.PROPOSAL_CONFLICT });

    // Human-authored proposal in secured mode cannot be self-approved by the same human userId
    const humanCreated = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: ownerBrowserAdminCaller }),
      { body: { surfaceId: 'cli:kb new-cmd list', reason: 'Human proposed new case' } },
    );
    await expect(
      proposalDecideHandler.execute(
        makeRestContext({ cwd, db, cache, caller: ownerBrowserAdminCaller }),
        { params: { proposalId: humanCreated.id }, body: { action: 'accept' } },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'KB_AUTH_FORBIDDEN' });

    const listed = await proposalsHandler.execute(
      makeRestContext({ cwd, db, cache, caller: viewerCaller }),
      {},
    );
    expect(listed.decidedCount).toBe(1);
    expect(listed.pendingCount).toBe(1);
  });

  // case: S-477.4
  it('enforces strict additionalProperties: false on manifest.settings schema (rejecting credential keys) and allowlists only userOverridable display preferences', () => {
    expect(qaSettingsSchema.additionalProperties).toBe(false);
    expect(qaSettingsSchema.properties).not.toHaveProperty('githubToken');
    expect(qaSettingsSchema.properties).not.toHaveProperty('apiKey');
    expect(qaSettingsSchema.properties.gates.additionalProperties).toBe(false);
    expect(qaSettingsSchema.properties.ci.additionalProperties).toBe(false);
    expect(QA_USER_OVERRIDABLE_SETTINGS).toEqual(['defaultScope', 'attentionMode']);
  });

  // case: S-477.6
  it('synchronizes QA proposals bidirectionally with real ActivityService (For you operatorOnly inbox <-> QA Review), blocking machine/PAT and secured self-approval', async () => {
    const cwd = createFixtureRepo();
    const db = new InMemoryDocumentDatabase();
    const cache = mockCache();

    // Real transactional ActivityService + ActivityHost (zero mocks!)
    const activityService = new ActivityService(db);
    const activityHost = new ActivityHost(db);
    const pluginScope = issueActivityScope({
      tenantId: 'acme',
      projectId: 'prj_acme_1',
      pluginId: '@kb-labs/qa',
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    });
    const pluginActivity = bindPluginActivity(activityHost, pluginScope);

    const agentTokenCaller = makeCaller({
      principalId: 'token:agent-dev',
      principalType: 'pat',
      source: 'api-token',
      userId: 'owner-1',
      permissions: ['plugin:@kb-labs/qa:access', 'plugin:@kb-labs/qa:propose'],
    });
    const humanAuthorCaller = makeCaller({
      principalId: 'user:author-1',
      principalType: 'user',
      source: 'browser-session',
      userId: 'author-1',
      permissions: ['plugin:@kb-labs/qa:access', 'plugin:@kb-labs/qa:propose', 'plugin:@kb-labs/qa:decide'],
    });
    const secondAdminCaller = makeCaller({
      principalId: 'user:admin-2',
      principalType: 'user',
      source: 'browser-session',
      userId: 'admin-2',
      permissions: ['*'],
    });

    const machineActivityCtx: ActivityContext = {
      tenantId: 'acme',
      projectId: 'prj_acme_1',
      actorId: 'token:agent-dev',
      actorType: 'machine',
      permissions: ['*'],
    };
    const authorHumanActivityCtx: ActivityContext = {
      tenantId: 'acme',
      projectId: 'prj_acme_1',
      actorId: 'user:author-1',
      actorType: 'human',
      permissions: ['*'],
    };
    const admin2HumanActivityCtx: ActivityContext = {
      tenantId: 'acme',
      projectId: 'prj_acme_1',
      actorId: 'user:admin-2',
      actorType: 'human',
      permissions: ['*'],
    };

    // 1. Agent opens a proposal -> creates waiting Activity + operatorOnly choice interaction ('Accept' / 'Defer')
    const created = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
      {
        body: {
          caseId: 'S-187',
          reason: 'Split clean registration into local and secured verification steps',
          proposedDiff: '-| S-187.1 | old |\n+| S-187.1 | new |',
        },
      },
    );
    expect(created.activityId).toBeTruthy();
    expect(created.interactionId).toBeTruthy();

    const detail = await proposalDetailHandler.execute(
      makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
      { params: { proposalId: created.id } },
    );
    expect(detail.proposal.id).toBe(created.id);
    await expect(
      proposalDetailHandler.execute(
        makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
        { params: { proposalId: 'prop_missing' } },
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: QA_ERROR_CODES.PROPOSAL_NOT_FOUND });

    // Inbox snapshot shows 1 open operatorOnly interaction
    const inbox1 = await activityService.execute(admin2HumanActivityCtx, 'activity.snapshot', {
      view: 'inbox',
    });
    expect(inbox1.records).toHaveLength(1);
    const openReq = inbox1.records[0]!;
    expect(openReq.recordType).toBe('interaction');
    if (openReq.recordType === 'interaction') {
      expect(openReq.operatorOnly).toBe(true);
      expect(openReq.choices).toEqual(['Accept', 'Defer']);
      expect(openReq.prompt).toContain('S-187');
    }

    // Machine/PAT caller attempting to answer operatorOnly interaction in Activity fails closed with FORBIDDEN
    await expect(
      activityService.execute(machineActivityCtx, 'activity.interaction.answer', {
        id: created.interactionId!,
        expectedVersion: 1,
        answer: 'Accept',
        requestKey: 'machine-bypass-attempt',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Human admin answers 'Accept' in Activity Center -> QA reconciles to accepted + issues kb.qa-approval/v1 + marks Activity completed
    await activityService.execute(admin2HumanActivityCtx, 'activity.interaction.answer', {
      id: created.interactionId!,
      expectedVersion: 1,
      answer: 'Accept',
      requestKey: 'admin-2-accept-1',
    });

    const reconciledList = await proposalsHandler.execute(
      makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
      {},
    );
    expect(reconciledList.pendingCount).toBe(0);
    expect(reconciledList.decidedCount).toBe(1);
    const acceptedItem = reconciledList.items.find((p) => p.id === created.id);
    expect(acceptedItem?.status).toBe('accepted');
    expect(acceptedItem?.approvalReceipt?.schema).toBe('kb.qa-approval/v1');
    expect(acceptedItem?.decidedByPrincipalId).toBe('user:admin-2');

    const parentRead = await activityService.execute(admin2HumanActivityCtx, 'activity.read', {
      id: created.activityId!,
    });
    expect(parentRead.record.recordType === 'activity' && parentRead.record.status).toBe('completed');

    // 2. Secured anti-self-approval: human author opens a proposal and tries to answer their own interaction in Activity Center
    const selfProp = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: humanAuthorCaller, activity: pluginActivity }),
      { body: { surfaceId: 'cli:kb auth rotate', reason: 'Human author proposal' } },
    );
    await activityService.execute(authorHumanActivityCtx, 'activity.interaction.answer', {
      id: selfProp.interactionId!,
      expectedVersion: 1,
      answer: 'Accept',
      requestKey: 'self-approve-attempt',
    });

    const afterSelfAttempt = await proposalsHandler.execute(
      makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
      {},
    );
    const selfItem = afterSelfAttempt.items.find((p) => p.id === selfProp.id);
    expect(selfItem?.status).toBe('pending');
    expect(selfItem?.approvalReceipt).toBeUndefined();

    // 3. Reverse sync: second admin decides 'defer' in QA Review -> linked Activity transitions to 'cancelled' and leaves inbox
    await proposalDecideHandler.execute(
      makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
      { params: { proposalId: selfProp.id }, body: { action: 'defer', note: 'Defer to post-R1' } },
    );

    const deferredActivity = await activityService.execute(admin2HumanActivityCtx, 'activity.read', {
      id: selfProp.activityId!,
    });
    expect(deferredActivity.record.recordType === 'activity' && deferredActivity.record.status).toBe('cancelled');

    const inboxAfterDefer = await activityService.execute(admin2HumanActivityCtx, 'activity.snapshot', {
      view: 'inbox',
    });
    expect(inboxAfterDefer.records).toHaveLength(0);

    // 4. Superseding an older pending proposal when the case file changes cancels its previous Activity
    const propV1 = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
      { body: { caseId: 'S-187', reason: 'First draft rationale v1' } },
    );
    writeFileSync(
      join(cwd, 'docs', 'qa', 'scenarios', 'S-187.md'),
      [
        '---',
        'id: S-187',
        'title: Register repository without polluting .kb files',
        'persona: solo-developer',
        'area: installer',
        'priority: P0',
        'status: active',
        'release: true',
        'modes: [local, secured]',
        'surfaces: [cli, studio]',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-187.1 | Register repository in local or secured mode | Zero .kb files are created on disk |',
      ].join('\n'),
    );
    await cache.clear();

    const propV2 = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
      { body: { caseId: 'S-187', reason: 'Updated rationale v2 superseding v1' } },
    );
    expect(propV2.id).not.toBe(propV1.id);

    const v1Activity = await activityService.execute(admin2HumanActivityCtx, 'activity.read', {
      id: propV1.activityId!,
    });
    expect(v1Activity.record.recordType === 'activity' && v1Activity.record.status).toBe('cancelled');

    const inboxFinal = await activityService.execute(admin2HumanActivityCtx, 'activity.snapshot', {
      view: 'inbox',
    });
    expect(inboxFinal.records).toHaveLength(1);
    expect(inboxFinal.records[0]?.id).toBe(propV2.interactionId);

    // 5. Concurrent identical proposal submissions return a single pending proposal ID (atomic per-target lock)
    const [concA, concB, concC] = await Promise.all([
      proposalCreateHandler.execute(
        makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
        { body: { surfaceId: 'cli:kb concurrent-check list', reason: 'Concurrent submission safety' } },
      ),
      proposalCreateHandler.execute(
        makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
        { body: { surfaceId: 'cli:kb concurrent-check list', reason: 'Concurrent submission safety' } },
      ),
      proposalCreateHandler.execute(
        makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
        { body: { surfaceId: 'cli:kb concurrent-check list', reason: 'Concurrent submission safety' } },
      ),
    ]);
    expect(concA.id).toBe(concB.id);
    expect(concB.id).toBe(concC.id);

    // 6. Lazy Activity recovery: proposal created while Activity is unavailable links Activity on idempotent retry
    const offlineCreated = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller }),
      { body: { surfaceId: 'cli:kb offline-recover show', reason: 'Created before Activity boot' } },
    );
    expect(offlineCreated.activityId).toBeUndefined();

    const recoveredCreated = await proposalCreateHandler.execute(
      makeRestContext({ cwd, db, cache, caller: agentTokenCaller, activity: pluginActivity }),
      { body: { surfaceId: 'cli:kb offline-recover show', reason: 'Created before Activity boot' } },
    );
    expect(recoveredCreated.id).toBe(offlineCreated.id);
    expect(recoveredCreated.activityId).toBeTruthy();
    expect(recoveredCreated.interactionId).toBeTruthy();

    // 7. Cross-actor & RBAC safety: Non-admin developer (lacking `decide`) answers in Activity Center.
    // Even if an admin (`secondAdminCaller`) polls first, QA MUST NOT vouch for the unverified developer's answer!
    const developerBrowserCaller = makeCaller({
      principalId: 'user:dev-no-decide',
      principalType: 'user',
      source: 'browser-session',
      userId: 'dev-no-decide',
      permissions: ['plugin:@kb-labs/qa:access', 'plugin:@kb-labs/qa:propose'],
    });
    const devHumanActivityCtx: ActivityContext = {
      tenantId: 'acme',
      projectId: 'prj_acme_1',
      actorId: 'user:dev-no-decide',
      actorType: 'human',
      permissions: ['*'],
    };
    await activityService.execute(devHumanActivityCtx, 'activity.interaction.answer', {
      id: recoveredCreated.interactionId!,
      expectedVersion: 1,
      answer: 'Accept',
      requestKey: 'dev-unauthorized-accept',
    });

    // Admin polls first -> cross-actor answer from unverified developer remains pending (never escalated!)
    const afterAdminCrossPoll = await proposalsHandler.execute(
      makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
      {},
    );
    const afterAdminItem = afterAdminCrossPoll.items.find((p) => p.id === recoveredCreated.id);
    expect(afterAdminItem?.status).toBe('pending');
    expect(afterAdminItem?.approvalReceipt).toBeUndefined();

    // Developer's own browser session polls -> unauthorized answer is rejected and interaction reopened
    const afterDevPoll = await proposalsHandler.execute(
      makeRestContext({ cwd, db, cache, caller: developerBrowserCaller, activity: pluginActivity }),
      {},
    );
    const stillPending = afterDevPoll.items.find((p) => p.id === recoveredCreated.id);
    expect(stillPending?.status).toBe('pending');
    expect(stillPending?.approvalReceipt).toBeUndefined();

    // 8. Partial-failure healing: if QA_COLLECTIONS.APPROVALS lost a row after proposal CAS succeeded, listAcceptedApprovalReceipts heals it
    type StoredApprovalDoc = BaseDocument & { proposalId: string };
    const existingApprovals = await db.find<StoredApprovalDoc>(
      QA_COLLECTIONS.APPROVALS,
      { proposalId: created.id },
    );
    expect(existingApprovals).toHaveLength(1);
    await db.deleteById(QA_COLLECTIONS.APPROVALS, existingApprovals[0]!.id);
    expect(await db.find<StoredApprovalDoc>(QA_COLLECTIONS.APPROVALS, { proposalId: created.id })).toHaveLength(0);

    const healedReceipts = await listAcceptedApprovalReceipts({
      ctx: makeRestContext({ cwd, db, cache, caller: secondAdminCaller, activity: pluginActivity }),
    });
    expect(healedReceipts.some((r) => r.proposalId === created.id)).toBe(true);
    expect(await db.find<StoredApprovalDoc>(QA_COLLECTIONS.APPROVALS, { proposalId: created.id })).toHaveLength(1);
  });
});

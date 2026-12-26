/**
 * Integration tests for ADR-0069 Phase 4 Track 4A:
 *   - `kb_trigger_propose` backend (`TriggerProposalStore` + routes, S-439.3)
 *   - CLI <-> Gateway contract parity (`enabled`, `triggerId`, `{ payload, dryRun }`, unified `POST /triggers/import`)
 *   - RBAC-filtered `correlationId` rollup HTTP routes (S-435.5)
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  CorrelationRollupStore,
  EventInboxStore,
  ExecutionMeteringJournal,
  SubscriptionStore,
} from '@kb-labs/gateway-core';
import {
  TriggerProposalStore,
  registerTriggerProposalRoutes,
} from '../triggers/proposals.js';
import {
  registerTriggerRoutes,
  type IAutomationGrantUpserter,
  type ISubscriptionStore,
  type UpsertAutomationGrantParams,
} from '../triggers/routes.js';

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    type: 'user',
    source: 'browser-session',
    namespaceId: 'tenant-1',
    tier: 'pro',
    userId: 'operator-1',
    permissions: [PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.WORKFLOWS_READ],
    ...overrides,
  };
}

function makeSubscriptionAdapter(store: SubscriptionStore): ISubscriptionStore {
  return {
    create: (input) => store.create(input),
    getById: (id) => store.getById(id),
    list: async (filter) => {
      if (filter?.tenantId && filter?.projectId) {
        return store.listByProject(filter.tenantId, filter.projectId, {
          includeDeleted: filter.includeDeleted,
        });
      }
      return [];
    },
    update: async (id, patch, options) => {
      const expectedRevision =
        options?.expectedRevision ?? (await store.getById(id))?.revision ?? 0;
      return store.update(id, patch, { expectedRevision });
    },
    softDelete: async (id) => {
      const ok = await store.delete(id);
      return ok ? store.getById(id, { includeDeleted: true }) : null;
    },
  };
}

function makeGrantStore(): IAutomationGrantUpserter & {
  grants: Map<string, UpsertAutomationGrantParams & { grantId: string }>;
} {
  const grants = new Map<string, UpsertAutomationGrantParams & { grantId: string }>();
  return {
    grants,
    async upsertGrant(input) {
      const grantId = input.grantId ?? `grant_${grants.size + 1}`;
      grants.set(grantId, { ...input, grantId });
      return {
        grantId,
        allowedPluginIds: [...input.allowedPluginIds],
        allowedPermissions: [...input.allowedPermissions],
      };
    },
    async getGrant(tenantId, grantId) {
      const found = grants.get(grantId);
      if (!found || found.tenantId !== tenantId) {
        return null;
      }
      return {
        grantId: found.grantId,
        allowedPluginIds: [...found.allowedPluginIds],
        allowedPermissions: [...found.allowedPermissions],
      };
    },
  };
}

describe('Track 4A: trigger proposals, CLI parity, and RBAC correlation rollups', () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  async function buildTestApp(options: { securedMode?: boolean } = {}) {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subscriptionStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subscriptionStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const proposals = new TriggerProposalStore({ docs, now: () => now });
    const meteringJournal = new ExecutionMeteringJournal({ docs, now: () => now });
    const correlationRollup = new CorrelationRollupStore({
      docs,
      meteringJournal,
      now: () => now,
    });
    const automationGrants = makeGrantStore();

    let currentAuth: AuthContext | undefined = makeAuth();

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = currentAuth;
    });

    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore,
      eventInbox,
      automationGrants,
      correlationRollup,
      resolveAllowedProjectIds: (auth) => {
        if (auth.patAllowedProjectIds !== undefined) {
          return auth.patAllowedProjectIds;
        }
        if (auth.projectId !== undefined) {
          return [auth.projectId];
        }
        if (auth.permissions.includes('*')) {
          return ['proj-1', 'proj-2', 'proj-3'];
        }
        return [];
      },
      securedMode: options.securedMode ?? true,
      trustedBranches: ['master'],
      logger: new NoOpLogger(),
      now: () => now,
    });

    registerTriggerProposalRoutes(app, {
      proposals,
      subscriptions,
      automationGrants,
      securedMode: options.securedMode ?? true,
      logger: new NoOpLogger(),
      now: () => now,
    });

    await app.ready();

    return {
      app,
      subscriptionStore,
      eventInbox,
      proposals,
      meteringJournal,
      correlationRollup,
      automationGrants,
      setAuth(auth: AuthContext | undefined) {
        currentAuth = auth;
      },
      advance(ms: number) {
        now += ms;
      },
    };
  }

  // case: S-439.3
  it('enforces operator-only approval, stale revision 409, idempotent double-approve, and reject flow', async () => {
    const ctx = await buildTestApp({ securedMode: true });
    const patToken = 'kbl_pat_' + 'agent123';
    const appToken = 'kbl_app_' + 'bot456';

    // 1. Agent authenticated via PAT proposes a new CI repair trigger
    ctx.setAuth(
      makeAuth({
        source: 'api-token',
        userId: 'agent-1',
        permissions: [PERMISSIONS.WORKFLOWS_WRITE],
      }),
    );

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/trigger-proposals',
      headers: { authorization: `Bearer ${patToken}` },
      payload: {
        operation: 'create',
        name: 'CI repair',
        connectionId: 'conn_gh',
        event: 'github.workflow_run.completed',
        workflowRef: 'workflows/ci-repair.yml@master',
        filter: { conclusion: 'failure' },
        inputMapping: { sha: '$event.data.headSha' },
        derivedPermissions: ['repo:read', 'pr:open'],
        reason: 'Repair broken master CI automatically',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      ok: boolean;
      proposal: {
        proposalId: string;
        status: string;
        operatorOnly: boolean;
        revision: number;
        source: string;
        requiredPermissions: string[];
      };
    };
    expect(created.ok).toBe(true);
    expect(created.proposal.status).toBe('pending');
    expect(created.proposal.operatorOnly).toBe(true);
    expect(created.proposal.revision).toBe(1);
    expect(created.proposal.source).toBe('conn:conn_gh');
    expect(created.proposal.requiredPermissions).toEqual([
      'workflows:run',
      'connections:use',
      'repo:read',
      'pr:open',
    ]);
    const proposalId = created.proposal.proposalId;

    // 2. Listing filters by status=pending
    const listPending = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-1/trigger-proposals?status=pending',
    });
    expect(listPending.statusCode).toBe(200);
    expect((listPending.json() as { proposals: unknown[] }).proposals).toHaveLength(1);

    // 3. PAT self-approval fails closed with 403 OPERATOR_APPROVAL_REQUIRED
    const patApprove = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${proposalId}/approve`,
      headers: { authorization: `Bearer ${patToken}` },
      payload: { expectedRevision: 1 },
    });
    expect(patApprove.statusCode).toBe(403);
    expect((patApprove.json() as { code: string }).code).toBe('OPERATOR_APPROVAL_REQUIRED');

    // 4. Platform app / bearer kbl_app_* self-approval fails closed with 403
    ctx.setAuth(
      makeAuth({
        source: 'platform-app',
        userId: 'app-1',
        permissions: [PERMISSIONS.WORKFLOWS_WRITE],
      }),
    );
    const appApprove = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${proposalId}/approve`,
      headers: { authorization: `Bearer ${appToken}` },
      payload: { expectedRevision: 1 },
    });
    expect(appApprove.statusCode).toBe(403);
    expect((appApprove.json() as { code: string }).code).toBe('OPERATOR_APPROVAL_REQUIRED');

    // 5. Switch to interactive human browser-session operator
    ctx.setAuth(makeAuth({ source: 'browser-session', userId: 'human-op' }));

    // Stale expectedRevision -> 409 PROPOSAL_REVISION_CONFLICT
    const staleApprove = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${proposalId}/approve`,
      payload: { expectedRevision: 99 },
    });
    expect(staleApprove.statusCode).toBe(409);
    expect((staleApprove.json() as { code: string }).code).toBe('PROPOSAL_REVISION_CONFLICT');
    expect(await ctx.subscriptionStore.listByProject('tenant-1', 'proj-1')).toHaveLength(0);

    // First approve creates exactly 1 subscription and 1 grant
    const approve1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${proposalId}/approve`,
      payload: { expectedRevision: 1 },
    });
    expect(approve1.statusCode).toBe(200);
    const body1 = approve1.json() as {
      ok: boolean;
      alreadyApproved: boolean;
      proposal: {
        status: string;
        revision: number;
        approvedBy: string;
        createdSubscriptionId: string;
      };
    };
    expect(body1.ok).toBe(true);
    expect(body1.alreadyApproved).toBe(false);
    expect(body1.proposal.status).toBe('approved');
    expect(body1.proposal.revision).toBe(2);
    expect(body1.proposal.approvedBy).toBe('human-op');
    expect(body1.proposal.createdSubscriptionId).toBeTruthy();

    // Repeat approve is idempotent (no duplicate subscription or grant)
    const approve2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${proposalId}/approve`,
      payload: { expectedRevision: 1 },
    });
    expect(approve2.statusCode).toBe(200);
    const body2 = approve2.json() as {
      alreadyApproved: boolean;
      proposal: { createdSubscriptionId: string };
    };
    expect(body2.alreadyApproved).toBe(true);
    expect(body2.proposal.createdSubscriptionId).toBe(body1.proposal.createdSubscriptionId);
    expect(await ctx.subscriptionStore.listByProject('tenant-1', 'proj-1')).toHaveLength(1);
    expect(ctx.automationGrants.grants.size).toBe(1);

    // 6. Stale target trigger revision: create update proposal at rev 1, bump trigger to rev 2, approve -> 409
    const targetSubId = body1.proposal.createdSubscriptionId;
    const updateProposalRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/trigger-proposals',
      payload: {
        operation: 'update',
        triggerId: targetSubId,
        workflowRef: 'workflows/old-proposal.yml@master',
        reason: 'Propose workflow switch',
      },
    });
    expect(updateProposalRes.statusCode).toBe(201);
    const updateProposalId = (updateProposalRes.json() as { proposal: { proposalId: string } }).proposal.proposalId;

    await ctx.subscriptionStore.update(
      targetSubId,
      { description: 'Operator edited in Studio' },
      { expectedRevision: 1 },
    );

    const staleTargetApprove = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${updateProposalId}/approve`,
      payload: {},
    });
    expect(staleTargetApprove.statusCode).toBe(409);
    expect((staleTargetApprove.json() as { code: string }).code).toBe('PROPOSAL_REVISION_CONFLICT');
    const liveSub = await ctx.subscriptionStore.getById(targetSubId);
    expect(liveSub?.workflowRef).toBe('workflows/ci-repair.yml@master');

    // 7. Reject flow transitions pending -> rejected
    const rejectRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${updateProposalId}/reject`,
      payload: { reason: 'Superseded by manual edit' },
    });
    expect(rejectRes.statusCode).toBe(200);
    const rejected = rejectRes.json() as {
      proposal: { status: string; rejectionReason: string; rejectedBy: string };
    };
    expect(rejected.proposal.status).toBe('rejected');
    expect(rejected.proposal.rejectionReason).toBe('Superseded by manual edit');
    expect(rejected.proposal.rejectedBy).toBe('human-op');

    const approveAfterReject = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-1/trigger-proposals/${updateProposalId}/approve`,
      payload: {},
    });
    expect(approveAfterReject.statusCode).toBe(409);
  });

  it('aligns CLI <-> Gateway contracts for enabled filter, triggerId alias, payload dry-run, and unified /triggers/import', async () => {
    const ctx = await buildTestApp({ securedMode: true });
    ctx.setAuth(makeAuth({ source: 'browser-session' }));

    // Seed one enabled and one disabled subscription
    const subOn = await ctx.subscriptionStore.create({
      subscriptionId: 'sub_on',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.workflow_run.completed',
      match: { conclusion: 'failure' },
      workflowRef: 'workflows/ci.yml@master',
      grantId: 'grant_1',
    });
    await ctx.subscriptionStore.create({
      subscriptionId: 'sub_off',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      enabled: false,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workflows/old.yml@master',
      grantId: 'grant_1',
    });

    // 1. GET .../triggers?enabled=true|false
    const onlyEnabled = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-1/triggers?enabled=true',
    });
    expect(onlyEnabled.statusCode).toBe(200);
    expect(
      (onlyEnabled.json() as { triggers: Array<{ subscriptionId: string }> }).triggers.map(
        (t) => t.subscriptionId,
      ),
    ).toEqual(['sub_on']);

    const onlyDisabled = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-1/triggers?enabled=false',
    });
    expect(onlyDisabled.statusCode).toBe(200);
    expect(
      (onlyDisabled.json() as { triggers: Array<{ subscriptionId: string }> }).triggers.map(
        (t) => t.subscriptionId,
      ),
    ).toEqual(['sub_off']);

    const badEnabled = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-1/triggers?enabled=maybe',
    });
    expect(badEnabled.statusCode).toBe(400);

    // 2. GET .../deliveries?triggerId=...
    const ing = await ctx.eventInbox.ingestEvent({
      event: {
        id: 'evt_cli_1',
        type: 'github.workflow_run.completed',
        source: 'conn:gh',
        occurredAt: new Date().toISOString(),
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        data: { conclusion: 'failure' },
      },
      dedupKey: 'dedup_cli_1',
    });
    if (ing.status === 'replay_rejected') {
      throw new Error('Expected accepted event');
    }
    const offSub = await ctx.subscriptionStore.getById('sub_off');
    await ctx.eventInbox.fanoutEvent(ing.eventId, [subOn, offSub!]);

    const filteredDeliveries = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-1/deliveries?triggerId=sub_on',
    });
    expect(filteredDeliveries.statusCode).toBe(200);
    const deliveries = (
      filteredDeliveries.json() as { deliveries: Array<{ subscriptionId: string }> }
    ).deliveries;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.subscriptionId).toBe('sub_on');

    // 3. POST .../triggers/:id/test accepts CLI { payload, dryRun: true }
    const testRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/triggers/sub_on/test',
      payload: {
        dryRun: true,
        payload: { conclusion: 'failure', headSha: 'abc123' },
      },
    });
    expect(testRes.statusCode).toBe(200);
    const testBody = testRes.json() as {
      ok: boolean;
      dryRun: boolean;
      matched: boolean;
      mappedInputs: Record<string, unknown>;
      runsCreated: number;
    };
    expect(testBody.ok).toBe(true);
    expect(testBody.dryRun).toBe(true);
    expect(testBody.matched).toBe(true);
    expect(testBody.mappedInputs).toBeDefined();
    expect(testBody.runsCreated).toBe(0);

    // 4. Unified POST .../triggers/import (YAML content preview -> missing/stale revision -> apply)
    const yamlContent = [
      'triggers:',
      '  - subscriptionId: sub_off',
      '    enabled: true',
      '    source: conn:gh',
      '    event: github.push',
      '    workflowRef: workflows/new-off.yml@master',
      '    grantId: grant_1',
      '  - subscriptionId: sub_imported',
      '    source: conn:gh',
      '    event: argocd.sync.failed',
      '    workflowRef: workflows/ops.yml@master',
      '    grantId: grant_1',
    ].join('\n');

    // Untrusted branch fails closed with 403
    const untrustedRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/triggers/import',
      payload: { apply: false, ref: 'refs/pull/42/head', content: yamlContent },
    });
    expect(untrustedRes.statusCode).toBe(403);

    // Preview returns deterministic revision + changes + warnings
    const previewRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/triggers/import',
      payload: { apply: false, ref: 'master', content: yamlContent },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as {
      ok: boolean;
      mode: string;
      revision: string;
      changes: Array<{ id: string; action: string }>;
      warnings: string[];
    };
    expect(preview.ok).toBe(true);
    expect(preview.mode).toBe('preview');
    expect(preview.revision).toMatch(/^rev_/);
    expect(preview.changes).toEqual([
      { id: 'sub_off', action: 'paused_preserved', reason: 'paused_subscription_preserved' },
      { id: 'sub_imported', action: 'create' },
    ]);

    // Apply without expectedRevision -> 400
    const missingRev = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/triggers/import',
      payload: { apply: true, ref: 'master', content: yamlContent },
    });
    expect(missingRev.statusCode).toBe(400);

    // Apply with stale expectedRevision -> 409
    const staleRev = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/triggers/import',
      payload: { apply: true, ref: 'master', content: yamlContent, expectedRevision: 'rev_stale' },
    });
    expect(staleRev.statusCode).toBe(409);

    // Apply with matching expectedRevision -> creates sub_imported and keeps sub_off paused
    const applyRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-1/triggers/import',
      payload: {
        apply: true,
        ref: 'master',
        content: yamlContent,
        expectedRevision: preview.revision,
      },
    });
    expect(applyRes.statusCode).toBe(200);
    const applied = applyRes.json() as {
      ok: boolean;
      mode: string;
      applied: number;
      keptPaused: string[];
    };
    expect(applied.ok).toBe(true);
    expect(applied.mode).toBe('apply');
    expect(applied.applied).toBe(2);
    expect(applied.keptPaused).toEqual(['sub_off']);
    expect((await ctx.subscriptionStore.getById('sub_off'))?.enabled).toBe(false);
    expect((await ctx.subscriptionStore.getById('sub_off'))?.workflowRef).toBe(
      'workflows/new-off.yml@master',
    );
    expect(await ctx.subscriptionStore.getById('sub_imported')).not.toBeNull();
  });

  // case: S-435.5
  it('filters correlation rollups strictly by caller authorized projects with zero cross-project leakage', async () => {
    const ctx = await buildTestApp({ securedMode: true });
    const correlationId = 'corr-sdk-next';

    await ctx.correlationRollup.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      runId: 'run-1',
      workflowId: 'wf-migrate',
      status: 'succeeded',
      startedAt: '2026-12-26T00:00:00.000Z',
    });
    await ctx.correlationRollup.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-2',
      runId: 'run-2',
      workflowId: 'wf-migrate',
      status: 'succeeded',
      startedAt: '2026-12-26T00:01:00.000Z',
    });
    await ctx.correlationRollup.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-3',
      runId: 'run-3',
      workflowId: 'wf-migrate',
      status: 'failed',
      summary: 'secret-breaking-site-in-proj-3',
      startedAt: '2026-12-26T00:02:00.000Z',
    });

    await ctx.meteringJournal.recordEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      taskId: 'run-1',
      kind: 'llm-tokens',
      quantity: 100,
      idempotencyKey: 'm-1',
      metadata: { costUsd: 0.1 },
    });
    await ctx.meteringJournal.recordEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-2',
      taskId: 'run-2',
      kind: 'llm-tokens',
      quantity: 200,
      idempotencyKey: 'm-2',
      metadata: { costUsd: 0.2 },
    });
    await ctx.meteringJournal.recordEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-3',
      taskId: 'run-3',
      kind: 'llm-tokens',
      quantity: 500,
      idempotencyKey: 'm-3',
      metadata: { costUsd: 0.5 },
    });

    // Full-access operator sees all 3 runs and full cost sum (0.8)
    ctx.setAuth(makeAuth({ permissions: ['*'] }));
    const fullRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/correlations/${correlationId}/rollup`,
    });
    expect(fullRes.statusCode).toBe(200);
    const fullRollup = (
      fullRes.json() as {
        rollup: {
          totalRuns: number;
          succeeded: number;
          failed: number;
          totalTokens: number;
          totalCostUsd: number;
        };
      }
    ).rollup;
    expect(fullRollup.totalRuns).toBe(3);
    expect(fullRollup.succeeded).toBe(2);
    expect(fullRollup.failed).toBe(1);
    expect(fullRollup.totalTokens).toBe(800);
    expect(fullRollup.totalCostUsd).toBe(0.8);

    // Restricted reader (proj-1, proj-2 only) sees zero data from proj-3 even if requested
    ctx.setAuth(
      makeAuth({
        source: 'api-token',
        patAllowedProjectIds: ['proj-1', 'proj-2'],
        permissions: [PERMISSIONS.WORKFLOWS_READ],
      }),
    );
    const restrictedRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/correlations/${correlationId}/rollup?projectIds=proj-1,proj-2,proj-3`,
    });
    expect(restrictedRes.statusCode).toBe(200);
    const restrictedRaw = restrictedRes.body;
    expect(restrictedRaw).not.toContain('proj-3');
    expect(restrictedRaw).not.toContain('run-3');
    expect(restrictedRaw).not.toContain('secret-breaking-site-in-proj-3');

    const restrictedRollup = (
      restrictedRes.json() as {
        rollup: {
          totalRuns: number;
          succeeded: number;
          failed: number;
          totalTokens: number;
          totalCostUsd: number;
        };
      }
    ).rollup;
    expect(restrictedRollup.totalRuns).toBe(2);
    expect(restrictedRollup.succeeded).toBe(2);
    expect(restrictedRollup.failed).toBe(0);
    expect(restrictedRollup.totalTokens).toBe(300);
    expect(restrictedRollup.totalCostUsd).toBe(0.3);

    // Project-scoped route blocks unauthorized proj-3 with 403
    const forbiddenProject = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/projects/proj-3/correlations/${correlationId}/rollup`,
    });
    expect(forbiddenProject.statusCode).toBe(403);

    // Project-scoped route allows proj-1 and returns only proj-1
    const scopedProj1 = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/projects/proj-1/correlations/${correlationId}/rollup`,
    });
    expect(scopedProj1.statusCode).toBe(200);
    const proj1Rollup = (
      scopedProj1.json() as { rollup: { totalRuns: number; totalCostUsd: number } }
    ).rollup;
    expect(proj1Rollup.totalRuns).toBe(1);
    expect(proj1Rollup.totalCostUsd).toBe(0.1);
  });

  it('lists project-scoped correlations returning empty array when none exist and isolating cross-project runs', async () => {
    const ctx = await buildTestApp({ securedMode: true });
    ctx.setAuth(
      makeAuth({
        source: 'api-token',
        patAllowedProjectIds: ['proj-a'],
        permissions: [PERMISSIONS.WORKFLOWS_READ],
      }),
    );

    // Empty state returns 200 { ok: true, correlations: [] } on both route prefixes
    const emptyRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-a/correlations',
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json()).toEqual({ ok: true, correlations: [] });

    const emptyWorkflowPrefixRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-a/workflow/correlations',
    });
    expect(emptyWorkflowPrefixRes.statusCode).toBe(200);
    expect(emptyWorkflowPrefixRes.json()).toEqual({ ok: true, correlations: [] });

    // Seed shared correlationId across proj-a and proj-b
    await ctx.correlationRollup.recordRunLink({
      correlationId: 'corr-shared',
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-a-1',
      workflowId: 'wf-sync',
      status: 'succeeded',
      startedAt: '2026-12-26T01:00:00.000Z',
    });
    await ctx.correlationRollup.recordRunLink({
      correlationId: 'corr-shared',
      tenantId: 'tenant-1',
      projectId: 'proj-b',
      runId: 'run-b-1',
      workflowId: 'wf-sync',
      status: 'failed',
      summary: 'secret-failure-in-proj-b',
      startedAt: '2026-12-26T02:00:00.000Z',
    });
    await ctx.meteringJournal.recordEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      taskId: 'run-a-1',
      kind: 'llm-tokens',
      quantity: 120,
      idempotencyKey: 'm-a-1',
      metadata: { costUsd: 0.12 },
    });
    await ctx.meteringJournal.recordEvent({
      tenantId: 'tenant-1',
      projectId: 'proj-b',
      taskId: 'run-b-1',
      kind: 'llm-tokens',
      quantity: 900,
      idempotencyKey: 'm-b-1',
      metadata: { costUsd: 0.9 },
    });

    // Caller authorized only for proj-a receives only proj-a's runs & costs
    const listRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-a/correlations',
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain('proj-b');
    expect(listRes.body).not.toContain('run-b-1');
    expect(listRes.body).not.toContain('secret-failure-in-proj-b');

    const body = listRes.json() as {
      ok: boolean;
      correlations: Array<{
        correlationId: string;
        totalRuns: number;
        succeeded: number;
        failed: number;
        totalTokens: number;
        totalCostUsd: number;
        runs: Array<{ projectId: string; runId: string }>;
      }>;
    };
    expect(body.ok).toBe(true);
    expect(body.correlations).toHaveLength(1);
    expect(body.correlations[0]).toMatchObject({
      correlationId: 'corr-shared',
      totalRuns: 1,
      succeeded: 1,
      failed: 0,
      totalTokens: 120,
      totalCostUsd: 0.12,
    });
    expect(body.correlations[0]!.runs).toHaveLength(1);
    expect(body.correlations[0]!.runs[0]).toMatchObject({
      projectId: 'proj-a',
      runId: 'run-a-1',
    });

    // Unauthorized project returns 403
    const forbiddenRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-b/correlations',
    });
    expect(forbiddenRes.statusCode).toBe(403);
  });
});

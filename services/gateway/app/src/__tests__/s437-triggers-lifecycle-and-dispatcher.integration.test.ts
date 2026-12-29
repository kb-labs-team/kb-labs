/**
 * Integration tests for ADR-0071 Phase 1 Track 3:
 * Triggers & Deliveries REST API (`registerTriggerRoutes`) and `TriggerDispatcher`.
 */

import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type {
  AuthContext,
  DeliveryRecord,
  PlatformEvent,
} from '@kb-labs/gateway-contracts';
import { EventInboxStore, EVENT_DELIVERIES_COLLECTION } from '@kb-labs/gateway-core';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import {
  TriggerDispatcher,
  type IAutomationSubmitter,
  type IEventInboxForTriggers,
  type ITriggerLoopGuard,
  type LoopGuardCheckInput,
  type LoopGuardResult,
  type SubmitAutomationInput,
  type SubmitAutomationResult,
  type TriggerSubscription,
} from '../triggers/dispatcher.js';
import {
  registerTriggerRoutes,
  type CreateSubscriptionInput,
  type IAutomationGrantUpserter,
  type ISubscriptionStore,
  type ITriggerAuditLog,
  type TriggerAuditEntry,
  type UpdateSubscriptionInput,
} from '../triggers/routes.js';

class RevisionConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'REVISION_CONFLICT';
  constructor(message: string) {
    super(message);
    this.name = 'RevisionConflictError';
  }
}

function createTestSubscriptionStore(now: () => number): ISubscriptionStore {
  const items = new Map<string, TriggerSubscription>();

  return {
    async getById(subscriptionId: string): Promise<TriggerSubscription | null> {
      const found = items.get(subscriptionId);
      return found ? { ...found } : null;
    },

    async list(filter): Promise<TriggerSubscription[]> {
      const out: TriggerSubscription[] = [];
      for (const sub of items.values()) {
        if (!filter?.includeDeleted && sub.deletedAt !== undefined) {
          continue;
        }
        if (filter?.tenantId && sub.tenantId !== filter.tenantId) {
          continue;
        }
        if (filter?.projectId && sub.projectId !== filter.projectId) {
          continue;
        }
        out.push({ ...sub });
      }
      return out;
    },

    async create(input: CreateSubscriptionInput): Promise<TriggerSubscription> {
      const ts = now();
      const subscriptionId = input.subscriptionId ?? `sub_${randomUUID().slice(0, 8)}`;
      const record: TriggerSubscription = {
        ...input,
        subscriptionId,
        enabled: input.enabled ?? true,
        revision: 1,
        createdAt: ts,
        updatedAt: ts,
      };
      items.set(subscriptionId, record);
      return { ...record };
    },

    async update(
      subscriptionId: string,
      patch: UpdateSubscriptionInput,
      options?: { expectedRevision?: number },
    ): Promise<TriggerSubscription> {
      const existing = items.get(subscriptionId);
      if (!existing || existing.deletedAt !== undefined) {
        throw new Error(`Subscription "${subscriptionId}" not found`);
      }
      if (
        options?.expectedRevision !== undefined &&
        existing.revision !== options.expectedRevision
      ) {
        throw new RevisionConflictError(
          `Expected revision ${options.expectedRevision}, found ${existing.revision}`,
        );
      }
      const next: TriggerSubscription = {
        ...existing,
        ...patch,
        subscriptionId: existing.subscriptionId,
        tenantId: existing.tenantId,
        projectId: existing.projectId,
        revision: (existing.revision ?? 1) + 1,
        updatedAt: patch.updatedAt ?? now(),
      };
      items.set(subscriptionId, next);
      return { ...next };
    },

    async softDelete(
      subscriptionId: string,
      options?: { now?: number },
    ): Promise<TriggerSubscription | null> {
      const existing = items.get(subscriptionId);
      if (!existing) {
        return null;
      }
      const ts = options?.now ?? now();
      const next: TriggerSubscription = {
        ...existing,
        enabled: false,
        deletedAt: ts,
        revision: (existing.revision ?? 1) + 1,
        updatedAt: ts,
      };
      items.set(subscriptionId, next);
      return { ...next };
    },
  };
}

function createTestLoopGuard(): ITriggerLoopGuard {
  const lastRunAt = new Map<string, number>();
  const windowRuns = new Map<string, number[]>();

  return {
    async checkAndRecord(input: LoopGuardCheckInput): Promise<LoopGuardResult> {
      const { subscription, event, now } = input;
      const maxDepth = subscription.maxCausationDepth ?? 5;
      if ((event.causationDepth ?? 0) >= maxDepth) {
        return { allowed: false, reason: 'causation_depth_exceeded' };
      }
      if (event.causationId && event.causationId === subscription.subscriptionId) {
        return { allowed: false, reason: 'self_loop_detected' };
      }
      const key = `${subscription.projectId}:${subscription.subscriptionId}`;
      const prev = lastRunAt.get(key);
      if (
        subscription.cooldownMs !== undefined &&
        prev !== undefined &&
        now - prev < subscription.cooldownMs
      ) {
        return { allowed: false, reason: 'cooldown_active' };
      }
      if (subscription.maxRunsPerWindow !== undefined) {
        const windowMs = subscription.windowMs ?? 60_000;
        const recent = (windowRuns.get(key) ?? []).filter((t) => now - t < windowMs);
        if (recent.length >= subscription.maxRunsPerWindow) {
          windowRuns.set(key, recent);
          return { allowed: false, reason: 'rate_limit_window_exceeded' };
        }
        recent.push(now);
        windowRuns.set(key, recent);
      }
      lastRunAt.set(key, now);
      return { allowed: true };
    },
  };
}

function createTestSubmitter(): IAutomationSubmitter & {
  readonly runs: Array<{
    runId: string;
    subscriptionId: string;
    idempotencyKey: string;
    concurrencyGroup?: string;
    status: 'active' | 'cancelled';
    inputs: Record<string, unknown>;
  }>;
  readonly cancelledRunIds: string[];
  failNext: Error | null;
} {
  const runs: Array<{
    runId: string;
    subscriptionId: string;
    idempotencyKey: string;
    concurrencyGroup?: string;
    status: 'active' | 'cancelled';
    inputs: Record<string, unknown>;
  }> = [];
  const cancelledRunIds: string[] = [];
  const idempMap = new Map<string, string>();
  const state = {
    runs,
    cancelledRunIds,
    failNext: null as Error | null,
    async submitAutomation(input: SubmitAutomationInput): Promise<SubmitAutomationResult> {
      if (state.failNext) {
        const err = state.failNext;
        state.failNext = null;
        throw err;
      }

      const idempKey = `${input.projectId}:${input.subscriptionId}:${input.idempotencyKey}`;
      const existingRunId = idempMap.get(idempKey);
      if (existingRunId) {
        return { status: 'reused', runId: existingRunId };
      }

      const group = input.concurrencyGroup;
      if (group) {
        const activeInGroup = runs.filter(
          (r) => r.concurrencyGroup === group && r.status === 'active',
        );
        if (activeInGroup.length > 0) {
          if (input.concurrencyPolicy === 'skip') {
            return { status: 'suppressed', reason: 'concurrency_skip' };
          }
          if (input.concurrencyPolicy === 'cancel-in-progress') {
            const cancelled: string[] = [];
            for (const active of activeInGroup) {
              active.status = 'cancelled';
              cancelled.push(active.runId);
              cancelledRunIds.push(active.runId);
            }
            const runId = `run_${runs.length + 1}`;
            idempMap.set(idempKey, runId);
            runs.push({
              runId,
              subscriptionId: input.subscriptionId,
              idempotencyKey: input.idempotencyKey,
              concurrencyGroup: group,
              status: 'active',
              inputs: input.inputs,
            });
            return { status: 'admitted', runId, cancelledRunIds: cancelled };
          }
        }
      }

      const runId = `run_${runs.length + 1}`;
      idempMap.set(idempKey, runId);
      runs.push({
        runId,
        subscriptionId: input.subscriptionId,
        idempotencyKey: input.idempotencyKey,
        concurrencyGroup: group,
        status: 'active',
        inputs: input.inputs,
      });
      return { status: 'admitted', runId };
    },
  };
  return state;
}

function acceptedEventId(
  result:
    | { status: 'accepted'; eventId: string }
    | { status: 'duplicate'; eventId: string }
    | { status: 'conflict'; existingEventId: string; reason: 'payload_digest_mismatch' }
    | { status: 'replay_rejected'; existingEventId?: string; reason?: string },
): string {
  if (result.status === 'replay_rejected' || result.status === 'conflict') {
    throw new Error(`Unexpected ${result.status} for ${result.existingEventId ?? result.reason}`);
  }
  return result.eventId;
}

interface DeliveryUpdateDoc extends BaseDocument {
  deliveryId: string;
  status: string;
  reason?: string;
  deliveryUpdatedAt: number;
}

function wrapEventInbox(
  store: EventInboxStore,
  docs: ReturnType<typeof createInMemoryDocumentDatabase>,
  now: () => number,
): IEventInboxForTriggers {
  return {
    getEvent: (eventId) => store.getEvent(eventId),
    sweep: (input) => store.sweep(input),
    markAdmitted: (deliveryId, runId, ts, leaseOwner) =>
      store.markAdmitted(deliveryId, runId, ts, leaseOwner),
    markSuppressed: (deliveryId, reason, ts, leaseOwner) =>
      store.markSuppressed(deliveryId, reason, ts, leaseOwner),
    markRejected: (deliveryId, reason, ts, leaseOwner) =>
      store.markRejected(deliveryId, reason, ts, leaseOwner),
    markFailed: (deliveryId, input) => store.markFailed(deliveryId, input),
    listDeliveries: (filter) => store.listDeliveries(filter),
    replayDelivery: (deliveryId, actorId, ts) => store.replayDelivery(deliveryId, actorId, ts),
    async expirePendingDeliveriesForSubscription(
      projectId: string,
      subscriptionId: string,
      reason: string,
      ts?: number,
    ): Promise<number> {
      const pending = await store.listDeliveries({
        projectId,
        subscriptionId,
        status: ['pending', 'retry'],
      });
      const updatedAt = ts ?? now();
      let count = 0;
      for (const dlv of pending) {
        const updated = await docs.updateOne<DeliveryUpdateDoc>(
          EVENT_DELIVERIES_COLLECTION,
          { deliveryId: { $eq: dlv.deliveryId }, status: { $in: ['pending', 'retry'] } },
          { $set: { status: 'expired', reason, deliveryUpdatedAt: updatedAt } },
        );
        if (updated) {
          count += 1;
        }
      }
      return count;
    },
  };
}

function makeOperatorAuth(tenantId = 'tenant-1'): AuthContext {
  return {
    type: 'user',
    source: 'browser-session',
    assurance: 'browser-operator',
    userId: 'user_operator',
    namespaceId: tenantId,
    tier: 'pro',
    permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE],
  };
}

function makeViewerAuth(tenantId = 'tenant-1'): AuthContext {
  return {
    type: 'user',
    source: 'browser-session',
    assurance: 'human-session',
    userId: 'user_viewer',
    namespaceId: tenantId,
    tier: 'pro',
    permissions: [PERMISSIONS.WORKFLOWS_READ],
  };
}

function makePatAuth(tenantId = 'tenant-1'): AuthContext {
  return {
    type: 'user',
    source: 'api-token',
    assurance: 'none',
    userId: 'user_dev',
    tokenId: 'kbl_pat_test',
    namespaceId: tenantId,
    tier: 'pro',
    permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE],
  };
}

function makeAppAuth(tenantId = 'tenant-1'): AuthContext {
  return {
    type: 'machine',
    source: 'platform-app',
    appId: 'app_test',
    userId: 'app_test',
    namespaceId: tenantId,
    tier: 'pro',
    permissions: ['events.publish'],
  };
}

function makeHostAuth(tenantId = 'tenant-1'): AuthContext {
  return {
    type: 'machine',
    source: 'host-runner',
    userId: 'host_1',
    namespaceId: tenantId,
    tier: 'pro',
    permissions: ['host:connect'],
  };
}

function makeFinopsAutomationAuth(tenantId = 'tenant-1', projectId = 'proj_1'): AuthContext {
  return {
    type: 'machine',
    source: 'automation',
    automationId: 'sub_finops',
    userId: 'automation:sub_finops',
    namespaceId: tenantId,
    projectId,
    tier: 'pro',
    permissions: ['admission.pause'],
  };
}

function makeAuthResolver(auths: Record<string, AuthContext>) {
  return async (req: { headers: Record<string, string | string[] | undefined>; authContext?: AuthContext }) => {
    const token = req.headers['x-test-auth'];
    if (typeof token === 'string' && auths[token]) {
      req.authContext = auths[token];
    }
  };
}

function makeEvent(
  partial: Partial<PlatformEvent> & Pick<PlatformEvent, 'id' | 'type' | 'source' | 'tenantId'>,
  now: number,
): PlatformEvent {
  return {
    occurredAt: new Date(now).toISOString(),
    data: {},
    ...partial,
  };
}

describe('ADR-0071 Phase 1 Track 3: Triggers API & TriggerDispatcher', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  async function setupHarness(opts?: {
    securedMode?: boolean;
    initialNow?: number;
    autoDispatch?: boolean;
  }) {
    let clock = opts?.initialNow ?? 1_700_000_000_000;
    const now = () => clock;
    const advance = (ms: number) => {
      clock += ms;
    };

    const docs = createInMemoryDocumentDatabase();
    const eventBus = new InMemoryEventBus();
    const logger = new NoOpLogger();
    const rawInbox = new EventInboxStore({ docs, eventBus, now, defaultMaxAttempts: 2 });
    const eventInbox = wrapEventInbox(rawInbox, docs, now);
    const subscriptions = createTestSubscriptionStore(now);
    const loopGuard = createTestLoopGuard();
    const submitter = createTestSubmitter();
    const auditEntries: TriggerAuditEntry[] = [];
    const auditLog: ITriggerAuditLog = {
      async append(entry) {
        auditEntries.push(entry);
      },
    };
    const grants = new Map<string, { grantId: string; allowedPermissions: string[]; allowedPluginIds: string[]; shell?: { allow: readonly string[]; runtime?: 'sandbox' } }>();
    const automationGrants: IAutomationGrantUpserter = {
      async upsertGrant(input) {
        const grantId = input.grantId ?? `grant_${randomUUID().slice(0, 8)}`;
        const record = {
          grantId,
          allowedPermissions: [...input.allowedPermissions],
          allowedPluginIds: [...input.allowedPluginIds],
          ...(input.shell ? { shell: { allow: [...input.shell.allow], runtime: input.shell.runtime } } : {}),
        };
        grants.set(grantId, record);
        return record;
      },
      async createGrantOnly(input) {
        const grantId = input.grantId ?? `grant_${randomUUID().slice(0, 8)}`;
        if (grants.has(grantId)) {
          throw Object.assign(new Error(`AutomationGrant "${grantId}" already exists`), {
            statusCode: 409,
            code: 'AUTOMATION_GRANT_CONFLICT',
          });
        }
        const record = {
          grantId,
          allowedPermissions: [...input.allowedPermissions],
          allowedPluginIds: [...input.allowedPluginIds],
          ...(input.shell ? { shell: { allow: [...input.shell.allow], runtime: input.shell.runtime } } : {}),
        };
        grants.set(grantId, record);
        return record;
      },
      async getGrant(_tenantId, grantId) {
        return grants.get(grantId) ?? null;
      },
    };

    const dispatcher = new TriggerDispatcher({
      eventInbox,
      subscriptions,
      loopGuard,
      submitAutomation: submitter,
      ...(opts?.autoDispatch ? { eventBus } : {}),
      workerId: 'dispatcher-test-1',
      leaseMs: 30_000,
      logger,
      now,
    });

    const auths: Record<string, AuthContext> = {
      operator: makeOperatorAuth('tenant-1'),
      viewer: makeViewerAuth('tenant-1'),
      pat: makePatAuth('tenant-1'),
      app: makeAppAuth('tenant-1'),
      host: makeHostAuth('tenant-1'),
      finops: makeFinopsAutomationAuth('tenant-1', 'proj_1'),
      finopsOtherProj: makeFinopsAutomationAuth('tenant-1', 'proj_other'),
    };

    const app: FastifyInstance = Fastify({ logger: false });
    app.addHook('onRequest', makeAuthResolver(auths));
    registerTriggerRoutes(app, {
      subscriptions,
      eventInbox,
      automationGrants,
      auditLog,
      securedMode: opts?.securedMode ?? true,
      trustedBranches: ['master'],
      logger,
      now,
    });
    await app.ready();
    closers.push(async () => {
      dispatcher.stop();
      await app.close();
    });

    return {
      app,
      rawInbox,
      eventInbox,
      eventBus,
      subscriptions,
      submitter,
      dispatcher,
      auditEntries,
      grants,
      docs,
      now,
      advance,
    };
  }

  // case: S-442.2
  it('collapses 100 flapping events under skip + cooldown to 1 run / 99 suppressed, cancels run #1 under cancel-in-progress, and deduplicates requestKey', async () => {
    const h = await setupHarness();

    await h.subscriptions.create({
      subscriptionId: 'sub_skip',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'app:argocd',
      event: 'argocd.application.degraded',
      match: { app: 'payments' },
      workflowRef: 'workspace:remediate',
      grantId: 'grant_1',
      concurrencyPolicy: 'skip',
      cooldownMs: 300_000,
    });

    for (let i = 0; i < 100; i++) {
      await h.rawInbox.ingestEvent({
        event: makeEvent(
          {
            id: `evt_flap_${i}`,
            type: 'argocd.application.degraded',
            source: 'app:argocd',
            tenantId: 'tenant-1',
            projectId: 'proj_1',
            data: { app: 'payments', revision: `rev_${i}` },
          },
          h.now(),
        ),
        dedupKey: `flap:${i}`,
      });
      h.advance(500); // 100 events over 50s (< 60s)
    }

    // Sweep in batches until all 100 are processed
    await h.dispatcher.tick();
    await h.dispatcher.tick();
    await h.dispatcher.tick();

    const skipDeliveries = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: 'sub_skip',
    });
    expect(skipDeliveries).toHaveLength(100);
    expect(skipDeliveries.filter((d) => d.status === 'admitted')).toHaveLength(1);
    expect(skipDeliveries.filter((d) => d.status === 'suppressed')).toHaveLength(99);
    expect(h.submitter.runs.filter((r) => r.subscriptionId === 'sub_skip')).toHaveLength(1);

    // cancel-in-progress: 2 rapid events -> run #1 cancelled, run #2 active
    await h.subscriptions.create({
      subscriptionId: 'sub_cancel',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'app:argocd',
      event: 'argocd.application.sync_failed',
      workflowRef: 'workspace:remediate',
      grantId: 'grant_1',
      concurrencyPolicy: 'cancel-in-progress',
    });

    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_cip_1',
          type: 'argocd.application.sync_failed',
          source: 'app:argocd',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: { seq: 1 },
        },
        h.now(),
      ),
      dedupKey: 'cip:1',
    });
    await h.dispatcher.tick();

    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_cip_2',
          type: 'argocd.application.sync_failed',
          source: 'app:argocd',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: { seq: 2 },
        },
        h.now(),
      ),
      dedupKey: 'cip:2',
    });
    await h.dispatcher.tick();

    const cancelRuns = h.submitter.runs.filter((r) => r.subscriptionId === 'sub_cancel');
    expect(cancelRuns).toHaveLength(2);
    expect(cancelRuns[0]?.status).toBe('cancelled');
    expect(cancelRuns[1]?.status).toBe('active');
    expect(h.submitter.cancelledRunIds).toContain(cancelRuns[0]!.runId);

    // Duplicate ops.incident.opened with same requestKey -> 1 logical run
    await h.subscriptions.create({
      subscriptionId: 'sub_ops',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'service:ops',
      event: 'ops.incident.opened',
      workflowRef: 'workspace:triage',
      grantId: 'grant_1',
      concurrencyPolicy: 'queue',
    });
    for (let i = 0; i < 2; i++) {
      await h.rawInbox.ingestEvent({
        event: makeEvent(
          {
            id: `evt_ops_${i}`,
            type: 'ops.incident.opened',
            source: 'service:ops',
            tenantId: 'tenant-1',
            projectId: 'proj_1',
            data: { requestKey: 'inc-req-42' },
          },
          h.now(),
        ),
        dedupKey: `ops:${i}`,
      });
    }
    await h.dispatcher.tick();
    expect(h.submitter.runs.filter((r) => r.subscriptionId === 'sub_ops')).toHaveLength(1);
  });

  // case: S-440.7
  it('stops recursive CI-failure loops deterministically at maxRunsPerWindow and records stop reason', async () => {
    const h = await setupHarness();

    await h.subscriptions.create({
      subscriptionId: 'sub_ci_loop',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.workflow_run.completed',
      workflowRef: 'workspace:repair-ci',
      grantId: 'grant_1',
      cooldownMs: 1_000,
      maxRunsPerWindow: 2,
      windowMs: 60_000,
    });

    for (let i = 0; i < 5; i++) {
      h.advance(2_000); // past cooldownMs, still inside 60s window
      await h.rawInbox.ingestEvent({
        event: makeEvent(
          {
            id: `evt_ci_${i}`,
            type: 'github.workflow_run.completed',
            source: 'conn:gh',
            tenantId: 'tenant-1',
            projectId: 'proj_1',
            data: { conclusion: 'failure', attempt: i },
          },
          h.now(),
        ),
        dedupKey: `ci:${i}`,
      });
      await h.dispatcher.tick();
    }

    const deliveries = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: 'sub_ci_loop',
    });
    expect(deliveries).toHaveLength(5);
    expect(deliveries.filter((d) => d.status === 'admitted')).toHaveLength(2);
    const suppressed = deliveries.filter((d) => d.status === 'suppressed');
    expect(suppressed).toHaveLength(3);
    expect(suppressed.every((d) => d.reason === 'rate_limit_window_exceeded')).toBe(true);
    expect(h.submitter.runs).toHaveLength(2);
  });

  // case: S-446.1
  it('suppresses events while paused, skips missed backlog on resume, and admits only post-resume events', async () => {
    const h = await setupHarness();

    // Create trigger via API (with derived grant)
    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      headers: { 'x-test-auth': 'operator' },
      payload: {
        source: 'conn:gh',
        event: 'github.workflow_run.completed',
        workflowRef: 'workspace:repair-ci',
        derivedGrant: {
          allowedPluginIds: ['demo-plugin'],
          allowedPermissions: ['workflows:run'],
        },
        inputMap: {
          sha: '{{data.head_sha}}',
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<{ ok: boolean; trigger: TriggerSubscription }>();
    expect(created.trigger.enabled).toBe(true);
    expect(created.trigger.grantId).toMatch(/^grant_/);

    // Dry-run test creates 0 runs and returns mapped inputs
    const dryRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj_1/triggers/${created.trigger.subscriptionId}/test`,
      headers: { 'x-test-auth': 'operator' },
      payload: {
        event: makeEvent(
          {
            id: 'evt_dry',
            type: 'github.workflow_run.completed',
            source: 'conn:gh',
            tenantId: 'tenant-1',
            projectId: 'proj_1',
            data: { head_sha: 'deadbeef' },
          },
          h.now(),
        ),
      },
    });
    expect(dryRes.statusCode).toBe(200);
    expect(dryRes.json()).toMatchObject({
      ok: true,
      matched: true,
      inputs: { sha: 'deadbeef' },
      runsCreated: 0,
    });
    expect(h.submitter.runs).toHaveLength(0);

    // Pause subscription
    const pauseRes = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/proj_1/triggers/${created.trigger.subscriptionId}`,
      headers: { 'x-test-auth': 'operator' },
      payload: { enabled: false, expectedRevision: 1 },
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json<{ trigger: TriggerSubscription }>().trigger.enabled).toBe(false);
    expect(pauseRes.json<{ trigger: TriggerSubscription }>().trigger.pausedAt).toBeDefined();

    // Deliver 3 matching events while paused (swept while paused -> reason: "paused")
    for (let i = 0; i < 3; i++) {
      h.advance(1_000);
      await h.rawInbox.ingestEvent({
        event: makeEvent(
          {
            id: `evt_paused_${i}`,
            type: 'github.workflow_run.completed',
            source: 'conn:gh',
            tenantId: 'tenant-1',
            projectId: 'proj_1',
            data: { head_sha: `sha_${i}` },
          },
          h.now(),
        ),
        dedupKey: `paused:${i}`,
      });
    }
    await h.dispatcher.tick();

    // Deliver 1 more event while paused that is NOT swept until after resume -> reason: "missed_while_paused"
    h.advance(1_000);
    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_paused_unswept',
          type: 'github.workflow_run.completed',
          source: 'conn:gh',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: { head_sha: 'sha_unswept' },
        },
        h.now(),
      ),
      dedupKey: 'paused:unswept',
    });

    // Resume subscription
    h.advance(5_000);
    const resumeRes = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/proj_1/triggers/${created.trigger.subscriptionId}`,
      headers: { 'x-test-auth': 'operator' },
      payload: { enabled: true, expectedRevision: 2 },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json<{ trigger: TriggerSubscription }>().trigger.resumedAt).toBeDefined();

    // Deliver 1 new event strictly after resume
    h.advance(1_000);
    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_after_resume',
          type: 'github.workflow_run.completed',
          source: 'conn:gh',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: { head_sha: 'sha_new' },
        },
        h.now(),
      ),
      dedupKey: 'after_resume',
    });

    await h.dispatcher.tick();

    const dlvs = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: created.trigger.subscriptionId,
    });
    const admitted = dlvs.filter((d) => d.status === 'admitted');
    const suppressed = dlvs.filter((d) => d.status === 'suppressed');
    expect(admitted).toHaveLength(1);
    expect(suppressed).toHaveLength(4);
    expect(suppressed.some((d) => d.reason === 'paused')).toBe(true);
    expect(suppressed.some((d) => d.reason === 'missed_while_paused')).toBe(true);
    expect(h.submitter.runs).toHaveLength(1);
    expect(h.submitter.runs[0]?.inputs).toEqual({ sha: 'sha_new' });
  });

  // case: S-446.2
  it('expires pending and retry deliveries with reason subscription_deleted on DELETE without affecting admitted runs', async () => {
    const h = await setupHarness();

    const sub = await h.subscriptions.create({
      subscriptionId: 'sub_del',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:build',
      grantId: 'grant_1',
    });

    const e1 = await h.rawInbox.ingestEvent({
      event: makeEvent(
        { id: 'evt_del_1', type: 'github.push', source: 'conn:gh', tenantId: 'tenant-1', projectId: 'proj_1' },
        h.now(),
      ),
      dedupKey: 'del:1',
    });
    const e2 = await h.rawInbox.ingestEvent({
      event: makeEvent(
        { id: 'evt_del_2', type: 'github.push', source: 'conn:gh', tenantId: 'tenant-1', projectId: 'proj_1' },
        h.now(),
      ),
      dedupKey: 'del:2',
    });
    const e3 = await h.rawInbox.ingestEvent({
      event: makeEvent(
        { id: 'evt_del_3', type: 'github.push', source: 'conn:gh', tenantId: 'tenant-1', projectId: 'proj_1' },
        h.now(),
      ),
      dedupKey: 'del:3',
    });

    const f1 = await h.rawInbox.fanoutEvent(acceptedEventId(e1), [sub], { now: h.now() });
    const f2 = await h.rawInbox.fanoutEvent(acceptedEventId(e2), [sub], { now: h.now() });
    const f3 = await h.rawInbox.fanoutEvent(acceptedEventId(e3), [sub], { now: h.now() });

    const admittedId = f1.created[0]!.deliveryId;
    const pendingId = f2.created[0]!.deliveryId;
    const retryId = f3.created[0]!.deliveryId;

    await h.rawInbox.markAdmitted(admittedId, 'run_already_active', h.now());
    await h.rawInbox.markFailed(retryId, { error: 'temp failure', retryable: true, now: h.now() });

    const delRes = await h.app.inject({
      method: 'DELETE',
      url: '/api/v1/projects/proj_1/triggers/sub_del',
      headers: { 'x-test-auth': 'operator' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json<{ expiredDeliveries: number }>().expiredDeliveries).toBe(2);

    const allDeliveries = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: 'sub_del',
    });
    const byId = new Map<string, DeliveryRecord>(allDeliveries.map((d) => [d.deliveryId, d]));
    expect(byId.get(admittedId)?.status).toBe('admitted');
    expect(byId.get(admittedId)?.runId).toBe('run_already_active');
    expect(byId.get(pendingId)?.status).toBe('expired');
    expect(byId.get(pendingId)?.reason).toBe('subscription_deleted');
    expect(byId.get(retryId)?.status).toBe('expired');
    expect(byId.get(retryId)?.reason).toBe('subscription_deleted');
  });

  // case: S-446.3
  // case: S-446.4
  it('enforces operator-confirmed YAML import with CAS revision checks, rejects untrusted branches, and blocks PAT/app/host mutations with 403', async () => {
    const h = await setupHarness({ securedMode: true });

    await h.grants.set('grant_existing', {
      grantId: 'grant_existing',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:run'],
    });
    const pausedSub = await h.subscriptions.create({
      subscriptionId: 'sub_paused_git',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: false,
      pausedAt: h.now() - 10_000,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_existing',
    });

    const importPayload = {
      sourceRef: 'master',
      triggers: [
        {
          subscriptionId: 'sub_paused_git',
          expectedRevision: pausedSub.revision,
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          enabled: true, // should NOT silently re-enable
          grantId: 'grant_existing',
          requestedPermissions: ['workflows:run', 'shell:exec'], // widens beyond grant_existing
        },
      ],
    };

    // Preview does not mutate DB
    const previewRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/import/preview',
      headers: { 'x-test-auth': 'operator' },
      payload: importPayload,
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json<{
      ok: boolean;
      items: Array<{ wouldReenablePaused: boolean; widensGrant: boolean }>;
    }>();
    expect(preview.items[0]?.wouldReenablePaused).toBe(true);
    expect(preview.items[0]?.widensGrant).toBe(true);
    expect((await h.subscriptions.getById('sub_paused_git'))?.enabled).toBe(false);

    // Stale CAS revision -> 409
    const staleRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/import/apply',
      headers: { 'x-test-auth': 'operator' },
      payload: {
        ...importPayload,
        triggers: [{ ...importPayload.triggers[0]!, expectedRevision: 999 }],
      },
    });
    expect(staleRes.statusCode).toBe(409);

    // Apply with current revision preserves paused state & does not widen grant without confirmation
    const applyRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/import/apply',
      headers: { 'x-test-auth': 'operator' },
      payload: importPayload,
    });
    expect(applyRes.statusCode).toBe(200);
    expect((await h.subscriptions.getById('sub_paused_git'))?.enabled).toBe(false);
    expect(h.grants.get('grant_existing')?.allowedPermissions).toEqual(['workflows:run']);

    // Untrusted PR branch rejected
    for (const badRef of ['refs/pull/42/merge', 'feature/untrusted-pr']) {
      const badPreview = await h.app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers/import/preview',
        headers: { 'x-test-auth': 'operator' },
        payload: { ...importPayload, sourceRef: badRef },
      });
      expect(badPreview.statusCode).toBe(403);
      expect(badPreview.json<{ error: { code: string } }>().error.code).toBe('KB_AUTH_FORBIDDEN');

      const badApply = await h.app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers/import/apply',
        headers: { 'x-test-auth': 'operator' },
        payload: { ...importPayload, sourceRef: badRef },
      });
      expect(badApply.statusCode).toBe(403);
    }

    // kbl_pat_*, kbl_app_*, host-runner rejected with 403 KB_AUTH_FORBIDDEN
    for (const principal of ['pat', 'app', 'host']) {
      const createDeny = await h.app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers',
        headers: { 'x-test-auth': principal },
        payload: {
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          grantId: 'grant_existing',
        },
      });
      expect(createDeny.statusCode).toBe(403);
      expect(createDeny.json<{ error: { code: string } }>().error.code).toBe('KB_AUTH_FORBIDDEN');

      const patchDeny = await h.app.inject({
        method: 'PATCH',
        url: '/api/v1/projects/proj_1/triggers/sub_paused_git',
        headers: { 'x-test-auth': principal },
        payload: { enabled: true },
      });
      expect(patchDeny.statusCode).toBe(403);

      const delDeny = await h.app.inject({
        method: 'DELETE',
        url: '/api/v1/projects/proj_1/triggers/sub_paused_git',
        headers: { 'x-test-auth': principal },
      });
      expect(delDeny.statusCode).toBe(403);

      const importDeny = await h.app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers/import/apply',
        headers: { 'x-test-auth': principal },
        payload: importPayload,
      });
      expect(importDeny.statusCode).toBe(403);
    }

    // FinOps narrow admission.pause allowed for automation principal, blocked for PAT/cross-project/resume
    const finopsPause = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/sub_paused_git/pause-admission',
      headers: { 'x-test-auth': 'finops' },
      payload: { pausedBy: 'finops' },
    });
    expect(finopsPause.statusCode).toBe(200);
    expect(finopsPause.json<{ trigger: TriggerSubscription }>().trigger.admissionPausedBy).toBe('finops');

    const finopsResumeDeny = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/sub_paused_git/pause-admission',
      headers: { 'x-test-auth': 'finops' },
      payload: { pausedBy: null },
    });
    expect(finopsResumeDeny.statusCode).toBe(403);

    const patPauseDeny = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/sub_paused_git/pause-admission',
      headers: { 'x-test-auth': 'pat' },
      payload: { pausedBy: 'finops' },
    });
    expect(patPauseDeny.statusCode).toBe(403);

    const crossProjDeny = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/sub_paused_git/pause-admission',
      headers: { 'x-test-auth': 'finopsOtherProj' },
      payload: { pausedBy: 'finops' },
    });
    expect(crossProjDeny.statusCode).toBe(403);

    const operatorResume = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers/sub_paused_git/pause-admission',
      headers: { 'x-test-auth': 'operator' },
      payload: { pausedBy: null },
    });
    expect(operatorResume.statusCode).toBe(200);
    expect(operatorResume.json<{ trigger: TriggerSubscription }>().trigger.admissionPausedBy).toBeNull();
  });

  // case: S-447.4
  it('restricts delivery replay to browser-session operator, writes audit log, and does not duplicate admitted sibling', async () => {
    const h = await setupHarness({ securedMode: true });

    const subSibling = await h.subscriptions.create({
      subscriptionId: 'sub_sibling',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.workflow_run.completed',
      workflowRef: 'workspace:notify',
      grantId: 'grant_1',
    });
    const subTarget = await h.subscriptions.create({
      subscriptionId: 'sub_target',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.workflow_run.completed',
      workflowRef: 'workspace:repair',
      grantId: 'grant_1',
    });

    const ingested = await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_shared',
          type: 'github.workflow_run.completed',
          source: 'conn:gh',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: { conclusion: 'failure' },
        },
        h.now(),
      ),
      dedupKey: 'shared:1',
    });

    const fanned = await h.rawInbox.fanoutEvent(acceptedEventId(ingested), [subSibling, subTarget], { now: h.now() });
    const siblingDlv = fanned.created.find((d) => d.subscriptionId === 'sub_sibling')!;
    const targetDlv = fanned.created.find((d) => d.subscriptionId === 'sub_target')!;

    await h.rawInbox.markAdmitted(siblingDlv.deliveryId, 'run_sibling_1', h.now());
    await h.rawInbox.markFailed(targetDlv.deliveryId, {
      error: 'permanent error',
      retryable: false,
      now: h.now(),
    });

    // Unauthorized replays: pat, app, host, viewer
    for (const principal of ['pat', 'app', 'host', 'viewer']) {
      const denyRes = await h.app.inject({
        method: 'POST',
        url: `/api/v1/projects/proj_1/deliveries/${targetDlv.deliveryId}/replay`,
        headers: { 'x-test-auth': principal },
      });
      expect(denyRes.statusCode).toBe(403);
      expect(denyRes.json<{ error: { code: string } }>().error.code).toBe('KB_AUTH_FORBIDDEN');
    }
    expect(h.auditEntries).toHaveLength(0);

    // Authorized operator replay
    const replayRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj_1/deliveries/${targetDlv.deliveryId}/replay`,
      headers: { 'x-test-auth': 'operator' },
    });
    expect(replayRes.statusCode).toBe(202);
    const replayed = replayRes.json<{ ok: boolean; delivery: DeliveryRecord }>().delivery;
    expect(replayed.replayedFromDeliveryId).toBe(targetDlv.deliveryId);
    expect(replayed.replayedBy).toBe('user_operator');
    expect(replayed.subscriptionId).toBe('sub_target');

    expect(h.auditEntries).toHaveLength(1);
    expect(h.auditEntries[0]).toMatchObject({
      tenantId: 'tenant-1',
      action: 'trigger.delivery.replay',
      actorId: 'user_operator',
      targetId: targetDlv.deliveryId,
      outcome: 'allow',
    });

    // Dispatcher admits ONLY the replayed target delivery; sibling stays untouched
    await h.dispatcher.tick();
    expect(h.submitter.runs).toHaveLength(1);
    expect(h.submitter.runs[0]?.subscriptionId).toBe('sub_target');

    const deliveriesRes = await h.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj_1/deliveries',
      headers: { 'x-test-auth': 'operator' },
    });
    expect(deliveriesRes.statusCode).toBe(200);
    const listed = deliveriesRes.json<{ deliveries: DeliveryRecord[] }>().deliveries;
    expect(listed.filter((d) => d.subscriptionId === 'sub_sibling')).toHaveLength(1);
    expect(listed.filter((d) => d.subscriptionId === 'sub_sibling')[0]?.runId).toBe('run_sibling_1');
  });

  // Wake-up hint & retryable submit error path
  it('dispatches via events.ingested wake-up hint and marks delivery retry on transient submitter error', async () => {
    const h = await setupHarness({ autoDispatch: true });
    h.dispatcher.start(60_000);

    await h.subscriptions.create({
      subscriptionId: 'sub_hint',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:build',
      grantId: 'grant_1',
    });

    h.submitter.failNext = new Error('workflow daemon unavailable');
    await h.rawInbox.ingestEvent({
      event: makeEvent(
        { id: 'evt_hint', type: 'github.push', source: 'conn:gh', tenantId: 'tenant-1', projectId: 'proj_1' },
        h.now(),
      ),
      dedupKey: 'hint:1',
    });

    // Allow microtasks from eventBus wake-up handler to settle
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });

    const dlvs = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: 'sub_hint',
    });
    expect(dlvs).toHaveLength(1);
    expect(dlvs[0]?.status).toBe('retry');
    expect(dlvs[0]?.lastError).toContain('workflow daemon unavailable');

    // Advance past backoff and tick -> admits cleanly
    h.advance(5_000);
    await h.dispatcher.tick();
    const after = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: 'sub_hint',
    });
    expect(after[0]?.status).toBe('admitted');
  });

  // case: S-447.1
  it('passes leaseOwner when settling deliveries and invokes onRunAdmitted best-effort after admission', async () => {
    const h = await setupHarness();
    const observedAdmitted: Array<{
      correlationId: string;
      tenantId: string;
      projectId: string;
      runId: string;
      workflowId: string;
      startedAt: string;
      triggerId: string;
    }> = [];
    const seenLeaseOwners: Array<string | undefined> = [];

    const fencedInbox: IEventInboxForTriggers = {
      ...h.eventInbox,
      async markAdmitted(deliveryId, runId, ts, leaseOwner) {
        seenLeaseOwners.push(leaseOwner);
        return h.eventInbox.markAdmitted(deliveryId, runId, ts, leaseOwner);
      },
    };

    const fencedDispatcher = new TriggerDispatcher({
      eventInbox: fencedInbox,
      subscriptions: h.subscriptions,
      submitAutomation: h.submitter,
      workerId: 'dispatcher-fenced-1',
      leaseMs: 30_000,
      now: h.now,
      onRunAdmitted: async (info) => {
        observedAdmitted.push(info);
        throw new Error('rollup transient write error');
      },
    });

    await h.subscriptions.create({
      subscriptionId: 'sub_rollup',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:deploy',
      grantId: 'grant_rollup',
    });

    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_rollup_1',
          type: 'github.push',
          source: 'conn:gh',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          correlationId: 'corr_xyz',
        },
        h.now(),
      ),
      dedupKey: 'rollup:1',
    });

    const tickResult = await fencedDispatcher.tick();
    expect(tickResult.admitted).toHaveLength(1);
    expect(tickResult.failed).toHaveLength(0);
    expect(seenLeaseOwners).toEqual(['dispatcher-fenced-1']);
    expect(observedAdmitted).toHaveLength(1);
    expect(observedAdmitted[0]).toMatchObject({
      correlationId: 'corr_xyz',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      workflowId: 'workspace:deploy',
      triggerId: 'sub_rollup',
    });

    const dlvs = await h.rawInbox.listDeliveries({
      projectId: 'proj_1',
      subscriptionId: 'sub_rollup',
    });
    expect(dlvs[0]?.status).toBe('admitted');
  });

  // case: S-440.8
  it('supports canonical bounded integer array paths in input rendering and rejects unsafe keys', async () => {
    const h = await setupHarness();
    await h.subscriptions.create({
      subscriptionId: 'sub_array_paths',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'workflow_run.completed',
      workflowRef: 'ci-failure-auto-fix',
      grantId: 'grant_array',
      inputMap: {
        prNumber: '{{event.data.workflow_run.pull_requests.0.number}}',
        emptySlot: '{{event.data.workflow_run.empty_prs.0.number}}',
        badLeadingZero: '{{event.data.workflow_run.pull_requests.01.number}}',
        badNegative: '{{event.data.workflow_run.pull_requests.-1.number}}',
        badLength: '{{event.data.workflow_run.pull_requests.length}}',
        badProto: '{{event.data.workflow_run.pull_requests.__proto__}}',
      },
    });

    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_arr_1',
          type: 'workflow_run.completed',
          source: 'conn:gh',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: {
            workflow_run: {
              pull_requests: [{ number: 42 }, { number: 99 }],
              empty_prs: [],
            },
          },
        },
        h.now(),
      ),
      dedupKey: 'arr:1',
    });

    const tick = await h.dispatcher.tick();
    expect(tick.admitted).toHaveLength(1);
    expect(h.submitter.runs).toHaveLength(1);
    expect(h.submitter.runs[0]?.inputs).toEqual({
      prNumber: 42,
      emptySlot: undefined,
      badLeadingZero: undefined,
      badNegative: undefined,
      badLength: undefined,
      badProto: undefined,
    });
  });

  // case: S-440.8
  it('falls back to subscription.inputs when inputMap is omitted', async () => {
    const h = await setupHarness();
    const subWithInputsOnly: TriggerSubscription = {
      subscriptionId: 'sub_inputs_fallback',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'workflow_run.completed',
      workflowRef: 'ci-failure-auto-fix',
      grantId: 'grant_inputs',
      inputs: {
        branch: '{{event.data.workflow_run.head_branch}}',
      },
    };
    const fallbackDispatcher = new TriggerDispatcher({
      eventInbox: h.eventInbox,
      subscriptions: {
        getById: async (id) => (id === subWithInputsOnly.subscriptionId ? subWithInputsOnly : null),
        list: async () => [subWithInputsOnly],
      },
      submitAutomation: h.submitter,
      workerId: 'dispatcher-inputs-fallback',
      leaseMs: 30_000,
      now: h.now,
    });

    await h.rawInbox.ingestEvent({
      event: makeEvent(
        {
          id: 'evt_inputs_1',
          type: 'workflow_run.completed',
          source: 'conn:gh',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          data: { workflow_run: { head_branch: 'kb/sample-pr' } },
        },
        h.now(),
      ),
      dedupKey: 'inputs:1',
    });

    const tick = await fallbackDispatcher.tick();
    expect(tick.admitted).toHaveLength(1);
    expect(h.submitter.runs[0]?.inputs).toEqual({ branch: 'kb/sample-pr' });
  });

  // case: S-440.8
  it('preserves existing AutomationGrant.shell allowlist on PATCH when derivedGrant omits shell', async () => {
    const h = await setupHarness();
    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      headers: { 'x-test-auth': 'operator' },
      payload: {
        subscriptionId: 'sub_shell_keep',
        source: 'conn:github',
        event: 'workflow_run.completed',
        workflowRef: 'ci-failure-auto-fix',
        derivedGrant: {
          allowedPluginIds: [],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
          shell: {
            runtime: 'sandbox',
            allow: ['node .kb/workflows/scripts/ci-auto-fix-diagnose.mjs'],
          },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdGrantId = createRes.json<{ trigger: { grantId: string } }>().trigger.grantId;
    expect(h.grants.get(createdGrantId)?.shell).toEqual({
      runtime: 'sandbox',
      allow: ['node .kb/workflows/scripts/ci-auto-fix-diagnose.mjs'],
    });

    const patchRes = await h.app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/proj_1/triggers/sub_shell_keep',
      headers: { 'x-test-auth': 'operator' },
      payload: {
        name: 'Updated CI auto-fix',
        derivedGrant: {
          allowedPluginIds: [],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(h.grants.get(createdGrantId)?.shell).toEqual({
      runtime: 'sandbox',
      allow: ['node .kb/workflows/scripts/ci-auto-fix-diagnose.mjs'],
    });
  });
});

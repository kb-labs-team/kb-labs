/**
 * Focused regression tests for gateway async-automation hardening:
 *   - V2-04: Duplicate POST .../triggers returns 409 before mutating grants & does not delete existing grants on rollback
 *   - V2-05: PATCH .../triggers/:id rolls back derivedGrant losslessly (including shell + configuredByUserId) on conflict/error
 *   - P2-1: Fail-closed replay audit ordering (audit written BEFORE replayDelivery; compensating entry on failure)
 *   - P0-5: TriggerDispatcher invokes onEventReconciled once per event even with 0 matching subscriptions
 *   - P0-5: POST /api/v1/internal/events/query internal-secret auth in secured and local modes
 */

import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { platform } from '@kb-labs/core-runtime';
import { InMemoryRateLimitBackend, ResourceBroker } from '@kb-labs/core-resource-broker';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { AutomationGrantsStore } from '@kb-labs/gateway-auth';
import {
  GatewayConfigSchema,
  INTERNAL_SECRET_HEADER,
  type AuthContext,
  type PlatformEvent,
} from '@kb-labs/gateway-contracts';
import {
  EventInboxStore,
  SubscriptionStore,
  WaitForwardStore,
} from '@kb-labs/gateway-core';
import {
  TriggerDispatcher,
  type TriggerSubscription,
} from '../triggers/dispatcher.js';
import {
  registerTriggerRoutes,
  type AutomationGrantSummary,
  type IAutomationGrantUpserter,
  type ISubscriptionStore,
  type RestoreAutomationGrantSnapshot,
  type TriggerAuditEntry,
  type UpsertAutomationGrantParams,
} from '../triggers/routes.js';
import { createServer } from '../server.js';

function makeOperatorAuth(tenantId = 'tenant-1'): AuthContext {
  return {
    type: 'user',
    source: 'browser-session',
    assurance: 'browser-operator',
    userId: 'user_operator',
    namespaceId: tenantId,
    tier: 'pro',
    permissions: [
      PERMISSIONS.WORKFLOWS_READ,
      PERMISSIONS.WORKFLOWS_WRITE,
      PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
    ],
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
      const deleted = await store.delete(id);
      return deleted ? store.getById(id, { includeDeleted: true }) : null;
    },
  };
}

function makeGrantAdapter(store: AutomationGrantsStore) {
  const upsertSpy = vi.fn(async (input: UpsertAutomationGrantParams): Promise<AutomationGrantSummary> => {
    const rec = await store.upsertGrant(input);
    return {
      grantId: rec.grantId,
      projectId: rec.projectId,
      automationId: rec.automationId,
      trigger: rec.trigger,
      allowedPluginIds: rec.allowedPluginIds,
      allowedPermissions: rec.allowedPermissions,
      ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
      configuredByUserId: rec.configuredByUserId,
      revision: rec.revision,
    };
  });
  const getSpy = vi.fn(async (tenantId: string, grantId: string): Promise<AutomationGrantSummary | null> => {
    const rec = await store.getGrant(tenantId, grantId);
    if (!rec) {
      return null;
    }
    return {
      grantId: rec.grantId,
      projectId: rec.projectId,
      automationId: rec.automationId,
      trigger: rec.trigger,
      allowedPluginIds: rec.allowedPluginIds,
      allowedPermissions: rec.allowedPermissions,
      ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
      configuredByUserId: rec.configuredByUserId,
      revision: rec.revision,
    };
  });
  const createOnlySpy = vi.fn(
    async (input: UpsertAutomationGrantParams): Promise<AutomationGrantSummary> => {
      const rec = await store.createGrantOnly(input);
      return {
        grantId: rec.grantId,
        projectId: rec.projectId,
        automationId: rec.automationId,
        trigger: rec.trigger,
        allowedPluginIds: rec.allowedPluginIds,
        allowedPermissions: rec.allowedPermissions,
        ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
        configuredByUserId: rec.configuredByUserId,
        revision: rec.revision,
      };
    },
  );
  const updateIfRevSpy = vi.fn(
    async (
      tenantId: string,
      grantId: string,
      expectedRevision: number,
      input: UpsertAutomationGrantParams,
    ): Promise<AutomationGrantSummary | null> => {
      const rec = await store.updateGrantIfRevision(tenantId, grantId, expectedRevision, input);
      if (!rec) {
        return null;
      }
      return {
        grantId: rec.grantId,
        projectId: rec.projectId,
        automationId: rec.automationId,
        trigger: rec.trigger,
        allowedPluginIds: rec.allowedPluginIds,
        allowedPermissions: rec.allowedPermissions,
        ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
        configuredByUserId: rec.configuredByUserId,
        revision: rec.revision,
      };
    },
  );
  const deleteSpy = vi.fn(async (tenantId: string, grantId: string) => store.deleteGrant(tenantId, grantId));
  const adapter: IAutomationGrantUpserter = {
    upsertGrant: upsertSpy,
    createGrantOnly: createOnlySpy,
    updateGrantIfRevision: updateIfRevSpy,
    getGrant: getSpy,
    deleteGrant: deleteSpy,
  };
  return { adapter, upsertSpy, createOnlySpy, updateIfRevSpy, getSpy, deleteSpy };
}

function makeEvent(overrides: Partial<PlatformEvent> = {}): PlatformEvent {
  return {
    id: overrides.id ?? 'evt_1',
    type: overrides.type ?? 'ci.completed',
    source: overrides.source ?? 'conn:gh',
    occurredAt: overrides.occurredAt ?? '2026-12-26T00:00:00.000Z',
    tenantId: overrides.tenantId ?? 'tenant-1',
    projectId: overrides.projectId ?? 'proj_1',
    correlationId: overrides.correlationId,
    subject: overrides.subject,
    data: overrides.data ?? { ok: true },
  };
}

describe('Gateway async-automation hardening', () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  // case: S-446.2
  it('V2-04: rejects duplicate POST /triggers with 409 before upserting grant and preserves existing grants on create failure', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });
    const grants = makeGrantAdapter(grantStore);

    await subStore.create({
      subscriptionId: 'sub_dup',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_dup',
    });
    await grantStore.upsertGrant({
      grantId: 'grant_dup',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_dup',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      configuredByUserId: 'orig_owner',
    });

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: grants.adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    // 1. Duplicate subscriptionId returns 409 BEFORE touching grant store
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_dup',
        grantId: 'grant_dup',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['evil'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(grants.upsertSpy).not.toHaveBeenCalled();
    expect(grants.deleteSpy).not.toHaveBeenCalled();
    expect((await grantStore.getGrant('tenant-1', 'grant_dup'))?.allowedPermissions).toEqual([
      PERMISSIONS.WORKFLOWS_READ,
    ]);

    // 2a. Reusing another trigger's grantId with derivedGrant returns 409 and never mutates/deletes it
    const crossGrantRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_new_with_existing_grant',
        grantId: 'grant_dup',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['ops'],
          allowedPermissions: ['workflows:read'],
        },
      },
    });
    expect(crossGrantRes.statusCode).toBe(409);
    expect(grants.deleteSpy).not.toHaveBeenCalled();
    expect(await grantStore.getGrant('tenant-1', 'grant_dup')).not.toBeNull();

    // 2b. POST with derivedGrant for an existing automationId/grantId fails with 409 via createGrantOnly
    // without calling upsertGrant or deleteGrant
    await grantStore.upsertGrant({
      grantId: 'grant_existing_same_sub',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_new_with_existing_grant',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      configuredByUserId: 'orig_owner',
    });
    const origCreate = subscriptions.create;
    subscriptions.create = async () => {
      throw new Error('simulated create failure');
    };
    const failExistingRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_new_with_existing_grant',
        grantId: 'grant_existing_same_sub',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['evil'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
      },
    });
    expect(failExistingRes.statusCode).toBe(409);
    expect(grants.upsertSpy).not.toHaveBeenCalled();
    expect(grants.deleteSpy).not.toHaveBeenCalled();
    expect(await grantStore.getGrant('tenant-1', 'grant_existing_same_sub')).toMatchObject({
      allowedPluginIds: ['ops'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      revision: 1,
    });

    // 3. When subscriptions.create fails after creating a BRAND NEW grant, roll it back via deleteGrant
    const failNewRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_brand_new_fail',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['ops'],
          allowedPermissions: ['workflows:read'],
        },
      },
    });
    expect(failNewRes.statusCode).toBe(500);
    expect(grants.deleteSpy).toHaveBeenCalledTimes(1);
    subscriptions.create = origCreate;
  });

  // case: S-446.2
  it('V2-05: PATCH /triggers/:id restores previous grant losslessly (shell + configuredByUserId) on concurrent conflict', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });
    const grants = makeGrantAdapter(grantStore);

    await grantStore.upsertGrant({
      grantId: 'grant_orig',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_patch',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'user_original_admin',
    });
    const sub = await subStore.create({
      subscriptionId: 'sub_patch',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_orig',
    });

    // Force a concurrent revision bump right before subscriptions.update executes
    const origUpdate = subscriptions.update;
    subscriptions.update = async (id, patch, opts) => {
      await subStore.update(id, { description: 'concurrent edit' }, { expectedRevision: 1 });
      return origUpdate(id, patch, opts);
    };

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: grants.adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/proj_1/triggers/sub_patch',
      payload: {
        expectedRevision: sub.revision,
        derivedGrant: {
          allowedPluginIds: ['ops', 'other'],
          allowedPermissions: ['workflows:read', 'workflows:write'],
          shell: { allow: ['npm test'], runtime: 'sandbox' },
        },
      },
    });
    expect(patchRes.statusCode).toBe(409);

    const restored = await grantStore.getGrant('tenant-1', 'grant_orig');
    expect(restored).toMatchObject({
      grantId: 'grant_orig',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'user_original_admin',
    });
  });

  // case: S-447.4
  it('P2-1: enforces fail-closed replay audit ordering and writes compensating entry when replayDelivery fails', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });

    const sub = await subStore.create({
      subscriptionId: 'sub_replay',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'ci.completed',
      workflowRef: 'workspace:ci',
      grantId: 'grant_1',
    });
    const ingested = await eventInbox.ingestEvent({
      event: makeEvent({ id: 'evt_replay_audit' }),
      dedupKey: 'audit:1',
    });
    if (ingested.status !== 'accepted') {
      throw new Error('Expected accepted event');
    }
    const fanned = await eventInbox.fanoutEvent(ingested.eventId, [sub], { now });
    const dlvId = fanned.created[0]!.deliveryId;
    await eventInbox.markFailed(dlvId, { error: 'boom', retryable: false, now });

    const auditEntries: TriggerAuditEntry[] = [];
    let failAudit = true;
    let failReplay = false;
    const replaySpy = vi.fn(async (id: string, actorId: string, ts?: number) => {
      if (failReplay) {
        throw new Error('replay storage failure');
      }
      return eventInbox.replayDelivery(id, actorId, ts);
    });

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox: {
        getEvent: (id) => eventInbox.getEvent(id),
        sweep: (input) => eventInbox.sweep(input),
        markAdmitted: (id, runId, ts, owner) => eventInbox.markAdmitted(id, runId, ts, owner),
        markSuppressed: (id, reason, ts, owner) => eventInbox.markSuppressed(id, reason, ts, owner),
        markFailed: (id, input) => eventInbox.markFailed(id, input),
        listDeliveries: (filter) => eventInbox.listDeliveries(filter),
        replayDelivery: replaySpy,
      },
      auditLog: {
        append: async (entry) => {
          if (failAudit) {
            throw new Error('audit store unavailable');
          }
          auditEntries.push(entry);
        },
      },
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    // 1. Audit failure prevents replayDelivery from being called (fail-closed)
    const auditFailRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj_1/deliveries/${dlvId}/replay`,
    });
    expect(auditFailRes.statusCode).toBe(500);
    expect(replaySpy).not.toHaveBeenCalled();
    expect(await eventInbox.listDeliveries({ eventId: ingested.eventId })).toHaveLength(1);

    // 2. replayDelivery failure after audit writes compensating deny entry and returns 409
    failAudit = false;
    failReplay = true;
    const replayFailRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj_1/deliveries/${dlvId}/replay`,
    });
    expect(replayFailRes.statusCode).toBe(409);
    expect(auditEntries).toHaveLength(2);
    expect(auditEntries[0]).toMatchObject({
      action: 'trigger.delivery.replay',
      targetId: dlvId,
      outcome: 'allow',
    });
    expect(auditEntries[1]).toMatchObject({
      action: 'trigger.delivery.replay',
      targetId: dlvId,
      outcome: 'deny',
      details: expect.objectContaining({ compensating: true }),
    });
  });

  // case: S-447.5
  it('P0-5: TriggerDispatcher calls onEventReconciled even when zero subscriptions match and ignores forwarding errors', async () => {
    const docs = createInMemoryDocumentDatabase();
    const eventInbox = new EventInboxStore({ docs });
    const reconciled: Array<{ eventId: string; type: string; correlationId?: string }> = [];

    const dispatcher = new TriggerDispatcher({
      eventInbox,
      subscriptions: {
        getById: async (): Promise<TriggerSubscription | null> => null,
        list: async () => [],
      },
      submitAutomation: async () => ({ status: 'admitted', runId: 'run_unused' }),
      workerId: 'dispatcher-reconcile-test',
      logger: new NoOpLogger(),
      onEventReconciled: async (event, eventId) => {
        reconciled.push({
          eventId,
          type: event.type,
          correlationId: event.correlationId,
        });
        throw new Error('workflow wait-deliver unavailable');
      },
    });

    const ingested = await eventInbox.ingestEvent({
      event: makeEvent({
        id: 'evt_no_sub',
        type: 'deploy.approved',
        correlationId: 'deploy-42',
      }),
      dedupKey: 'wait:1',
    });
    if (ingested.status !== 'accepted') {
      throw new Error('Expected accepted event');
    }

    const tick1 = await dispatcher.tick();
    expect(tick1.reconciledEventIds).toEqual([ingested.eventId]);
    expect(reconciled).toEqual([
      { eventId: ingested.eventId, type: 'deploy.approved', correlationId: 'deploy-42' },
    ]);

    // Second tick does not re-emit the already-reconciled event
    const tick2 = await dispatcher.tick();
    expect(tick2.reconciledEventIds).toEqual([]);
    expect(reconciled).toHaveLength(1);
  });

  // case: S-447.5
  it('P0-5: POST /api/v1/internal/events/query enforces internal secret and returns matching recent events', async () => {
    const docs = createInMemoryDocumentDatabase();
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const hasBrokerSpy = vi.spyOn(platform, 'hasResourceBroker', 'get').mockReturnValue(true);
    const brokerSpy = vi.spyOn(platform, 'resourceBroker', 'get').mockReturnValue(broker);
    const docDbSpy = vi.spyOn(platform, 'documentDatabase', 'get').mockReturnValue(docs);

    try {
      const inbox = new EventInboxStore({ docs });
      const ingested = await inbox.ingestEvent({
        event: makeEvent({
          id: 'evt_internal_q',
          type: 'approval.granted',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          correlationId: 'req-99',
          data: { approver: 'alice' },
        }),
        dedupKey: 'internal-q:1',
      });
      if (ingested.status !== 'accepted') {
        throw new Error('Expected accepted event');
      }

      const secret = ['test', 'internal', 'value'].join('-');
      app = await createServer(
        GatewayConfigSchema.parse({
          port: 4098,
          upstreams: {},
          staticTokens: {},
          pressure: { enabled: false },
        }),
        new InMemoryCache(),
        new NoOpLogger(),
        { secret: 'test-jwt-secret-at-least-32-chars-long!' },
        undefined,
        mockServiceTransport({
          call: async () => ({ ok: true, statusCode: 200, payload: null }),
          stream: async () => {
            throw new Error('not used');
          },
          resolveProjectService: async () => undefined,
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        secret,
      );
      await app.ready();

      const missingSecret = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/events/query',
        payload: { eventType: 'approval.granted', correlationKey: 'req-99' },
      });
      expect(missingSecret.statusCode).toBe(401);

      const wrongSecret = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/events/query',
        headers: { [INTERNAL_SECRET_HEADER]: 'wrong-secret' },
        payload: { eventType: 'approval.granted', correlationKey: 'req-99' },
      });
      expect(wrongSecret.statusCode).toBe(403);

      const okRes = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/events/query',
        headers: { [INTERNAL_SECRET_HEADER]: secret },
        payload: {
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          eventType: 'approval.granted',
          correlationKey: 'req-99',
        },
      });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json<{ ok: boolean; events: Array<{ eventId: string; payload?: Record<string, unknown> }> }>();
      expect(body.ok).toBe(true);
      expect(body.events).toHaveLength(1);
      expect(body.events[0]?.eventId).toBe(ingested.eventId);
      expect(body.events[0]?.payload).toEqual({ approver: 'alice' });
    } finally {
      hasBrokerSpy.mockRestore();
      brokerSpy.mockRestore();
      docDbSpy.mockRestore();
    }
  });

  // case: S-447.5
  it('P0-5-B: routes projectless webhooks strictly to projects with matching active (tenantId, source) in both live forwarding and pre-arrival query', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const hasBrokerSpy = vi.spyOn(platform, 'hasResourceBroker', 'get').mockReturnValue(true);
    const brokerSpy = vi.spyOn(platform, 'resourceBroker', 'get').mockReturnValue(broker);
    const docDbSpy = vi.spyOn(platform, 'documentDatabase', 'get').mockReturnValue(docs);

    const capturedDispatchers: TriggerDispatcher[] = [];
    const startSpy = vi
      .spyOn(TriggerDispatcher.prototype, 'start')
      .mockImplementation(function (this: TriggerDispatcher) {
        capturedDispatchers.push(this);
      });

    const delivered: Array<{ projectId: string; eventId: string; eventType: string }> = [];
    const mockDaemon: Server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/v1/events/wait-deliver' && req.method === 'POST') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            projectId: string;
            eventId: string;
            eventType: string;
          };
          delivered.push({
            projectId: parsed.projectId,
            eventId: parsed.eventId,
            eventType: parsed.eventType,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    try {
      await new Promise<void>((resolve) => {
        mockDaemon.listen(0, '127.0.0.1', resolve);
      });
      const { port } = mockDaemon.address() as AddressInfo;

      const subStore = new SubscriptionStore({ docs, now: () => now });
      await subStore.create({
        subscriptionId: 'sub_proj_a',
        tenantId: 'tenant-1',
        projectId: 'proj_a',
        enabled: true,
        source: 'conn:gh-a',
        event: 'github.workflow_run.completed',
        workflowRef: 'workspace:ci-a',
        grantId: 'grant_a',
      });
      await subStore.create({
        subscriptionId: 'sub_proj_b',
        tenantId: 'tenant-1',
        projectId: 'proj_b',
        enabled: true,
        source: 'conn:gh-b',
        event: 'github.workflow_run.completed',
        workflowRef: 'workspace:ci-b',
        grantId: 'grant_b',
      });

      const inbox = new EventInboxStore({ docs, now: () => now });
      const ingested = await inbox.ingestEvent({
        event: {
          id: 'evt_projectless_gh_a',
          type: 'github.workflow_run.completed',
          source: 'conn:gh-a',
          occurredAt: new Date(now).toISOString(),
          tenantId: 'tenant-1',
          correlationId: 'gh-run-777',
          data: { conclusion: 'success' },
        },
        dedupKey: 'gh:projectless:777',
      });
      if (ingested.status !== 'accepted') {
        throw new Error('Expected accepted event');
      }

      const secret = ['test', 'internal', 'p05b'].join('-');
      app = await createServer(
        GatewayConfigSchema.parse({
          port: 4097,
          upstreams: {},
          staticTokens: {},
          pressure: { enabled: false },
        }),
        new InMemoryCache(),
        new NoOpLogger(),
        { secret: 'test-jwt-secret-at-least-32-chars-long!' },
        undefined,
        mockServiceTransport({
          call: async () => ({ ok: true, statusCode: 200, payload: null }),
          stream: async () => {
            throw new Error('not used');
          },
          resolveProjectService: async () => ({
            baseUrl: `http://127.0.0.1:${port}`,
            headers: {},
          }),
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        secret,
        { docs, now: () => now },
      );
      await app.ready();
      const capturedDispatcher = capturedDispatchers[0];
      expect(capturedDispatcher).toBeDefined();

      // 1. Live forwarding delivers ONLY to Project A (NOT Project B)
      await capturedDispatcher!.tick();
      expect(delivered).toEqual([
        {
          projectId: 'proj_a',
          eventId: ingested.eventId,
          eventType: 'github.workflow_run.completed',
        },
      ]);

      // 2. Pre-arrival query returns the event for Project A...
      const projARes = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/events/query',
        headers: { [INTERNAL_SECRET_HEADER]: secret },
        payload: {
          tenantId: 'tenant-1',
          projectId: 'proj_a',
          eventType: 'github.workflow_run.completed',
          correlationKey: 'gh-run-777',
        },
      });
      expect(projARes.statusCode).toBe(200);
      expect(projARes.json<{ ok: boolean; events: Array<{ eventId: string; projectId: string }> }>().events).toEqual([
        expect.objectContaining({
          eventId: ingested.eventId,
          projectId: 'proj_a',
        }),
      ]);

      // 3. ...and returns EMPTY for unrelated Project B
      const projBRes = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/events/query',
        headers: { [INTERNAL_SECRET_HEADER]: secret },
        payload: {
          tenantId: 'tenant-1',
          projectId: 'proj_b',
          eventType: 'github.workflow_run.completed',
          correlationKey: 'gh-run-777',
        },
      });
      expect(projBRes.statusCode).toBe(200);
      expect(projBRes.json<{ ok: boolean; events: unknown[] }>().events).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => {
        mockDaemon.close(() => {
          resolve();
        });
      });
      startSpy.mockRestore();
      hasBrokerSpy.mockRestore();
      brokerSpy.mockRestore();
      docDbSpy.mockRestore();
    }
  });

  // case: S-447.5
  it('P0-5-C: persists durable wait_forward_obligations when workflow daemon is down and delivers on subsequent sweep when back up', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const hasBrokerSpy = vi.spyOn(platform, 'hasResourceBroker', 'get').mockReturnValue(true);
    const brokerSpy = vi.spyOn(platform, 'resourceBroker', 'get').mockReturnValue(broker);
    const docDbSpy = vi.spyOn(platform, 'documentDatabase', 'get').mockReturnValue(docs);

    const capturedDispatchers: TriggerDispatcher[] = [];
    const startSpy = vi
      .spyOn(TriggerDispatcher.prototype, 'start')
      .mockImplementation(function (this: TriggerDispatcher) {
        capturedDispatchers.push(this);
      });

    let daemonUp = false;
    const delivered: Array<{
      projectId: string;
      eventId: string;
      correlationKey: string;
      receivedAtMs?: number;
    }> = [];
    const mockDaemon: Server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/v1/events/wait-deliver' && req.method === 'POST') {
          if (!daemonUp) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'starting' }));
            return;
          }
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            projectId: string;
            eventId: string;
            correlationKey: string;
            receivedAtMs?: number;
          };
          delivered.push({
            projectId: parsed.projectId,
            eventId: parsed.eventId,
            correlationKey: parsed.correlationKey,
            receivedAtMs: parsed.receivedAtMs,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    try {
      await new Promise<void>((resolve) => {
        mockDaemon.listen(0, '127.0.0.1', resolve);
      });
      const { port } = mockDaemon.address() as AddressInfo;

      const originalReceivedAtMs = now;
      const inbox = new EventInboxStore({ docs, now: () => now });
      const waitStore = new WaitForwardStore({ docs, now: () => now });
      const ingested = await inbox.ingestEvent({
        event: makeEvent({
          id: 'evt_wait_retry',
          type: 'deploy.approved',
          tenantId: 'tenant-1',
          projectId: 'proj_retry',
          correlationId: 'deploy-retry-1',
          data: { approver: 'bob' },
        }),
        dedupKey: 'wait-retry:1',
      });
      if (ingested.status !== 'accepted') {
        throw new Error('Expected accepted event');
      }

      const secret = ['test', 'internal', 'p05c'].join('-');
      app = await createServer(
        GatewayConfigSchema.parse({
          port: 4096,
          upstreams: {},
          staticTokens: {},
          pressure: { enabled: false },
        }),
        new InMemoryCache(),
        new NoOpLogger(),
        { secret: 'test-jwt-secret-at-least-32-chars-long!' },
        undefined,
        mockServiceTransport({
          call: async () => ({ ok: true, statusCode: 200, payload: null }),
          stream: async () => {
            throw new Error('not used');
          },
          resolveProjectService: async () => ({
            baseUrl: `http://127.0.0.1:${port}`,
            headers: {},
          }),
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        secret,
        { docs, now: () => now },
      );
      await app.ready();
      const capturedDispatcher = capturedDispatchers[0];
      expect(capturedDispatcher).toBeDefined();

      // Advance clock before first sweep so sweep ts !== originalReceivedAtMs
      now += 500;

      // Tick 1: daemon returns 503 -> durable pending obligation persisted with original receivedAtMs & backoff
      await capturedDispatcher!.tick();
      expect(delivered).toHaveLength(0);
      const afterFail = await waitStore.list({ eventId: ingested.eventId });
      expect(afterFail).toHaveLength(1);
      expect(afterFail[0]).toMatchObject({
        status: 'pending',
        attempts: 1,
        projectId: 'proj_retry',
        correlationKey: 'deploy-retry-1',
        receivedAtMs: originalReceivedAtMs,
      });
      expect(afterFail[0]!.lastError).toContain('503');

      // Advance clock past backoff & bring daemon back up -> Tick 2 delivers obligation with original receivedAtMs
      daemonUp = true;
      now += 2_000;
      await capturedDispatcher!.tick();
      expect(delivered).toEqual([
        {
          projectId: 'proj_retry',
          eventId: ingested.eventId,
          correlationKey: 'deploy-retry-1',
          receivedAtMs: originalReceivedAtMs,
        },
      ]);
      const afterSuccess = await waitStore.list({ eventId: ingested.eventId });
      expect(afterSuccess).toHaveLength(1);
      expect(afterSuccess[0]?.status).toBe('delivered');

      // Tick 3: already delivered, never re-sent
      now += 10_000;
      await capturedDispatcher!.tick();
      expect(delivered).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => {
        mockDaemon.close(() => {
          resolve();
        });
      });
      startSpy.mockRestore();
      hasBrokerSpy.mockRestore();
      brokerSpy.mockRestore();
      docDbSpy.mockRestore();
    }
  });

  // case: S-446.2
  it('V3-03: concurrent POST /triggers without grantId generate distinct grantIds and roll back strictly via deleteGrantIfRevision', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });

    const generatedGrantIds: string[] = [];
    const deleteIfRevSpy = vi.fn(
      async (tenantId: string, grantId: string, expectedRevision: number) =>
        grantStore.deleteGrantIfRevision(tenantId, grantId, expectedRevision),
    );
    const deleteUncondSpy = vi.fn(async (tenantId: string, grantId: string) =>
      grantStore.deleteGrant(tenantId, grantId),
    );

    const adapter: IAutomationGrantUpserter = {
      upsertGrant: async (input) => {
        if (input.grantId) {
          generatedGrantIds.push(input.grantId);
        }
        const rec = await grantStore.upsertGrant(input);
        return {
          grantId: rec.grantId,
          projectId: rec.projectId,
          automationId: rec.automationId,
          trigger: rec.trigger,
          allowedPluginIds: rec.allowedPluginIds,
          allowedPermissions: rec.allowedPermissions,
          ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
          configuredByUserId: rec.configuredByUserId,
          revision: rec.revision,
        };
      },
      createGrantOnly: async (input) => {
        if (input.grantId) {
          generatedGrantIds.push(input.grantId);
        }
        const rec = await grantStore.createGrantOnly(input);
        return {
          grantId: rec.grantId,
          projectId: rec.projectId,
          automationId: rec.automationId,
          trigger: rec.trigger,
          allowedPluginIds: rec.allowedPluginIds,
          allowedPermissions: rec.allowedPermissions,
          ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
          configuredByUserId: rec.configuredByUserId,
          revision: rec.revision,
        };
      },
      getGrant: async (tenantId, grantId) => {
        const rec = await grantStore.getGrant(tenantId, grantId);
        if (!rec) {
          return null;
        }
        return {
          grantId: rec.grantId,
          projectId: rec.projectId,
          automationId: rec.automationId,
          trigger: rec.trigger,
          allowedPluginIds: rec.allowedPluginIds,
          allowedPermissions: rec.allowedPermissions,
          ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
          configuredByUserId: rec.configuredByUserId,
          revision: rec.revision,
        };
      },
      deleteGrant: deleteUncondSpy,
      deleteGrantIfRevision: deleteIfRevSpy,
    };

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    // 1. Two concurrent POSTs for the same subscriptionId without grantId both pass getById,
    // generate distinct grantIds, and never delete the winning request's grant.
    let getByIdBarrierCount = 0;
    let releaseGetByIdBarrier!: () => void;
    const getByIdBarrier = new Promise<void>((resolve) => {
      releaseGetByIdBarrier = resolve;
    });
    const origGetById = subscriptions.getById;
    subscriptions.getById = async (id) => {
      const result = await origGetById(id);
      if (id === 'sub_concurrent_post') {
        getByIdBarrierCount += 1;
        if (getByIdBarrierCount >= 2) {
          releaseGetByIdBarrier();
        } else {
          await getByIdBarrier;
        }
      }
      return result;
    };

    const [res1, res2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers',
        payload: {
          subscriptionId: 'sub_concurrent_post',
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          derivedGrant: {
            allowedPluginIds: ['ops'],
            allowedPermissions: ['workflows:read'],
          },
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers',
        payload: {
          subscriptionId: 'sub_concurrent_post',
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          derivedGrant: {
            allowedPluginIds: ['ops'],
            allowedPermissions: ['workflows:read'],
          },
        },
      }),
    ]);
    subscriptions.getById = origGetById;

    const statuses = [res1.statusCode, res2.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    expect(generatedGrantIds).toHaveLength(2);
    expect(new Set(generatedGrantIds).size).toBe(2);
    expect(deleteUncondSpy).not.toHaveBeenCalled();

    const winningSub = await subStore.getById('sub_concurrent_post');
    expect(winningSub).not.toBeNull();
    expect(await grantStore.getGrant('tenant-1', winningSub!.grantId)).not.toBeNull();

    // 2. When subscriptions.create fails after creating a new grant, rollback uses deleteGrantIfRevision
    // and leaves the grant intact if a concurrent writer bumped its revision first.
    const origCreate = subscriptions.create;
    subscriptions.create = async (input) => {
      await grantStore.upsertGrant({
        grantId: input.grantId,
        tenantId: 'tenant-1',
        projectId: 'proj_1',
        automationId: input.subscriptionId ?? 'sub_rev_race',
        trigger: 'event',
        allowedPluginIds: ['winner'],
        allowedPermissions: ['workflows:write'],
        configuredByUserId: 'concurrent_winner',
      });
      throw new Error('simulated create failure after concurrent grant bump');
    };
    const failRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_rev_race',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['ops'],
          allowedPermissions: ['workflows:read'],
        },
      },
    });
    subscriptions.create = origCreate;

    expect(failRes.statusCode).toBe(500);
    expect(deleteUncondSpy).not.toHaveBeenCalled();
    expect(deleteIfRevSpy).toHaveBeenCalledTimes(1);
    expect(deleteIfRevSpy.mock.calls[0]?.[2]).toBe(1);
    const preserved = await grantStore.findByAutomation('tenant-1', 'proj_1', 'sub_rev_race', 'event');
    expect(preserved).toMatchObject({
      allowedPluginIds: ['winner'],
      allowedPermissions: ['workflows:write'],
      revision: 2,
    });
  });

  // case: S-446.2
  it('V3-04: PATCH /triggers/:id uses restoreGrantIfRevision and never overwrites a concurrent winning grant update', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });

    await grantStore.upsertGrant({
      grantId: 'grant_patch_race',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_patch_race',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'orig_admin',
    });
    const sub = await subStore.create({
      subscriptionId: 'sub_patch_race',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_patch_race',
    });

    const restoreSpy = vi.fn(
      async (
        tenantId: string,
        grantId: string,
        expectedRevision: number,
        snapshot: RestoreAutomationGrantSnapshot,
      ) => grantStore.restoreGrantIfRevision(tenantId, grantId, expectedRevision, snapshot),
    );
    const upsertSpy = vi.fn(async (input: UpsertAutomationGrantParams) => {
      const rec = await grantStore.upsertGrant(input);
      return {
        grantId: rec.grantId,
        projectId: rec.projectId,
        automationId: rec.automationId,
        trigger: rec.trigger,
        allowedPluginIds: rec.allowedPluginIds,
        allowedPermissions: rec.allowedPermissions,
        ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
        configuredByUserId: rec.configuredByUserId,
        revision: rec.revision,
      };
    });

    // Simulate a winning concurrent PATCH that updates both the grant and the subscription revision
    // right before the losing PATCH executes subscriptions.update().
    const origUpdate = subscriptions.update;
    subscriptions.update = async (id, patch, opts) => {
      await grantStore.upsertGrant({
        grantId: 'grant_patch_race',
        tenantId: 'tenant-1',
        projectId: 'proj_1',
        automationId: 'sub_patch_race',
        trigger: 'event',
        allowedPluginIds: ['ops', 'security'],
        allowedPermissions: ['workflows:read', 'workflows:write'],
        shell: { allow: ['ls'], runtime: 'sandbox' },
        configuredByUserId: 'winning_admin',
      });
      await subStore.update(id, { description: 'winning patch' }, { expectedRevision: 1 });
      return origUpdate(id, patch, opts);
    };

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: {
        upsertGrant: upsertSpy,
        getGrant: async (tenantId, grantId) => {
          const rec = await grantStore.getGrant(tenantId, grantId);
          if (!rec) {
            return null;
          }
          return {
            grantId: rec.grantId,
            projectId: rec.projectId,
            automationId: rec.automationId,
            trigger: rec.trigger,
            allowedPluginIds: rec.allowedPluginIds,
            allowedPermissions: rec.allowedPermissions,
            ...(rec.shell !== undefined ? { shell: rec.shell } : {}),
            configuredByUserId: rec.configuredByUserId,
            revision: rec.revision,
          };
        },
        restoreGrantIfRevision: restoreSpy,
      },
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/proj_1/triggers/sub_patch_race',
      payload: {
        expectedRevision: sub.revision,
        derivedGrant: {
          allowedPluginIds: ['stale'],
          allowedPermissions: ['workflows:read'],
        },
      },
    });
    expect(patchRes.statusCode).toBe(409);
    // Only the initial grant update called upsertGrant; rollback used restoreGrantIfRevision strictly.
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy.mock.calls[0]?.[2]).toBe(2);

    // The winning concurrent grant update is completely preserved (NOT reverted to orig_admin).
    const finalGrant = await grantStore.getGrant('tenant-1', 'grant_patch_race');
    expect(finalGrant).toMatchObject({
      grantId: 'grant_patch_race',
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:read', 'workflows:write'],
      shell: { allow: ['ls'], runtime: 'sandbox' },
      configuredByUserId: 'winning_admin',
      revision: 3,
    });
  });

  // case: S-447.5
  it('P0-5-C (Astra v4): persists wait_forward_obligations before inbox reconciliation completes and survives crash before HTTP push', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const hasBrokerSpy = vi.spyOn(platform, 'hasResourceBroker', 'get').mockReturnValue(true);
    const brokerSpy = vi.spyOn(platform, 'resourceBroker', 'get').mockReturnValue(broker);
    const docDbSpy = vi.spyOn(platform, 'documentDatabase', 'get').mockReturnValue(docs);

    const capturedDispatchers: TriggerDispatcher[] = [];
    const startSpy = vi
      .spyOn(TriggerDispatcher.prototype, 'start')
      .mockImplementation(function (this: TriggerDispatcher) {
        capturedDispatchers.push(this);
      });

    const delivered: Array<{ projectId: string; eventId: string; correlationKey: string }> = [];
    const mockDaemon: Server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/v1/events/wait-deliver' && req.method === 'POST') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            projectId: string;
            eventId: string;
            correlationKey: string;
          };
          delivered.push({
            projectId: parsed.projectId,
            eventId: parsed.eventId,
            correlationKey: parsed.correlationKey,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const origEnqueue = WaitForwardStore.prototype.enqueue;
    let failEnqueueOnce = true;
    const enqueueSpy = vi
      .spyOn(WaitForwardStore.prototype, 'enqueue')
      .mockImplementation(async function (this: WaitForwardStore, input) {
        if (failEnqueueOnce) {
          failEnqueueOnce = false;
          throw new Error('simulated crash during beforeMarkReconciled');
        }
        return origEnqueue.call(this, input);
      });

    try {
      await new Promise<void>((resolve) => {
        mockDaemon.listen(0, '127.0.0.1', resolve);
      });
      const { port } = mockDaemon.address() as AddressInfo;

      const inbox = new EventInboxStore({ docs, now: () => now });
      const ingested = await inbox.ingestEvent({
        event: makeEvent({
          id: 'evt_before_reconcile_crash',
          type: 'deploy.approved',
          tenantId: 'tenant-1',
          projectId: 'proj_crash',
          correlationId: 'req-ignored',
          data: { correlationKey: 'biz-crash-1' },
        }),
        dedupKey: 'before-reconcile:1',
      });
      if (ingested.status !== 'accepted') {
        throw new Error('Expected accepted event');
      }

      const secret = ['test', 'internal', 'p05c-v4'].join('-');
      app = await createServer(
        GatewayConfigSchema.parse({
          port: 4095,
          upstreams: {},
          staticTokens: {},
          pressure: { enabled: false },
        }),
        new InMemoryCache(),
        new NoOpLogger(),
        { secret: 'test-jwt-secret-at-least-32-chars-long!' },
        undefined,
        mockServiceTransport({
          call: async () => ({ ok: true, statusCode: 200, payload: null }),
          stream: async () => {
            throw new Error('not used');
          },
          resolveProjectService: async () => ({
            baseUrl: `http://127.0.0.1:${port}`,
            headers: {},
          }),
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        secret,
        { docs, now: () => now },
      );
      await app.ready();
      const capturedDispatcher = capturedDispatchers[0];
      expect(capturedDispatcher).toBeDefined();

      // 1. First tick fails inside beforeMarkReconciled -> inbox MUST stay 'pending' (never silently lost!)
      await expect(capturedDispatcher!.tick()).rejects.toThrow(
        'simulated crash during beforeMarkReconciled',
      );
      const freshInbox = new EventInboxStore({ docs, now: () => now });
      const freshWaitStore = new WaitForwardStore({ docs, now: () => now });
      expect((await freshInbox.getEvent(ingested.eventId))?.fanoutState).toBe('pending');
      expect(await freshWaitStore.list({ eventId: ingested.eventId })).toHaveLength(0);
      expect(delivered).toHaveLength(0);

      // 2. Next tick retries cleanly, persists obligation before marking complete, and delivers!
      await capturedDispatcher!.tick();
      expect((await freshInbox.getEvent(ingested.eventId))?.fanoutState).toBe('complete');
      expect(delivered).toEqual([
        {
          projectId: 'proj_crash',
          eventId: ingested.eventId,
          correlationKey: 'biz-crash-1',
        },
      ]);
      const obligations = await freshWaitStore.list({ eventId: ingested.eventId });
      expect(obligations).toHaveLength(1);
      expect(obligations[0]?.status).toBe('delivered');
    } finally {
      enqueueSpy.mockRestore();
      await new Promise<void>((resolve) => {
        mockDaemon.close(() => {
          resolve();
        });
      });
      startSpy.mockRestore();
      hasBrokerSpy.mockRestore();
      brokerSpy.mockRestore();
      docDbSpy.mockRestore();
    }
  });

  // case: S-446.2
  it('V3-03 (Astra v4): concurrent POST /triggers without grantId uses createGrantOnly so loser gets 409 without mutating winning grant rev 1', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });
    const grants = makeGrantAdapter(grantStore);

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: grants.adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    // Synchronize two concurrent POSTs past subscriptions.getById so both race on grant creation
    let barrierCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const origGetById = subscriptions.getById;
    subscriptions.getById = async (id) => {
      const result = await origGetById(id);
      if (id === 'sub_v303_insert_only') {
        barrierCount += 1;
        if (barrierCount >= 2) {
          releaseBarrier();
        } else {
          await barrier;
        }
      }
      return result;
    };

    const [resA, resB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers',
        payload: {
          subscriptionId: 'sub_v303_insert_only',
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          derivedGrant: {
            allowedPluginIds: ['plugin-a'],
            allowedPermissions: ['workflows:read'],
          },
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers',
        payload: {
          subscriptionId: 'sub_v303_insert_only',
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          derivedGrant: {
            allowedPluginIds: ['plugin-b'],
            allowedPermissions: ['workflows:write'],
          },
        },
      }),
    ]);
    subscriptions.getById = origGetById;

    const statuses = [resA.statusCode, resB.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    expect(grants.createOnlySpy).toHaveBeenCalledTimes(2);
    expect(grants.upsertSpy).not.toHaveBeenCalled();

    const winnerRes = resA.statusCode === 201 ? resA : resB;
    const winnerBody = winnerRes.json<{ ok: boolean; trigger: { grantId: string }; grant: { allowedPluginIds: string[]; revision: number } }>();
    const storedGrant = await grantStore.getGrant('tenant-1', winnerBody.trigger.grantId);
    // Winning grant stayed strictly at rev 1 with its own permissions (never mutated by loser!)
    expect(storedGrant).toMatchObject({
      grantId: winnerBody.trigger.grantId,
      revision: 1,
      allowedPluginIds: winnerBody.grant.allowedPluginIds,
    });
  });

  // case: S-446.2
  it('V3-04 (Astra v4): stale PATCH /triggers/:id is rejected with 409 via updateGrantIfRevision BEFORE touching subscription or winning rev 2 grant', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });
    const grants = makeGrantAdapter(grantStore);

    await grantStore.createGrantOnly({
      grantId: 'grant_v304_fenced',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_v304_fenced',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'orig_admin',
    });
    const sub = await subStore.create({
      subscriptionId: 'sub_v304_fenced',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_v304_fenced',
    });

    // Simulate Winning PATCH committing rev 2 right AFTER Losing PATCH reads previousGrant (rev 1)
    const origGetGrant = grants.adapter.getGrant!;
    let injectedConcurrentWin = false;
    grants.adapter.getGrant = async (tenantId, grantId) => {
      const snapshot = await origGetGrant(tenantId, grantId);
      if (!injectedConcurrentWin && grantId === 'grant_v304_fenced') {
        injectedConcurrentWin = true;
        await grantStore.updateGrantIfRevision(tenantId, grantId, 1, {
          grantId,
          tenantId,
          projectId: 'proj_1',
          automationId: 'sub_v304_fenced',
          trigger: 'event',
          allowedPluginIds: ['ops', 'security'],
          allowedPermissions: ['workflows:read', 'workflows:write'],
          shell: { allow: ['git status'], runtime: 'sandbox' },
          configuredByUserId: 'winning_admin',
        });
        await subStore.update('sub_v304_fenced', { description: 'winning patch' }, { expectedRevision: 1 });
      }
      return snapshot;
    };

    const subUpdateSpy = vi.spyOn(subscriptions, 'update');

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: grants.adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    const stalePatchRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/proj_1/triggers/sub_v304_fenced',
      payload: {
        expectedRevision: sub.revision,
        derivedGrant: {
          allowedPluginIds: ['stale'],
          allowedPermissions: ['workflows:read'],
        },
      },
    });
    expect(stalePatchRes.statusCode).toBe(409);
    // updateGrantIfRevision rejected stale rev 1 BEFORE touching subscription or calling upsertGrant
    expect(grants.updateIfRevSpy).toHaveBeenCalledTimes(1);
    expect(grants.updateIfRevSpy.mock.calls[0]?.[2]).toBe(1);
    expect(grants.upsertSpy).not.toHaveBeenCalled();
    expect(subUpdateSpy).not.toHaveBeenCalled();

    // Winning rev 2 grant remains completely intact (still rev 2, never overwritten!)
    const finalGrant = await grantStore.getGrant('tenant-1', 'grant_v304_fenced');
    expect(finalGrant).toMatchObject({
      grantId: 'grant_v304_fenced',
      revision: 2,
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:read', 'workflows:write'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'winning_admin',
    });
  });

  // case: S-446.2
  it('V3-03 (Astra v5): explicit-ID POST /triggers with derivedGrant always uses createGrantOnly and fails closed when unavailable', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });
    const grants = makeGrantAdapter(grantStore);

    await grantStore.createGrantOnly({
      grantId: 'grant_explicit_existing',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_explicit_conflict',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      configuredByUserId: 'orig_owner',
    });

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: grants.adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    // 1. Explicit grantId collides with existing grant -> 409 via createGrantOnly, never upsertGrant
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_explicit_conflict',
        grantId: 'grant_explicit_existing',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['evil'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(grants.createOnlySpy).toHaveBeenCalledTimes(1);
    expect(grants.upsertSpy).not.toHaveBeenCalled();
    expect(await grantStore.getGrant('tenant-1', 'grant_explicit_existing')).toMatchObject({
      allowedPluginIds: ['ops'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      configuredByUserId: 'orig_owner',
      revision: 1,
    });

    // 2. Fresh explicit grantId succeeds via createGrantOnly (still never calls upsertGrant)
    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj_1/triggers',
      payload: {
        subscriptionId: 'sub_explicit_fresh',
        grantId: 'grant_explicit_fresh',
        source: 'conn:gh',
        event: 'github.push',
        workflowRef: 'workspace:ci',
        derivedGrant: {
          allowedPluginIds: ['ops'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
        },
      },
    });
    expect(createdRes.statusCode).toBe(201);
    expect(grants.createOnlySpy).toHaveBeenCalledTimes(2);
    expect(grants.upsertSpy).not.toHaveBeenCalled();

    // 3. When createGrantOnly is unavailable, POST with derivedGrant fails closed (501) without calling upsertGrant
    const failClosedApp = Fastify({ logger: false });
    failClosedApp.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    const upsertOnlySpy = vi.fn(grants.upsertSpy);
    registerTriggerRoutes(failClosedApp, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: {
        upsertGrant: upsertOnlySpy,
        getGrant: grants.getSpy,
      },
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await failClosedApp.ready();
    try {
      const unavailableRes = await failClosedApp.inject({
        method: 'POST',
        url: '/api/v1/projects/proj_1/triggers',
        payload: {
          subscriptionId: 'sub_no_create_only',
          grantId: 'grant_no_create_only',
          source: 'conn:gh',
          event: 'github.push',
          workflowRef: 'workspace:ci',
          derivedGrant: {
            allowedPluginIds: ['ops'],
            allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
          },
        },
      });
      expect(unavailableRes.statusCode).toBe(501);
      expect(upsertOnlySpy).not.toHaveBeenCalled();
    } finally {
      await failClosedApp.close();
    }
  });

  // case: S-446.2
  it('V3-04 (Astra v5): PATCH /triggers/:id with missing grant snapshot uses createGrantOnly, returns 409 on race, and fails closed without createGrantOnly', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const subStore = new SubscriptionStore({ docs, now: () => now });
    const subscriptions = makeSubscriptionAdapter(subStore);
    const eventInbox = new EventInboxStore({ docs, now: () => now });
    const grantStore = new AutomationGrantsStore(docs, { now: () => now });
    const grants = makeGrantAdapter(grantStore);

    const sub = await subStore.create({
      subscriptionId: 'sub_missing_snapshot',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_missing_snapshot',
    });

    // Simulate concurrent request creating the grant right after PATCH observes previousGrant === null
    const origGetGrant = grants.adapter.getGrant!;
    let injectedConcurrentCreate = false;
    grants.adapter.getGrant = async (tenantId, grantId) => {
      const snapshot = await origGetGrant(tenantId, grantId);
      if (!injectedConcurrentCreate && grantId === 'grant_missing_snapshot') {
        injectedConcurrentCreate = true;
        await grantStore.createGrantOnly({
          grantId,
          tenantId,
          projectId: 'proj_1',
          automationId: 'sub_missing_snapshot',
          trigger: 'event',
          allowedPluginIds: ['winner'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
          configuredByUserId: 'concurrent_creator',
        });
      }
      return snapshot;
    };

    const subUpdateSpy = vi.spyOn(subscriptions, 'update');

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    registerTriggerRoutes(app, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: grants.adapter,
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await app.ready();

    // 1. Concurrent create wins -> losing PATCH gets 409 via createGrantOnly, never calls upsertGrant or updates subscription
    const raceRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/proj_1/triggers/sub_missing_snapshot',
      payload: {
        expectedRevision: sub.revision,
        derivedGrant: {
          allowedPluginIds: ['loser'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
        },
      },
    });
    expect(raceRes.statusCode).toBe(409);
    expect(grants.createOnlySpy).toHaveBeenCalledTimes(1);
    expect(grants.upsertSpy).not.toHaveBeenCalled();
    expect(subUpdateSpy).not.toHaveBeenCalled();
    expect(await grantStore.getGrant('tenant-1', 'grant_missing_snapshot')).toMatchObject({
      allowedPluginIds: ['winner'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      configuredByUserId: 'concurrent_creator',
      revision: 1,
    });

    // 2. Non-racing missing snapshot inserts cleanly at rev 1 via createGrantOnly (never upsertGrant)
    const subFresh = await subStore.create({
      subscriptionId: 'sub_missing_fresh',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_missing_fresh',
    });
    const insertRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/proj_1/triggers/sub_missing_fresh',
      payload: {
        expectedRevision: subFresh.revision,
        derivedGrant: {
          allowedPluginIds: ['ops'],
          allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
        },
      },
    });
    expect(insertRes.statusCode).toBe(200);
    expect(grants.createOnlySpy).toHaveBeenCalledTimes(2);
    expect(grants.upsertSpy).not.toHaveBeenCalled();
    expect(await grantStore.getGrant('tenant-1', 'grant_missing_fresh')).toMatchObject({
      allowedPluginIds: ['ops'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      revision: 1,
    });

    // 3. When previousGrant is null and createGrantOnly is unavailable, PATCH fails closed (501) without calling upsertGrant
    const subNoCap = await subStore.create({
      subscriptionId: 'sub_missing_no_cap',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      enabled: true,
      source: 'conn:gh',
      event: 'github.push',
      workflowRef: 'workspace:ci',
      grantId: 'grant_missing_no_cap',
    });
    const failClosedApp = Fastify({ logger: false });
    failClosedApp.addHook('onRequest', async (request) => {
      request.authContext = makeOperatorAuth();
    });
    const upsertOnlySpy = vi.fn(grants.upsertSpy);
    registerTriggerRoutes(failClosedApp, {
      subscriptions,
      subscriptionStore: subStore,
      eventInbox,
      automationGrants: {
        upsertGrant: upsertOnlySpy,
        getGrant: origGetGrant,
      },
      securedMode: true,
      logger: new NoOpLogger(),
      now: () => now,
    });
    await failClosedApp.ready();
    try {
      const unavailableRes = await failClosedApp.inject({
        method: 'PATCH',
        url: '/api/v1/projects/proj_1/triggers/sub_missing_no_cap',
        payload: {
          expectedRevision: subNoCap.revision,
          derivedGrant: {
            allowedPluginIds: ['ops'],
            allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
          },
        },
      });
      expect(unavailableRes.statusCode).toBe(501);
      expect(upsertOnlySpy).not.toHaveBeenCalled();
    } finally {
      await failClosedApp.close();
    }
  });
});

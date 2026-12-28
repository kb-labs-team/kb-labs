/**
 * Integration tests for Plugin Domain Events Catalog, Governed Publishing,
 * Multi-Project/Multi-Tenant Isolation, Schema Diff Gate, Source Lifecycle,
 * Fan-Out Isolation, Replay, and Trusted Lineage Loop Protection:
 *   S-461.1, .3, .4, .5, .6, .7, .9
 *   S-464.1, .2, .3, .4, .5, .6, .7
 *   S-442.7, .8
 *   S-463.1, .2, .3, .11
 *
 * Uses file-backed temp SQLite (`createSqliteDocumentDatabase`), real Fastify
 * `app.inject()`, real `EventInboxStore`, real `SubscriptionStore`, real
 * `TriggerLoopGuard`, real `TriggerDispatcher`, real `PlatformAppsStore`, and
 * real `NoOpLogger` (zero mocks for stores/dispatcher/HTTP).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import { PlatformAppsStore } from '@kb-labs/gateway-auth';
import type { AuthContext, EventLineage } from '@kb-labs/gateway-contracts';
import {
  computeEventSchemaDigest,
  EventInboxStore,
  SubscriptionStore,
  TriggerLoopGuard,
} from '@kb-labs/gateway-core';
import type { ProjectEventManifest } from '../events/catalog.js';
import { registerEventEmitRoutes } from '../events/routes.js';
import { TriggerDispatcher, type SubmitAutomationInput } from '../triggers/dispatcher.js';
import { registerTriggerRoutes } from '../triggers/routes.js';

const RELEASE_V1_SCHEMA = {
  type: 'object',
  required: ['releaseId', 'environment', 'status'],
  additionalProperties: false,
  properties: {
    releaseId: { type: 'string', minLength: 1 },
    environment: { type: 'string', enum: ['staging', 'prod'] },
    status: { type: 'string', enum: ['ok', 'rolled_back', 'failed'] },
    secretNote: { type: 'string' },
    meta: {
      type: 'object',
      properties: {
        actor: { type: 'string' },
      },
    },
  },
} as const;

const DETAIL_SCHEMA = {
  type: 'object',
  required: ['releaseId', 'step'],
  properties: {
    releaseId: { type: 'string' },
    step: { type: 'string' },
  },
} as const;

function makeReleaseManifest(): ProjectEventManifest {
  return {
    id: '@kb-labs/release',
    displayName: 'Release Manager',
    version: '1.0.0',
    permissions: {
      platform: {
        events: {
          publish: ['release.*'],
        },
      },
    },
    locales: {
      en: {
        'events.release.rolled_back.title': 'Release Rolled Back',
        'events.release.rolled_back.desc': 'Emitted when a release is rolled back.',
        'events.release.step.title': 'Release Step Detail',
        'variants.prod': 'Production rollback',
      },
      ru: {
        'events.release.rolled_back.title': 'Откат релиза',
        'events.release.rolled_back.desc': 'Событие при откате релиза.',
        'events.release.step.title': 'Шаг релиза',
        'variants.prod': 'Откат в проде',
      },
    },
    exports: {
      events: [
        {
          type: 'release.step_completed',
          version: 1,
          schema: DETAIL_SCHEMA,
          titleKey: 'events.release.step.title',
          granularity: 'detail',
        },
        {
          type: 'release.rolled_back',
          version: 1,
          schema: RELEASE_V1_SCHEMA,
          titleKey: 'events.release.rolled_back.title',
          descriptionKey: 'events.release.rolled_back.desc',
          granularity: 'primary',
          sample: { releaseId: 'rel_1', environment: 'prod', status: 'rolled_back' },
          sampleVariants: {
            prod: {
              labelKey: 'variants.prod',
              data: { releaseId: 'rel_prod_1', environment: 'prod', status: 'rolled_back' },
            },
          },
          correlationKey: '/releaseId',
          idempotencyFields: ['/releaseId', '/environment'],
        },
        // Invalid declarations that MUST NEVER appear in catalog:
        {
          type: 'marketplace.fake_publish',
          version: 1,
          schema: { type: 'object', properties: {} },
          titleKey: 'bad.reserved',
        },
        {
          type: 'ops.stolen',
          version: 1,
          schema: { type: 'object', properties: {} },
          titleKey: 'bad.foreign',
        },
      ],
    },
  };
}

function makeLegacyBoolManifest(): ProjectEventManifest {
  return {
    id: '@acme/legacy',
    displayName: 'Legacy Plugin',
    permissions: {
      platform: {
        events: true,
      },
    },
    exports: {
      events: [
        {
          type: 'acme.legacy.ping',
          version: 1,
          schema: { type: 'object', properties: {} },
          titleKey: 'events.ping',
        },
      ],
    },
  };
}

function operatorAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    type: 'user',
    source: 'browser-session',
    userId: 'user-op-1',
    namespaceId: overrides.namespaceId ?? 'tenant-a',
    projectId: overrides.projectId,
    tier: 'pro',
    permissions: [PERMISSIONS.WORKFLOWS_WRITE, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE],
    ...overrides,
  };
}

describe('Plugin Domain Events integration (SQLite + Fastify)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHarness(options?: {
    manifestsByProject?: Record<string, readonly ProjectEventManifest[]>;
    resolveLineage?: () => EventLineage | undefined;
  }) {
    let currentTime = Date.UTC(2026, 11, 28, 1, 0, 0);
    const now = () => currentTime;
    const tempDir = await mkdtemp(join(tmpdir(), 'kb-pde-int-'));
    const dbPath = join(tempDir, 'gateway.sqlite');
    const docs = createSqliteDocumentDatabase({ filename: dbPath, ttlSweepIntervalMs: 0 });
    const logger = new NoOpLogger();
    const eventBus = new InMemoryEventBus();
    const platformApps = new PlatformAppsStore(docs, now);
    const eventInboxStore = new EventInboxStore({ docs, eventBus, now });
    const subscriptionStore = new SubscriptionStore({ docs, now });
    const loopGuard = new TriggerLoopGuard({ docs, now });

    const manifestsByProject = options?.manifestsByProject ?? {
      'proj-a': [makeReleaseManifest(), makeLegacyBoolManifest()],
      'proj-b': [makeReleaseManifest()],
    };
    const projectEventManifests = (projectId: string) => manifestsByProject[projectId] ?? [];

    let currentAuth: AuthContext | undefined;
    const app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      if (currentAuth) {
        request.authContext = currentAuth;
      }
    });

    registerEventEmitRoutes(app, {
      eventInboxStore,
      platformApps,
      projectEventManifests,
      resolveExecutionLineage: options?.resolveLineage,
      securedMode: true,
      now,
      logger,
    });

    registerTriggerRoutes(app, {
      subscriptions: {
        create: (input) => subscriptionStore.create(input),
        getById: (id) => subscriptionStore.getById(id),
        list: async (filter) => {
          if (filter?.tenantId && filter?.projectId) {
            return subscriptionStore.listByProject(filter.tenantId, filter.projectId, {
              includeDeleted: filter.includeDeleted,
            });
          }
          return [];
        },
        update: async (id, patch, opts) => {
          const expectedRevision =
            opts?.expectedRevision ?? (await subscriptionStore.getById(id))?.revision ?? 1;
          return subscriptionStore.update(id, patch, { expectedRevision });
        },
        softDelete: async (id) => {
          const deleted = await subscriptionStore.delete(id);
          return deleted ? subscriptionStore.getById(id) : null;
        },
      },
      subscriptionStore,
      eventInbox: eventInboxStore,
      projectEventManifests,
      automationGrants: {
        async upsertGrant(input) {
          return {
            grantId: input.grantId ?? 'grant-default',
            allowedPluginIds: input.allowedPluginIds,
            allowedPermissions: input.allowedPermissions,
          };
        },
        async getGrant(_tenantId, grantId) {
          return {
            grantId,
            allowedPluginIds: ['@kb-labs/release'],
            allowedPermissions: ['workflows:run', 'notify:send'],
          };
        },
      },
      securedMode: true,
      now,
      logger,
    });

    await app.ready();

    cleanups.push(async () => {
      await app.close();
      await docs.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    return {
      app,
      docs,
      eventBus,
      platformApps,
      eventInboxStore,
      subscriptionStore,
      loopGuard,
      logger,
      now,
      advanceMs: (ms: number) => {
        currentTime += ms;
      },
      setAuth: (auth: AuthContext | undefined) => {
        currentAuth = auth;
      },
    };
  }

  // case: S-461.1
  it('returns validated, localized project event catalog with primary sorted before detail and zero online workers', async () => {
    const h = await setupHarness();
    h.setAuth(operatorAuth({ projectId: 'proj-a' }));

    const enRes = await h.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-a/event-catalog?locale=en',
    });
    expect(enRes.statusCode).toBe(200);
    const enBody = enRes.json() as {
      ok: true;
      data: { entries: Array<Record<string, unknown>>; revision: number };
    };
    expect(enBody.ok).toBe(true);
    expect(typeof enBody.data.revision).toBe('number');
    expect(enBody.data.entries.map((e) => e.type)).toEqual([
      'release.rolled_back',
      'release.step_completed',
    ]);
    expect(enBody.data.entries[0]).toMatchObject({
      source: 'plugin:@kb-labs/release',
      producer: 'Release Manager',
      granularity: 'primary',
      title: 'Release Rolled Back',
      description: 'Emitted when a release is rolled back.',
      schemaDigest: computeEventSchemaDigest(RELEASE_V1_SCHEMA),
      availability: 'installed',
    });

    // Russian localization
    const ruRes = await h.app.inject({
      method: 'GET',
      url: '/api/v1/projects/proj-a/event-catalog?locale=ru',
    });
    expect(ruRes.statusCode).toBe(200);
    const ruBody = ruRes.json() as {
      ok: true;
      data: { entries: Array<{ type: string; title: string; sampleVariants?: Record<string, { labelKey: string }> }> };
    };
    expect(ruBody.data.entries[0]?.title).toBe('Откат релиза');
    expect(ruBody.data.entries[0]?.sampleVariants?.prod?.labelKey).toBe('Откат в проде');
  });

  // case: S-461.3, S-461.4, S-461.5, S-461.6
  it('enforces governed publishing, strict schema validation without payload leaks, authorization, and idempotency conflicts', async () => {
    const trustedLineage: EventLineage = {
      correlationId: 'corr-trusted',
      rootEventId: 'evt-root-trusted',
      causationDepth: 1,
      originatingSubscriptionId: 'sub-upstream',
      subscriptionPath: ['sub-upstream'],
    };
    const h = await setupHarness({
      resolveLineage: () => trustedLineage,
    });
    h.setAuth(operatorAuth({ projectId: 'proj-a' }));

    // Valid publish — ignores client-supplied tenantId, projectId, source, lineage
    const acceptRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-001',
        tenantId: 'tenant-spoofed',
        projectId: 'proj-spoofed',
        source: 'plugin:@evil/spoof',
        lineage: { correlationId: 'fake', rootEventId: 'fake', causationDepth: 0, subscriptionPath: [] },
        data: {
          releaseId: 'rel_101',
          environment: 'prod',
          status: 'rolled_back',
        },
      },
    });
    expect(acceptRes.statusCode).toBe(202);
    const acceptBody = acceptRes.json() as { status: string; eventId: string; schemaDigest: string };
    expect(acceptBody.status).toBe('accepted');

    const stored = await h.eventInboxStore.getEvent(acceptBody.eventId);
    expect(stored?.event.tenantId).toBe('tenant-a');
    expect(stored?.event.projectId).toBe('proj-a');
    expect(stored?.event.source).toBe('plugin:@kb-labs/release');
    expect(stored?.event.producerIdentity).toBe('plugin:@kb-labs/release');
    expect(stored?.event.schemaVersion).toBe(1);
    expect(stored?.event.schemaDigest).toBe(computeEventSchemaDigest(RELEASE_V1_SCHEMA));
    expect(stored?.event.lineage).toEqual(trustedLineage);

    // Same requestKey + identical payload (different key order) => 200 duplicate with original eventId
    const dupRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-001',
        data: {
          status: 'rolled_back',
          environment: 'prod',
          releaseId: 'rel_101',
        },
      },
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toMatchObject({ status: 'duplicate', eventId: acceptBody.eventId });

    // Same requestKey + mutated payload => 409 conflict without overwriting
    const conflictRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-001',
        data: {
          releaseId: 'rel_101',
          environment: 'staging',
          status: 'ok',
        },
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json()).toMatchObject({
      status: 'conflict',
      existingEventId: acceptBody.eventId,
      reason: 'payload_digest_mismatch',
    });
    const stillOriginal = await h.eventInboxStore.getEvent(acceptBody.eventId);
    expect(stillOriginal?.event.data).toEqual({
      releaseId: 'rel_101',
      environment: 'prod',
      status: 'rolled_back',
    });

    // Invalid payload (sensitive value MUST NOT leak in response body) => 400
    const badRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-bad',
        data: {
          releaseId: 'rel_bad',
          environment: 'prod',
          status: 'invalid_status',
          secretNote: 'SUPER_SECRET_TOKEN_XYZ',
        },
      },
    });
    expect(badRes.statusCode).toBe(400);
    expect(badRes.body).not.toContain('SUPER_SECRET_TOKEN_XYZ');

    // Oversized payload (> 64 KiB) => 413
    const hugeRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-huge',
        data: {
          releaseId: 'rel_huge',
          environment: 'prod',
          status: 'ok',
          secretNote: 'x'.repeat(70_000),
        },
      },
    });
    expect(hugeRes.statusCode).toBe(413);

    // Overly deep payload (> 16) => 400
    let deep: Record<string, unknown> = { leaf: 'v' };
    for (let i = 0; i < 18; i += 1) {
      deep = { nested: deep };
    }
    const deepRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-deep',
        data: deep,
      },
    });
    expect(deepRes.statusCode).toBe(400);

    // Unauthorized: reserved namespace, foreign namespace, legacy boolean permission, uninstalled plugin
    const reservedRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: { pluginId: '@kb-labs/release', type: 'marketplace.fake_publish', version: 1, requestKey: 'k1', data: {} },
    });
    expect(reservedRes.statusCode).toBe(403);

    const foreignRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: { pluginId: '@kb-labs/release', type: 'ops.stolen', version: 1, requestKey: 'k2', data: {} },
    });
    expect(foreignRes.statusCode).toBe(403);

    const legacyRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: { pluginId: '@acme/legacy', type: 'acme.legacy.ping', version: 1, requestKey: 'k3', data: {} },
    });
    expect(legacyRes.statusCode).toBe(403);

    const uninstalledRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: { pluginId: '@acme/missing', type: 'acme.missing.evt', version: 1, requestKey: 'k4', data: {} },
    });
    expect(uninstalledRes.statusCode).toBe(403);
  });

  // case: S-461.7, S-461.9
  it('supports dry-run schema validation and dependent-triggers lookup', async () => {
    const h = await setupHarness();
    h.setAuth(operatorAuth({ projectId: 'proj-a' }));

    const sub = await h.subscriptionStore.create({
      subscriptionId: 'sub-rel-dry',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      name: 'Notify on prod rollback',
      source: 'plugin:@kb-labs/release',
      event: 'release.rolled_back',
      match: { environment: 'prod' },
      workflowRef: 'workflows/alert.yml@master',
      grantId: 'grant-1',
      inputMap: {
        release: '{{data.releaseId}}',
        env: '{{data.environment}}',
      },
      eventContract: {
        version: 1,
        schemaDigest: computeEventSchemaDigest(RELEASE_V1_SCHEMA),
        producerIdentity: 'plugin:@kb-labs/release',
      },
      producerIdentity: 'plugin:@kb-labs/release',
    });

    const dryOk = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-a/triggers/${sub.subscriptionId}/test`,
      payload: {
        payload: { releaseId: 'rel_42', environment: 'prod', status: 'rolled_back' },
      },
    });
    expect(dryOk.statusCode).toBe(200);
    expect(dryOk.json()).toMatchObject({
      ok: true,
      dryRun: true,
      schemaValid: true,
      matched: true,
      renderedInputs: { release: 'rel_42', env: 'prod' },
      requiredPermissions: ['workflows:run', 'notify:send'],
      runsCreated: 0,
    });

    const dryBad = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-a/triggers/${sub.subscriptionId}/test`,
      payload: {
        payload: { releaseId: 'rel_42', environment: 'prod' },
      },
    });
    expect(dryBad.statusCode).toBe(200);
    expect(dryBad.json()).toMatchObject({
      ok: true,
      schemaValid: false,
      runsCreated: 0,
    });

    const depRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/projects/proj-a/plugins/${encodeURIComponent('@kb-labs/release')}/dependent-triggers`,
    });
    expect(depRes.statusCode).toBe(200);
    expect(depRes.json()).toMatchObject({
      ok: true,
      data: {
        pluginId: '@kb-labs/release',
        count: 1,
        triggers: [
          expect.objectContaining({
            subscriptionId: 'sub-rel-dry',
            event: 'release.rolled_back',
            enabled: true,
            sourceUnavailable: false,
            schemaReviewRequired: false,
          }),
        ],
      },
    });
  });

  // case: S-464.1, S-464.2, S-464.3, S-464.4, S-464.5, S-464.6, S-464.7
  it('isolates projects/tenants, gates breaking upgrades via Schema Diff, and expires pending/retry deliveries on uninstall', async () => {
    const h = await setupHarness();

    // Same requestKey accepted independently in Project A (tenant-a) and Project B (tenant-b)
    h.setAuth(operatorAuth({ namespaceId: 'tenant-a', projectId: 'proj-a' }));
    const resA = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'shared-rk',
        data: { releaseId: 'r-a', environment: 'prod', status: 'rolled_back' },
      },
    });
    expect(resA.statusCode).toBe(202);

    // Cross-project caller denied
    const crossRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-b/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'shared-rk',
        data: { releaseId: 'r-b', environment: 'prod', status: 'rolled_back' },
      },
    });
    expect(crossRes.statusCode).toBe(403);

    h.setAuth(operatorAuth({ namespaceId: 'tenant-b', projectId: 'proj-b' }));
    const resB = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-b/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'shared-rk',
        data: { releaseId: 'r-b', environment: 'staging', status: 'ok' },
      },
    });
    expect(resB.statusCode).toBe(202);
    expect(resA.json().eventId).not.toBe(resB.json().eventId);

    // Schema upgrade lifecycle in Project A
    h.setAuth(operatorAuth({ namespaceId: 'tenant-a', projectId: 'proj-a' }));
    const subRel = await h.subscriptionStore.create({
      subscriptionId: 'sub-rel-upgrade',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      source: 'plugin:@kb-labs/release',
      event: 'release.rolled_back',
      workflowRef: 'workflows/rel.yml@master',
      grantId: 'grant-1',
      eventContract: {
        version: 1,
        schemaDigest: computeEventSchemaDigest(RELEASE_V1_SCHEMA),
        producerIdentity: 'plugin:@kb-labs/release',
      },
      producerIdentity: 'plugin:@kb-labs/release',
    });
    const subUnrelated = await h.subscriptionStore.create({
      subscriptionId: 'sub-unrelated',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      source: 'conn:conn-gh-1',
      event: 'github.push',
      workflowRef: 'workflows/gh.yml@master',
      grantId: 'grant-1',
    });

    // Compatible upgrade keeps subscription enabled and updates schemaDigest
    const compatSchema = {
      ...RELEASE_V1_SCHEMA,
      properties: {
        ...RELEASE_V1_SCHEMA.properties,
        ticketId: { type: 'string' },
      },
    };
    const compatRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-a/plugins/${encodeURIComponent('@kb-labs/release')}/source-lifecycle`,
      payload: {
        action: 'upgrade',
        oldSchemas: { 'release.rolled_back@1': RELEASE_V1_SCHEMA },
        newSchemas: { 'release.rolled_back@1': compatSchema },
      },
    });
    expect(compatRes.statusCode).toBe(200);
    expect(compatRes.json().data.compatibleUpdated).toEqual([subRel.subscriptionId]);
    const afterCompat = await h.subscriptionStore.getById(subRel.subscriptionId);
    expect(afterCompat?.enabled).toBe(true);
    expect(afterCompat?.eventContract?.schemaDigest).toBe(computeEventSchemaDigest(compatSchema));

    // Breaking upgrade disables subscription & flags schemaReviewRequired
    const breakingSchema = {
      type: 'object',
      required: ['releaseId', 'environment', 'status', 'rollbackTicket'],
      properties: {
        releaseId: { type: 'string' },
        environment: { type: 'string', enum: ['prod'] },
        status: { type: 'string' },
        rollbackTicket: { type: 'string' },
      },
    };
    const breakRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-a/plugins/${encodeURIComponent('@kb-labs/release')}/source-lifecycle`,
      payload: {
        action: 'upgrade',
        oldSchemas: { 'release.rolled_back@1': compatSchema },
        newSchemas: { 'release.rolled_back@1': breakingSchema },
      },
    });
    expect(breakRes.statusCode).toBe(200);
    expect(breakRes.json().data.reviewRequired).toHaveLength(1);
    const afterBreak = await h.subscriptionStore.getById(subRel.subscriptionId);
    expect(afterBreak?.enabled).toBe(false);
    expect(afterBreak?.schemaReviewRequired).toBe(true);
    expect(afterBreak?.schemaDiffSummary?.compatible).toBe(false);

    // Unrelated subscription untouched
    const unrelatedAfter = await h.subscriptionStore.getById(subUnrelated.subscriptionId);
    expect(unrelatedAfter?.enabled).toBe(true);
    expect(unrelatedAfter?.schemaReviewRequired).toBeUndefined();

    // Seed pending + retry deliveries for subRel, then uninstall
    await h.eventInboxStore.fanoutEvent(resA.json().eventId, [afterBreak!], { now: h.now() });
    const eRetry = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-retry-exp',
        data: { releaseId: 'r-retry', environment: 'prod', status: 'rolled_back' },
      },
    });
    const enabledCopy = { ...afterBreak!, enabled: true };
    await h.eventInboxStore.fanoutEvent(resA.json().eventId, [], { now: h.now() });
    await h.eventInboxStore.fanoutEvent(eRetry.json().eventId, [enabledCopy], { now: h.now() });
    const [retryDlv] = await h.eventInboxStore.listDeliveries({ eventId: eRetry.json().eventId });
    await h.eventInboxStore.markFailed(retryDlv!.deliveryId, { error: 'boom', retryable: true, now: h.now() });

    const ePending = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-pending-exp',
        data: { releaseId: 'r-pend', environment: 'prod', status: 'rolled_back' },
      },
    });
    await h.eventInboxStore.fanoutEvent(ePending.json().eventId, [enabledCopy], { now: h.now() });

    const uninstallRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-a/plugins/${encodeURIComponent('@kb-labs/release')}/source-lifecycle`,
      payload: { action: 'uninstall' },
    });
    expect(uninstallRes.statusCode).toBe(200);
    expect(uninstallRes.json().data.expiredDeliveries).toBe(2);

    const afterUninstall = await h.subscriptionStore.getById(subRel.subscriptionId);
    expect(afterUninstall?.sourceUnavailable).toBe(true);
    expect(afterUninstall?.enabled).toBe(false);

    const expiredDlvs = await h.eventInboxStore.listDeliveries({
      projectId: 'proj-a',
      subscriptionId: subRel.subscriptionId,
      status: 'expired',
    });
    expect(expiredDlvs).toHaveLength(2);
    expect(expiredDlvs.every((d) => d.reason === 'source_unavailable')).toBe(true);
  });

  // case: S-442.7, S-442.8
  it('prevents Platform App from publishing to plugin endpoints or spoofing plugin source/lineage', async () => {
    const h = await setupHarness();
    const { record: appRec, token: appToken } = await h.platformApps.create({
      name: 'External CI App',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      manifestPermissions: {
        platform: {
          events: { publish: ['release.*'] },
        },
      },
      createdBy: 'owner-1',
    });

    await h.subscriptionStore.create({
      subscriptionId: 'sub-plugin-only',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      source: 'plugin:@kb-labs/release',
      event: 'release.rolled_back',
      workflowRef: 'workflows/rel.yml@master',
      grantId: 'grant-1',
    });

    h.setAuth({
      type: 'machine',
      source: 'platform-app',
      userId: appRec.appId,
      appId: appRec.appId,
      namespaceId: 'tenant-a',
      projectId: 'proj-a',
      tier: 'pro',
      permissions: [],
    });

    // Cannot call governed plugin publish endpoint
    const pluginPub = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      headers: { authorization: `Bearer ${appToken}` },
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'spoof-1',
        data: { releaseId: 'r1', environment: 'prod', status: 'rolled_back' },
      },
    });
    expect(pluginPub.statusCode).toBe(403);

    // Emit via /api/v1/events/emit assigns source app:<id>, ignoring spoofed fields
    const emitRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${appToken}` },
      payload: {
        type: 'release.rolled_back',
        source: 'plugin:@kb-labs/release',
        lineage: { correlationId: 'spoof', rootEventId: 'spoof', causationDepth: 0, subscriptionPath: [] },
        data: { releaseId: 'r-app' },
      },
    });
    expect(emitRes.statusCode).toBe(202);
    const emitted = await h.eventInboxStore.getEvent(emitRes.json().eventId);
    expect(emitted?.event.source).toBe(`app:${appRec.appId}`);
    expect(emitted?.event.lineage).toBeUndefined();

    // Dispatcher must NOT match plugin:@kb-labs/release subscription for app:<id> event
    const admittedRuns: SubmitAutomationInput[] = [];
    const dispatcher = new TriggerDispatcher({
      eventInbox: h.eventInboxStore,
      subscriptions: {
        getById: (id) => h.subscriptionStore.getById(id),
        list: (f) => h.subscriptionStore.listByProject(f?.tenantId ?? 'tenant-a', f?.projectId ?? 'proj-a'),
      },
      submitAutomation: async (input) => {
        admittedRuns.push(input);
        return { status: 'admitted', runId: 'run-should-not-exist' };
      },
      workerId: 'w-spoof',
      now: h.now,
    });
    await dispatcher.tick();
    expect(admittedRuns).toHaveLength(0);
  });

  // case: S-463.1, S-463.2, S-463.3, S-463.11
  it('isolates fan-out failures, replays only target delivery without duplicating sibling, and suppresses trusted lineage cycles', async () => {
    const h = await setupHarness();
    h.setAuth(operatorAuth({ namespaceId: 'tenant-a', projectId: 'proj-a' }));

    const subGood = await h.subscriptionStore.create({
      subscriptionId: 'sub-good',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      source: 'plugin:@kb-labs/release',
      event: 'release.rolled_back',
      workflowRef: 'workflows/good.yml@master',
      grantId: 'grant-1',
      maxAttempts: 1,
    });
    const subFail = await h.subscriptionStore.create({
      subscriptionId: 'sub-fail',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      source: 'plugin:@kb-labs/release',
      event: 'release.rolled_back',
      workflowRef: 'workflows/fail.yml@master',
      grantId: 'grant-1',
      maxAttempts: 1,
    });

    const pub = await h.app.inject({
      method: 'POST',
      url: '/api/v1/projects/proj-a/events/publish',
      payload: {
        pluginId: '@kb-labs/release',
        type: 'release.rolled_back',
        version: 1,
        requestKey: 'rk-fanout',
        data: { releaseId: 'r-fan', environment: 'prod', status: 'rolled_back' },
      },
    });
    expect(pub.statusCode).toBe(202);
    const eventId = pub.json().eventId as string;

    let failSubShouldFail = true;
    const submitted: Array<{ subscriptionId: string; deliveryId: string }> = [];
    const dispatcher = new TriggerDispatcher({
      eventInbox: h.eventInboxStore,
      subscriptions: {
        getById: (id) => h.subscriptionStore.getById(id),
        list: (f) => h.subscriptionStore.listByProject(f?.tenantId ?? 'tenant-a', f?.projectId ?? 'proj-a'),
      },
      loopGuard: {
        checkAndRecord: async ({ subscription, event, deliveryId }) =>
          h.loopGuard.checkAndRecord({
            tenantId: subscription.tenantId,
            projectId: subscription.projectId,
            subscriptionId: subscription.subscriptionId,
            event,
            deliveryId,
            maxCausationDepth: subscription.maxCausationDepth,
          }),
      },
      submitAutomation: async (input) => {
        submitted.push({ subscriptionId: input.subscriptionId, deliveryId: input.deliveryId });
        if (input.subscriptionId === subFail.subscriptionId && failSubShouldFail) {
          throw new Error('downstream outage');
        }
        return { status: 'admitted', runId: `run_${input.deliveryId}` };
      },
      workerId: 'w-fanout',
      now: h.now,
    });

    await dispatcher.tick();
    const firstDeliveries = await h.eventInboxStore.listDeliveries({ eventId });
    const goodDlv = firstDeliveries.find((d) => d.subscriptionId === subGood.subscriptionId)!;
    const failDlv = firstDeliveries.find((d) => d.subscriptionId === subFail.subscriptionId)!;
    expect(goodDlv.status).toBe('admitted');
    expect(failDlv.status).toBe('dead_letter');

    // Replay ONLY the failed delivery; sibling subGood must NOT be duplicated
    failSubShouldFail = false;
    const replayRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/projects/proj-a/deliveries/${failDlv.deliveryId}/replay`,
    });
    expect(replayRes.statusCode).toBe(202);
    const replayedDlvId = replayRes.json().delivery.deliveryId as string;

    await dispatcher.tick();
    const afterReplay = await h.eventInboxStore.listDeliveries({ eventId });
    expect(afterReplay.filter((d) => d.subscriptionId === subGood.subscriptionId)).toHaveLength(1);
    expect(afterReplay.find((d) => d.deliveryId === replayedDlvId)?.status).toBe('admitted');

    // Trusted lineage cycle suppression (A -> B -> A)
    const cycleIngest = await h.eventInboxStore.ingestEvent({
      event: {
        id: 'evt-cycle',
        type: 'release.rolled_back',
        source: 'plugin:@kb-labs/release',
        occurredAt: new Date(h.now()).toISOString(),
        tenantId: 'tenant-a',
        projectId: 'proj-a',
        lineage: {
          correlationId: 'corr-cyc',
          rootEventId: 'evt-root',
          parentEventId: 'evt-b',
          causationDepth: 2,
          originatingSubscriptionId: 'sub-other',
          subscriptionPath: [subGood.subscriptionId, 'sub-other'],
        },
        data: {
          releaseId: 'r-cyc',
          environment: 'prod',
          status: 'rolled_back',
          __originSubscriptionId: 'innocent',
        },
      },
      dedupKey: 'dk-cycle',
      requireBodyHashCheck: false,
    });
    if (cycleIngest.status !== 'accepted') {
      throw new Error('Expected accepted');
    }

    await dispatcher.tick();
    const cycleDeliveries = await h.eventInboxStore.listDeliveries({ eventId: cycleIngest.eventId });
    expect(cycleDeliveries.find((d) => d.subscriptionId === subGood.subscriptionId)).toMatchObject({
      status: 'suppressed',
      reason: 'causation_cycle',
    });
    expect(cycleDeliveries.find((d) => d.subscriptionId === subFail.subscriptionId)?.status).toBe('admitted');
  });
});

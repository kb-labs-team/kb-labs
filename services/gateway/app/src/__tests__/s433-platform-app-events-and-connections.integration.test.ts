/**
 * Integration tests for ADR-0071 Phase 1 Track 2:
 * - Platform App `POST /api/v1/events/emit` (`S-442.1`)
 * - Connection CRUD / rotation / redaction / RBAC (`S-446.4`, `S-446.2`)
 *
 * Uses real Fastify, real `createInMemoryDocumentDatabase`, real
 * `PlatformAppsStore`, real `ConnectionStore`, real `EventInboxStore`, and
 * real `NoOpLogger` (no mocks, no hand-rolled doubles).
 */

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { PlatformAppsStore } from '@kb-labs/gateway-auth';
import type { AuthContext, SubscriptionRecord } from '@kb-labs/gateway-contracts';
import { ConnectionStore, EventInboxStore } from '@kb-labs/gateway-core';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { registerEventEmitRoutes } from '../events/routes.js';
import { registerConnectionRoutes } from '../connections/routes.js';

interface ErrorBody {
  ok: false;
  error: {
    code: string;
    message?: string;
  };
}

interface RedactedConnection {
  connectionId: string;
  tenantId: string;
  provider: string;
  enabled: boolean;
  auth: { type: string; header?: string; prefix?: string };
  hasSecret: boolean;
  hasPreviousSecret: boolean;
  previousExpiresAt?: number;
  sourceBindings?: { installationId?: string; repositoryIds?: string[] };
  maxBodyBytes?: number;
  rateLimit?: { maxRequests: number; windowMs: number };
  currentSecret?: unknown;
  previousSecret?: unknown;
}

describe('ADR-0071 Phase 1 Track 2: Platform App events & Connections', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  function makeAppWithAuthContext() {
    const app = Fastify({ logger: false });
    let currentAuth: AuthContext | undefined;

    app.addHook('preHandler', async (request) => {
      if (currentAuth) {
        request.authContext = currentAuth;
      }
    });

    closers.push(async () => {
      await app.close();
    });

    return {
      app,
      setAuth(auth: AuthContext | undefined) {
        currentAuth = auth;
      },
    };
  }

  // case: S-442.1
  it('allows Platform App events.publish with server-assigned provenance, blocks unlisted & reserved namespaces, and rejects revoked apps', async () => {
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
    const docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    const eventBus = new InMemoryEventBus();
    const platformApps = new PlatformAppsStore(docs, () => nowMs);
    const eventInboxStore = new EventInboxStore({ docs, eventBus, now: () => nowMs });

    const { record: gitopsApp, token: gitopsToken } = await platformApps.create({
      name: 'ArgoCD Notifier',
      tenantId: 'tenant-cloud',
      projectId: 'proj_payments',
      manifestPermissions: {
        platform: {
          events: {
            publish: ['argocd.application.*', 'marketplace.*'],
          },
        },
      },
      createdBy: 'owner-1',
    });

    const { record: wideApp, token: wideToken } = await platformApps.create({
      name: 'Wide Wildcard App',
      tenantId: 'tenant-cloud',
      manifestPermissions: {
        platform: {
          events: true,
        },
      },
      createdBy: 'owner-1',
    });

    const { record: noEventsApp, token: noEventsToken } = await platformApps.create({
      name: 'Silent App',
      tenantId: 'tenant-cloud',
      manifestPermissions: {
        platform: {
          events: false,
        },
      },
      createdBy: 'owner-1',
    });

    const { app, setAuth } = makeAppWithAuthContext();
    registerEventEmitRoutes(app, {
      eventInboxStore,
      platformApps,
      securedMode: true,
      now: () => nowMs,
      logger,
    });
    await app.ready();

    // Missing auth -> 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      payload: { type: 'argocd.application.degraded' },
    });
    expect(unauth.statusCode).toBe(401);

    // PAT cannot emit Platform App events in secured mode -> 403
    setAuth({
      type: 'user',
      userId: 'user-1',
      source: 'api-token',
      namespaceId: 'tenant-cloud',
      tier: 'pro',
      permissions: ['*'],
    });
    const patEmit = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      payload: { type: 'argocd.application.degraded' },
    });
    expect(patEmit.statusCode).toBe(403);
    expect(patEmit.json<ErrorBody>().error.code).toBe('KB_AUTH_FORBIDDEN');

    // (a) Allowed topic -> 202 with server-assigned source, tenantId, projectId (spoofed values ignored)
    setAuth({
      type: 'machine',
      userId: gitopsApp.appId,
      appId: gitopsApp.appId,
      source: 'platform-app',
      namespaceId: gitopsApp.tenantId,
      projectId: gitopsApp.projectId,
      tier: 'enterprise',
      permissions: [],
    });

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${gitopsToken}` },
      payload: {
        type: 'argocd.application.degraded',
        source: 'service:marketplace',
        tenantId: 'tenant-victim',
        projectId: 'proj_victim',
        subject: 'payments-api',
        correlationId: 'corr-argocd-1',
        causationId: 'cause-0',
        deliveryId: 'dlv-argocd-1',
        data: { revision: 'sha-123', health: 'Degraded' },
      },
    });
    expect(accepted.statusCode).toBe(202);
    const acceptedBody = accepted.json<{ status: string; eventId: string; correlationId: string }>();
    expect(acceptedBody.status).toBe('accepted');
    expect(acceptedBody.eventId).toMatch(/^evt_/);
    expect(acceptedBody.correlationId).toBe('corr-argocd-1');

    const stored = await eventInboxStore.getEvent(acceptedBody.eventId);
    expect(stored).not.toBeNull();
    expect(stored?.event.source).toBe(`app:${gitopsApp.appId}`);
    expect(stored?.event.tenantId).toBe('tenant-cloud');
    expect(stored?.event.projectId).toBe('proj_payments');
    expect(stored?.event.type).toBe('argocd.application.degraded');
    expect(stored?.event.subject).toBe('payments-api');
    expect(stored?.event.correlationId).toBe('corr-argocd-1');
    expect(stored?.event.causationId).toBe('cause-0');
    expect(stored?.event.data).toEqual({ revision: 'sha-123', health: 'Degraded' });

    // Duplicate deliveryId -> 200 duplicate returning same eventId
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${gitopsToken}` },
      payload: {
        type: 'argocd.application.degraded',
        deliveryId: 'dlv-argocd-1',
        correlationId: 'corr-argocd-1',
      },
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json<{ status: string; eventId: string }>()).toMatchObject({
      status: 'duplicate',
      eventId: acceptedBody.eventId,
    });

    // (b) Unlisted topic github.push -> 403 KB_AUTH_FORBIDDEN
    const unlisted = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${gitopsToken}` },
      payload: { type: 'github.push', data: {} },
    });
    expect(unlisted.statusCode).toBe(403);
    expect(unlisted.json<ErrorBody>().error.code).toBe('KB_AUTH_FORBIDDEN');

    // (c) Reserved system namespaces -> 403 KB_AUTH_FORBIDDEN even with allowlist including 'marketplace.*'
    for (const reservedType of [
      'marketplace.package.published',
      'workflow.run.completed',
      'metering.budget.threshold_reached',
      'system.bootstrap.complete',
      'Marketplace.package.published',
    ]) {
      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/events/emit',
        headers: { authorization: `Bearer ${gitopsToken}` },
        payload: { type: reservedType, data: {} },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json<ErrorBody>().error.code).toBe('KB_AUTH_FORBIDDEN');
    }

    // Even with events: true, reserved namespaces stay hard-blocked, while custom topics succeed
    setAuth({
      type: 'machine',
      userId: wideApp.appId,
      appId: wideApp.appId,
      source: 'platform-app',
      namespaceId: wideApp.tenantId,
      tier: 'enterprise',
      permissions: [],
    });
    const wideReserved = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${wideToken}` },
      payload: { type: 'marketplace.package.published' },
    });
    expect(wideReserved.statusCode).toBe(403);
    expect(wideReserved.json<ErrorBody>().error.code).toBe('KB_AUTH_FORBIDDEN');

    const wideCustom = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${wideToken}` },
      payload: { type: 'custom.deploy.finished' },
    });
    expect(wideCustom.statusCode).toBe(202);
    const wideStored = await eventInboxStore.getEvent(wideCustom.json<{ eventId: string }>().eventId);
    expect(wideStored?.event.projectId).toBeUndefined();
    expect(wideStored?.event.source).toBe(`app:${wideApp.appId}`);

    // App with events: false -> 403 KB_AUTH_FORBIDDEN
    setAuth({
      type: 'machine',
      userId: noEventsApp.appId,
      appId: noEventsApp.appId,
      source: 'platform-app',
      namespaceId: noEventsApp.tenantId,
      tier: 'enterprise',
      permissions: [],
    });
    const silent = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${noEventsToken}` },
      payload: { type: 'argocd.application.degraded' },
    });
    expect(silent.statusCode).toBe(403);
    expect(silent.json<ErrorBody>().error.code).toBe('KB_AUTH_FORBIDDEN');

    // (d) Revoked app -> 401 (both with Bearer token and without Bearer header)
    expect(await platformApps.revoke(gitopsApp.appId, gitopsApp.tenantId)).toBe(true);
    setAuth({
      type: 'machine',
      userId: gitopsApp.appId,
      appId: gitopsApp.appId,
      source: 'platform-app',
      namespaceId: gitopsApp.tenantId,
      projectId: gitopsApp.projectId,
      tier: 'enterprise',
      permissions: [],
    });

    const revokedWithToken = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      headers: { authorization: `Bearer ${gitopsToken}` },
      payload: { type: 'argocd.application.degraded' },
    });
    expect(revokedWithToken.statusCode).toBe(401);

    const revokedById = await app.inject({
      method: 'POST',
      url: '/api/v1/events/emit',
      payload: { type: 'argocd.application.degraded' },
    });
    expect(revokedById.statusCode).toBe(401);
  });

  // case: S-446.4
  it('restricts Connection CRUD/rotate/delete to browser-session and redacts secrets on read/update', async () => {
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
    const docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    const connectionStore = new ConnectionStore({ docs, now: () => nowMs });
    const eventInboxStore = new EventInboxStore({ docs, now: () => nowMs });

    const { app, setAuth } = makeAppWithAuthContext();
    registerConnectionRoutes(app, {
      connectionStore,
      eventInboxStore,
      docs,
      baseUrl: 'https://gw.example.com/',
      securedMode: true,
      logger,
      now: () => nowMs,
    });
    await app.ready();

    // Unauthenticated -> 401
    expect((await app.inject({ method: 'GET', url: '/api/v1/connections' })).statusCode).toBe(401);

    // kbl_app_*, kbl_pat_*, and host-runner denied 403 on every Connection endpoint
    const deniedPrincipals: AuthContext[] = [
      {
        type: 'machine',
        userId: 'app_123',
        appId: 'app_123',
        source: 'platform-app',
        namespaceId: 'tenant-cloud',
        tier: 'enterprise',
        permissions: ['*'],
      },
      {
        type: 'user',
        userId: 'user-1',
        source: 'api-token',
        namespaceId: 'tenant-cloud',
        tier: 'enterprise',
        permissions: ['*'],
      },
      {
        type: 'machine',
        userId: 'host-1',
        source: 'host-runner',
        namespaceId: 'tenant-cloud',
        tier: 'enterprise',
        permissions: ['*'],
      },
    ];

    for (const principal of deniedPrincipals) {
      setAuth(principal);
      for (const req of [
        { method: 'GET' as const, url: '/api/v1/connections' },
        {
          method: 'POST' as const,
          url: '/api/v1/connections',
          payload: {
            provider: 'github',
            auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
          },
        },
        { method: 'GET' as const, url: '/api/v1/connections/conn_1' },
        { method: 'POST' as const, url: '/api/v1/connections/conn_1/rotate', payload: {} },
        {
          method: 'PATCH' as const,
          url: '/api/v1/connections/conn_1',
          payload: { enabled: false },
        },
        { method: 'DELETE' as const, url: '/api/v1/connections/conn_1' },
      ]) {
        const res = await app.inject(req);
        expect(res.statusCode).toBe(403);
        expect(res.json<ErrorBody>().error.code).toBe('KB_AUTH_FORBIDDEN');
      }
    }

    // browser-session operator succeeds
    setAuth({
      type: 'user',
      userId: 'operator-1',
      source: 'browser-session',
      assurance: 'browser-operator',
      namespaceId: 'tenant-cloud',
      tier: 'enterprise',
      permissions: ['*'],
    });

    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      payload: {
        provider: 'github',
        tenantId: 'tenant-spoofed',
        auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
        sourceBindings: { installationId: 'inst_1', repositoryIds: ['42'] },
        maxBodyBytes: 1_048_576,
        rateLimit: { maxRequests: 120, windowMs: 60_000 },
      },
    });
    expect(createdRes.statusCode).toBe(201);
    const createdBody = createdRes.json<{
      connection: RedactedConnection;
      webhookUrl: string;
      secret: string;
    }>();
    expect(createdBody.secret).toBeTruthy();
    expect(createdBody.webhookUrl).toBe(
      `https://gw.example.com/webhooks/v1/${createdBody.connection.connectionId}`,
    );
    expect(createdBody.connection.tenantId).toBe('tenant-cloud');
    expect(createdBody.connection.hasSecret).toBe(true);
    expect(createdBody.connection.hasPreviousSecret).toBe(false);
    expect('currentSecret' in createdBody.connection).toBe(false);
    expect('previousSecret' in createdBody.connection).toBe(false);

    const connectionId = createdBody.connection.connectionId;
    const firstSecret = createdBody.secret;

    // GET list and GET by id redact secrets
    const listRes = await app.inject({ method: 'GET', url: '/api/v1/connections' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(firstSecret);
    const listBody = listRes.json<{ connections: RedactedConnection[] }>();
    expect(listBody.connections).toHaveLength(1);
    expect(listBody.connections[0]?.hasSecret).toBe(true);
    expect('currentSecret' in listBody.connections[0]!).toBe(false);

    const getRes = await app.inject({ method: 'GET', url: `/api/v1/connections/${connectionId}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).not.toContain(firstSecret);
    expect(getRes.json<{ connection: RedactedConnection }>().connection.hasSecret).toBe(true);

    // Rotate secret -> returns new secret once with 24h grace window
    const rotateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/connections/${connectionId}/rotate`,
      payload: {},
    });
    expect(rotateRes.statusCode).toBe(200);
    const rotateBody = rotateRes.json<{
      connection: RedactedConnection;
      secret: string;
      previousExpiresAt: number;
    }>();
    expect(rotateBody.secret).toBeTruthy();
    expect(rotateBody.secret).not.toBe(firstSecret);
    expect(rotateBody.previousExpiresAt).toBe(nowMs + 24 * 60 * 60 * 1000);
    expect(rotateBody.connection.hasSecret).toBe(true);
    expect(rotateBody.connection.hasPreviousSecret).toBe(true);
    expect('currentSecret' in rotateBody.connection).toBe(false);
    expect('previousSecret' in rotateBody.connection).toBe(false);

    // Verify both current and previous secret accepted during grace window
    expect((await connectionStore.verifySecret(connectionId, rotateBody.secret, nowMs)).matched).toBe('current');
    expect((await connectionStore.verifySecret(connectionId, firstSecret, nowMs + 1_000)).matched).toBe('previous');

    // PATCH updates config and returns redacted connection
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/connections/${connectionId}`,
      payload: {
        enabled: false,
        sourceBindings: { installationId: 'inst_1', repositoryIds: ['42', '99'] },
        maxBodyBytes: 512_000,
        rateLimit: { maxRequests: 30, windowMs: 60_000 },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.body).not.toContain(firstSecret);
    expect(patchRes.body).not.toContain(rotateBody.secret);
    const patched = patchRes.json<{ connection: RedactedConnection }>().connection;
    expect(patched.enabled).toBe(false);
    expect(patched.sourceBindings?.repositoryIds).toEqual(['42', '99']);
    expect(patched.maxBodyBytes).toBe(512_000);
    expect(patched.rateLimit).toEqual({ maxRequests: 30, windowMs: 60_000 });

    // Deliveries endpoint filters strictly to events from this connection
    const connEvent = await eventInboxStore.ingestEvent({
      dedupKey: `conn:${connectionId}:d1`,
      event: {
        id: 'evt_conn_1',
        type: 'github.workflow_run.completed',
        source: `conn:${connectionId}`,
        occurredAt: new Date(nowMs).toISOString(),
        tenantId: 'tenant-cloud',
        data: {},
      },
    });
    const otherEvent = await eventInboxStore.ingestEvent({
      dedupKey: 'conn:conn_other:d1',
      event: {
        id: 'evt_conn_other',
        type: 'github.workflow_run.completed',
        source: 'conn:conn_other',
        occurredAt: new Date(nowMs).toISOString(),
        tenantId: 'tenant-cloud',
        data: {},
      },
    });
    expect(connEvent.status).toBe('accepted');
    expect(otherEvent.status).toBe('accepted');
    if (connEvent.status !== 'accepted' || otherEvent.status !== 'accepted') {
      throw new Error('Expected test events to be accepted');
    }
    const sub: SubscriptionRecord = {
      subscriptionId: 'sub_1',
      tenantId: 'tenant-cloud',
      projectId: 'proj_1',
      enabled: true,
      source: `conn:${connectionId}`,
      event: 'github.workflow_run.completed',
      workflowRef: 'workspace:ci',
      grantId: 'grant_1',
    };
    await eventInboxStore.fanoutEvent(connEvent.eventId, [sub]);
    await eventInboxStore.fanoutEvent(otherEvent.eventId, [
      { ...sub, subscriptionId: 'sub_other', source: 'conn:conn_other' },
    ]);

    const deliveriesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/connections/${connectionId}/deliveries`,
    });
    expect(deliveriesRes.statusCode).toBe(200);
    const deliveriesBody = deliveriesRes.json<{ deliveries: Array<{ eventId: string }> }>();
    expect(deliveriesBody.deliveries).toHaveLength(1);
    expect(deliveriesBody.deliveries[0]?.eventId).toBe(connEvent.eventId);

    // Cross-tenant operator gets 404
    setAuth({
      type: 'user',
      userId: 'other-op',
      source: 'browser-session',
      assurance: 'browser-operator',
      namespaceId: 'tenant-other',
      tier: 'enterprise',
      permissions: ['*'],
    });
    expect((await app.inject({ method: 'GET', url: `/api/v1/connections/${connectionId}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/connections/${connectionId}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/connections/${connectionId}/rotate`, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/v1/connections/${connectionId}/deliveries` })).statusCode).toBe(404);
  });

  // case: S-446.2
  it('soft-deletes a Connection so subsequent getById returns null and GET returns 404', async () => {
    const docs = createInMemoryDocumentDatabase();
    const connectionStore = new ConnectionStore({ docs });
    const eventInboxStore = new EventInboxStore({ docs });

    const { app, setAuth } = makeAppWithAuthContext();
    registerConnectionRoutes(app, {
      connectionStore,
      eventInboxStore,
      docs,
      baseUrl: 'https://gw.example.com',
      securedMode: true,
      logger: new NoOpLogger(),
    });
    await app.ready();

    setAuth({
      type: 'user',
      userId: 'operator-1',
      source: 'browser-session',
      assurance: 'browser-operator',
      namespaceId: 'tenant-cloud',
      tier: 'enterprise',
      permissions: ['*'],
    });

    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      payload: {
        provider: 'github',
        auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      },
    });
    expect(createdRes.statusCode).toBe(201);
    const { connection } = createdRes.json<{ connection: RedactedConnection }>();

    const deletedRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/connections/${connection.connectionId}`,
    });
    expect(deletedRes.statusCode).toBe(200);
    expect(deletedRes.json<{ deleted: boolean }>()).toMatchObject({ deleted: true });

    expect(await connectionStore.getById(connection.connectionId)).toBeNull();
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/connections/${connection.connectionId}` }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/v1/connections/${connection.connectionId}` }))
        .statusCode,
    ).toBe(404);

    const listRes = await app.inject({ method: 'GET', url: '/api/v1/connections' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json<{ connections: RedactedConnection[] }>().connections).toHaveLength(0);
  });

  // case: S-446.5
  it('allows recreating a soft-deleted connectionId in the same tenant without leaking state and returns 409 on active or cross-tenant conflicts', async () => {
    const docs = createInMemoryDocumentDatabase();
    const connectionStore = new ConnectionStore({ docs });
    const eventInboxStore = new EventInboxStore({
      docs,
      eventBus: new InMemoryEventBus(),
    });
    const app = Fastify({ logger: false });
    closers.push(() => app.close());

    let currentAuth: AuthContext | undefined;
    app.decorateRequest('authContext', undefined);
    app.addHook('onRequest', async (request) => {
      request.authContext = currentAuth;
    });

    await registerConnectionRoutes(app, {
      connectionStore,
      eventInboxStore,
      docs,
      baseUrl: 'https://gw.example.com',
      securedMode: true,
      logger: new NoOpLogger(),
    });
    await app.ready();

    const operatorFor = (namespaceId: string): AuthContext => ({
      type: 'user',
      userId: `operator-${namespaceId}`,
      source: 'browser-session',
      assurance: 'browser-operator',
      namespaceId,
      tier: 'enterprise',
      permissions: ['*'],
    });

    currentAuth = operatorFor('tenant-a');
    const firstRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      payload: {
        connectionId: 'github',
        provider: 'github',
        secret: 'whsec_first',
        auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
        sourceBindings: { installationId: '111', repositoryIds: ['222'] },
      },
    });
    expect(firstRes.statusCode).toBe(201);

    const rotateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections/github/rotate',
      payload: { secret: 'whsec_rotated' },
    });
    expect(rotateRes.statusCode).toBe(200);

    // Duplicate active connectionId returns 409 conflict
    const dupActiveRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      payload: {
        connectionId: 'github',
        provider: 'github',
        secret: 'whsec_dup',
        auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      },
    });
    expect(dupActiveRes.statusCode).toBe(409);
    expect(dupActiveRes.json<ErrorBody>().error.code).toBe('KB_RUNTIME_WORKFLOW_CONFLICT');

    // Delete -> GET 404 -> recreate in same tenant succeeds cleanly with 201
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/connections/github' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/connections/github' })).statusCode).toBe(404);

    const recreateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      payload: {
        connectionId: 'github',
        provider: 'github',
        secret: 'whsec_recreated',
        auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      },
    });
    expect(recreateRes.statusCode).toBe(201);
    const recreated = recreateRes.json<{ connection: RedactedConnection }>().connection;
    expect(recreated.connectionId).toBe('github');
    expect(recreated.hasPreviousSecret).toBe(false);
    expect(recreated.sourceBindings).toBeUndefined();
    expect((await connectionStore.verifySecret('github', 'whsec_first')).valid).toBe(false);
    expect((await connectionStore.verifySecret('github', 'whsec_rotated')).valid).toBe(false);
    expect((await connectionStore.verifySecret('github', 'whsec_recreated')).valid).toBe(true);

    // Cross-tenant reuse of soft-deleted connectionId returns 409 conflict
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/connections/github' })).statusCode).toBe(200);
    currentAuth = operatorFor('tenant-b');
    const crossTenantRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      payload: {
        connectionId: 'github',
        provider: 'github',
        secret: 'whsec_other_tenant',
        auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      },
    });
    expect(crossTenantRes.statusCode).toBe(409);
    expect(crossTenantRes.json<ErrorBody>().error.code).toBe('KB_RUNTIME_WORKFLOW_CONFLICT');
  });
});

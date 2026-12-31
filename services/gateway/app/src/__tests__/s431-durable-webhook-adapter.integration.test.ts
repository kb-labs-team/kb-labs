/**
 * End-to-end Phase 0 integration test wiring real Fastify webhook router
 * -> createDurableWebhookBridge -> real ConnectionStore + real EventInboxStore
 * -> sweep() fan-out & lease claim (no mocks, no hand-rolled doubles).
 */

import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache, InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryRateLimitBackend, ResourceBroker } from '@kb-labs/core-resource-broker';
import { ConnectionStore, EventInboxStore } from '@kb-labs/gateway-core';
import type { SubscriptionRecord } from '@kb-labs/gateway-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { WebhookHistoryStore } from '../webhook/history-store.js';
import { registerWebhookRoutes } from '../webhook/router.js';
import {
  createDurableWebhookBridge,
  deriveGitHubCorrelationKey,
} from '../webhook/durable-adapter.js';
import { registerConnectionRoutes } from '../connections/routes.js';

describe('Durable webhook bridge integration (ADR-0071 Phase 0)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  // case: S-440.1
  // case: S-447.2
  it('accepts signed GitHub webhook with 0 hosts online, persists via EventInboxStore, strips secrets from stored headers, and sweeps into delivery', async () => {
    const docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const logger = new NoOpLogger();
    const eventBus = new InMemoryEventBus();
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const historyStore = new WebhookHistoryStore(docs);
    const connectionStore = new ConnectionStore({ docs });
    const eventInboxStore = new EventInboxStore({ docs, eventBus });

    const secret = 'whsec_phase0_e2e_secret';
    const connection = await connectionStore.create({
      connectionId: 'conn_gh_e2e',
      tenantId: 'tenant-cloud',
      provider: 'github',
      enabled: true,
      auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      currentSecret: secret,
      idempotencySource: { kind: 'header', path: 'x-github-delivery' },
      requireBodyHashCheck: true,
      sourceBindings: { repositoryIds: ['4242'] },
      rateLimit: { maxRequests: 60, windowMs: 60_000 },
    });

    const bridge = createDurableWebhookBridge({ connectionStore, eventInboxStore });
    const app = Fastify({ logger: false });
    closers.push(async () => {
      await app.close();
    });

    await registerWebhookRoutes(app, {
      cache,
      broker,
      logger,
      manifests: [],
      historyStore,
      connections: bridge.connections,
      eventIngestor: bridge.eventIngestor,
    });
    await app.ready();

    const payload = JSON.stringify({
      action: 'completed',
      repository: { id: 4242, full_name: 'kb-labs-team/kb-labs' },
      workflow_run: { id: 99, head_sha: 'abc123', conclusion: 'failure' },
    });
    const sig = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;

    const res = await app.inject({
      method: 'POST',
      url: `/webhooks/v1/${connection.connectionId}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'workflow_run',
        'x-github-delivery': 'deliv-e2e-1',
        'x-hub-signature-256': sig,
      },
      payload,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json<{ status: string; eventId: string; correlationId: string }>();
    expect(body.status).toBe('accepted');
    expect(body.eventId).toMatch(/^evt_/);
    expect(body.correlationId).toBeTruthy();

    const stored = await eventInboxStore.getEvent(body.eventId);
    expect(stored).not.toBeNull();
    expect(stored?.event.type).toBe('workflow_run.completed');
    expect(stored?.event.source).toBe('conn:conn_gh_e2e');
    expect(stored?.event.tenantId).toBe('tenant-cloud');
    expect(stored?.event.correlationId).toBe(body.correlationId);
    expect(stored?.headers?.['x-hub-signature-256']).toBeUndefined();
    expect(stored?.headers?.['x-github-delivery']).toBe('deliv-e2e-1');

    // Duplicate delivery returns 200 duplicate without adding a second event
    const dup = await app.inject({
      method: 'POST',
      url: `/webhooks/v1/${connection.connectionId}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'workflow_run',
        'x-github-delivery': 'deliv-e2e-1',
        'x-hub-signature-256': sig,
      },
      payload,
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json<{ status: string; eventId: string }>()).toMatchObject({
      status: 'duplicate',
      eventId: body.eventId,
    });

    // Sweep reconciles fan-out and claims delivery even if wake-up hint was ignored
    const subscription: SubscriptionRecord = {
      subscriptionId: 'sub_repair_ci',
      tenantId: 'tenant-cloud',
      projectId: 'proj_kb',
      enabled: true,
      source: 'conn:conn_gh_e2e',
      event: stored!.event.type,
      workflowRef: 'workspace:repair-ci',
      grantId: 'grant_repair_ci',
    };
    const swept = await eventInboxStore.sweep({
      workerId: 'dispatcher-1',
      leaseMs: 30_000,
      resolveSubscriptions: () => [subscription],
    });
    expect(swept.reconciledEventIds).toEqual([body.eventId]);
    expect(swept.claimedDeliveries).toHaveLength(1);
    expect(swept.claimedDeliveries[0]?.subscriptionId).toBe('sub_repair_ci');
    expect(swept.claimedDeliveries[0]?.status).toBe('pending');
  });

  // case: S-440.1
  // case: S-440.2
  it('rejects tampered same-deliveryId payload with 409 by default, records webhook history into Connection Deliveries, exposes webhookUrl & lastDeliveryAt, and returns clean webhook 401/404 hints', async () => {
    const docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const logger = new NoOpLogger();
    const eventBus = new InMemoryEventBus();
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const historyStore = new WebhookHistoryStore(docs);
    const connectionStore = new ConnectionStore({ docs });
    const eventInboxStore = new EventInboxStore({ docs, eventBus });

    const secret = 'whsec_qa_regression_secret';
    // Omit requireBodyHashCheck intentionally to verify it defaults to true!
    const connection = await connectionStore.create({
      connectionId: 'conn_qa_gh',
      tenantId: 'tenant-cloud',
      provider: 'github',
      enabled: true,
      auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      currentSecret: secret,
      idempotencySource: { kind: 'header', path: 'x-github-delivery' },
      rateLimit: { maxRequests: 60, windowMs: 60_000 },
    });

    const bridge = createDurableWebhookBridge({ connectionStore, eventInboxStore });
    const app = Fastify({ logger: false });
    closers.push(async () => {
      await app.close();
    });

    app.addHook('preHandler', async (request) => {
      if (request.url.startsWith('/api/v1/connections')) {
        request.authContext = {
          type: 'user',
          userId: 'operator-1',
          source: 'browser-session',
          assurance: 'browser-operator',
          namespaceId: 'tenant-cloud',
          tier: 'enterprise',
          permissions: ['*'],
        };
      }
    });

    await registerWebhookRoutes(app, {
      cache,
      broker,
      logger,
      manifests: [],
      baseUrl: 'http://localhost:4000',
      historyStore,
      connections: bridge.connections,
      eventIngestor: bridge.eventIngestor,
    });
    registerConnectionRoutes(app, {
      connectionStore,
      eventInboxStore,
      historyStore,
      docs,
      baseUrl: 'http://localhost:4000',
      securedMode: true,
      logger,
    });
    await app.ready();

    const payload1 = JSON.stringify({ action: 'ping', seq: 1 });
    const sig1 = `sha256=${createHmac('sha256', secret).update(payload1).digest('hex')}`;

    // 1. Unknown connection -> 404 with clean webhook-specific hint (no kb logs query)
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/webhooks/v1/conn_does_not_exist',
      headers: { 'content-type': 'application/json' },
      payload: payload1,
    });
    expect(unknownRes.statusCode).toBe(404);
    expect(unknownRes.body).not.toContain('kb logs query');
    expect(unknownRes.json<{ error: { code: string; hint: string } }>().error.code).toBe(
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
    );

    // 2. Invalid HMAC -> 401 with clean webhook-specific hint (no kb auth login)
    const badSigRes = await app.inject({
      method: 'POST',
      url: `/webhooks/v1/${connection.connectionId}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'deliv-bad-sig',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      payload: payload1,
    });
    expect(badSigRes.statusCode).toBe(401);
    expect(badSigRes.body).not.toContain('kb auth login');
    expect(badSigRes.json<{ error: { code: string; message: string } }>().error).toMatchObject({
      code: 'KB_AUTH_REQUIRED',
      message: expect.stringContaining(connection.connectionId),
    });

    // 3. Valid webhook -> 202 accepted
    const acceptedRes = await app.inject({
      method: 'POST',
      url: `/webhooks/v1/${connection.connectionId}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'deliv-qa-1',
        'x-hub-signature-256': sig1,
      },
      payload: payload1,
    });
    expect(acceptedRes.statusCode).toBe(202);

    // 4. Exact duplicate -> 200 duplicate
    const dupRes = await app.inject({
      method: 'POST',
      url: `/webhooks/v1/${connection.connectionId}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'deliv-qa-1',
        'x-hub-signature-256': sig1,
      },
      payload: payload1,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json<{ status: string }>().status).toBe('duplicate');

    // 5. Same deliveryId + valid HMAC + DIFFERENT bodyHash -> 409 Conflict!
    const payloadTampered = JSON.stringify({ action: 'ping', seq: 2, tampered: true });
    const sigTampered = `sha256=${createHmac('sha256', secret).update(payloadTampered).digest('hex')}`;
    const tamperRes = await app.inject({
      method: 'POST',
      url: `/webhooks/v1/${connection.connectionId}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': 'deliv-qa-1',
        'x-hub-signature-256': sigTampered,
      },
      payload: payloadTampered,
    });
    expect(tamperRes.statusCode).toBe(409);
    expect(tamperRes.json<{ status: string; error: { code: string } }>()).toMatchObject({
      status: 'replay_rejected',
      error: { code: 'KB_ACTIVITY_CONFLICT' },
    });

    // 6. GET /api/v1/connections returns webhookUrl & lastDeliveryAt
    const listRes = await app.inject({ method: 'GET', url: '/api/v1/connections' });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json<{
      connections: Array<{ connectionId: string; webhookUrl: string; lastDeliveryAt?: number }>;
    }>().connections;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.webhookUrl).toBe('http://localhost:4000/webhooks/v1/conn_qa_gh');
    expect(typeof listed[0]?.lastDeliveryAt).toBe('number');

    // 7. POST /api/v1/connections/:id/rotate returns webhookUrl
    const rotateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/connections/${connection.connectionId}/rotate`,
      payload: {},
    });
    expect(rotateRes.statusCode).toBe(200);
    expect(rotateRes.json<{ webhookUrl: string; connection: { webhookUrl: string } }>()).toMatchObject({
      webhookUrl: 'http://localhost:4000/webhooks/v1/conn_qa_gh',
      connection: { webhookUrl: 'http://localhost:4000/webhooks/v1/conn_qa_gh' },
    });

    // 8. GET /api/v1/connections/:id/deliveries includes accepted, duplicate, replay-rejected, and invalid-signature
    const deliveriesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/connections/${connection.connectionId}/deliveries`,
    });
    expect(deliveriesRes.statusCode).toBe(200);
    const deliveries = deliveriesRes.json<{
      deliveries: Array<{ status: string; reason?: string }>;
    }>().deliveries;
    expect(deliveries).toHaveLength(4);
    expect(deliveries.some((d) => d.status === 'delivered' && d.reason === undefined)).toBe(true);
    expect(deliveries.some((d) => d.status === 'delivered' && d.reason === 'duplicate')).toBe(true);
    expect(deliveries.some((d) => d.status === 'rejected' && d.reason === 'replay_rejected')).toBe(true);
    expect(deliveries.some((d) => d.status === 'rejected' && d.reason === 'invalid_signature')).toBe(true);
  });

  // case: S-440.8
  it('derives normalized correlationKey only for verified GitHub connections and preserves payload & transport correlationId', async () => {
    const shaWf = '1111111111111111111111111111111111111111';
    const shaSuite = '2222222222222222222222222222222222222222';
    const shaRun = '3333333333333333333333333333333333333333';

    expect(deriveGitHubCorrelationKey('workflow_run.completed', { workflow_run: { head_sha: shaWf.toUpperCase() } })).toBe(shaWf);
    expect(deriveGitHubCorrelationKey('check_suite.completed', { check_suite: { head_sha: shaSuite } })).toBe(shaSuite);
    expect(deriveGitHubCorrelationKey('check_run.completed', { check_run: { head_sha: shaRun } })).toBe(shaRun);
    // Strict event-type scoping & SHA validation
    expect(deriveGitHubCorrelationKey('check_suite.completed', { workflow_run: { head_sha: shaWf } })).toBeUndefined();
    expect(deriveGitHubCorrelationKey('workflow_run.completed', { workflow_run: { head_sha: 'not-a-sha' } })).toBeUndefined();
    expect(deriveGitHubCorrelationKey('issues.opened', { workflow_run: { head_sha: shaWf } })).toBeUndefined();

    const docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const logger = new NoOpLogger();
    const eventBus = new InMemoryEventBus();
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const historyStore = new WebhookHistoryStore(docs);
    const connectionStore = new ConnectionStore({ docs });
    const eventInboxStore = new EventInboxStore({ docs, eventBus });

    const ghSecret = 'whsec_gh_corr_secret';
    const customSecret = 'whsec_custom_corr_secret';
    await connectionStore.create({
      connectionId: 'conn_gh_corr',
      tenantId: 'tenant-cloud',
      provider: 'github',
      enabled: true,
      auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      currentSecret: ghSecret,
      idempotencySource: { kind: 'header', path: 'x-github-delivery' },
      requireBodyHashCheck: true,
    });
    await connectionStore.create({
      connectionId: 'conn_custom_corr',
      tenantId: 'tenant-cloud',
      provider: 'custom',
      enabled: true,
      auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      currentSecret: customSecret,
      idempotencySource: { kind: 'header', path: 'x-delivery-id' },
      requireBodyHashCheck: true,
    });

    const bridge = createDurableWebhookBridge({ connectionStore, eventInboxStore });
    const app = Fastify({ logger: false });
    closers.push(async () => {
      await app.close();
    });
    await registerWebhookRoutes(app, {
      cache,
      broker,
      logger,
      manifests: [],
      historyStore,
      connections: bridge.connections,
      eventIngestor: bridge.eventIngestor,
    });
    await app.ready();

    const payload = JSON.stringify({
      action: 'completed',
      workflow_run: { head_sha: shaWf, conclusion: 'success' },
    });
    const ghRes = await app.inject({
      method: 'POST',
      url: '/webhooks/v1/conn_gh_corr',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'workflow_run',
        'x-github-delivery': 'gh-corr-1',
        'x-correlation-id': 'transport-req-1',
        'x-hub-signature-256': `sha256=${createHmac('sha256', ghSecret).update(payload).digest('hex')}`,
      },
      payload,
    });
    expect(ghRes.statusCode).toBe(202);
    const ghStored = await eventInboxStore.getEvent(ghRes.json<{ eventId: string }>().eventId);
    expect(ghStored?.event.correlationKey).toBe(shaWf);
    expect(ghStored?.event.correlationId).toBe('transport-req-1');
    expect((ghStored?.event.data as Record<string, unknown>).correlationKey).toBeUndefined();

    // Historical lookup finds the GitHub event by normalized head_sha
    const historical = await eventInboxStore.findRecentEvents({
      tenantId: 'tenant-cloud',
      eventType: 'workflow_run.completed',
      correlationKey: shaWf,
    });
    expect(historical.map((e) => e.eventId)).toEqual([ghStored?.eventId]);

    // Non-GitHub provider carrying identical payload shape must NOT derive GitHub SHA
    const customRes = await app.inject({
      method: 'POST',
      url: '/webhooks/v1/conn_custom_corr',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'workflow_run',
        'x-delivery-id': 'custom-corr-1',
        'x-correlation-id': 'transport-req-2',
        'x-hub-signature-256': `sha256=${createHmac('sha256', customSecret).update(payload).digest('hex')}`,
      },
      payload,
    });
    expect(customRes.statusCode).toBe(202);
    const customStored = await eventInboxStore.getEvent(customRes.json<{ eventId: string }>().eventId);
    expect(customStored?.event.correlationKey).toBeUndefined();
    expect(customStored?.event.correlationId).toBe('transport-req-2');
  });
});

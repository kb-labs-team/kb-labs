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
import { createDurableWebhookBridge } from '../webhook/durable-adapter.js';

describe('Durable webhook bridge integration (ADR-0069 Phase 0)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  // case: S-431.1
  // case: S-438.2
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
});

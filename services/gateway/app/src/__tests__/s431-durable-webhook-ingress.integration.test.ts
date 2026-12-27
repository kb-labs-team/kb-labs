/**
 * Integration tests for ADR-0071 durable webhook ingress & legacy idempotency fixes.
 *
 * Uses a real Fastify server, ResourceBroker + InMemoryRateLimitBackend,
 * InMemoryCache, and NoOpLogger (no hand-rolled logger/cache/broker mocks).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { ResourceBroker, InMemoryRateLimitBackend } from '@kb-labs/core-resource-broker';
import type { ManifestV3, WebhookHandlerDecl } from '@kb-labs/plugin-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { WebhookHistoryStore } from '../webhook/history-store.js';
import { WebhookSecretStore } from '../webhook/secret-store.js';
import { WebhookIdempotencyStore } from '../webhook/idempotency-store.js';
import { createAuthMiddleware } from '../auth/middleware.js';

// ── Mock globalDispatcher before importing router ──────────────────────────────

const { mockDispatcher } = vi.hoisted(() => {
  const mockDispatcher = {
    firstHostWithCapability: vi.fn(),
    call: vi.fn(),
  };
  return { mockDispatcher };
});

vi.mock('../hosts/dispatcher.js', () => ({
  globalDispatcher: mockDispatcher,
  HostCallDispatcher: vi.fn(),
}));

import {
  registerWebhookRoutes,
  extractIdempotencyKey,
  type IConnectionLookup,
  type IDurableEventIngestor,
  type DurableWebhookIngestInput,
  type DurableWebhookIngestResult,
  type WebhookConnectionRecord,
  type WebhookManifestEntry,
} from '../webhook/router.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const CURRENT_SECRET = 'whsec-current-secret-value';
const PREVIOUS_SECRET = 'whsec-previous-secret-value';
const CONN_ID = 'conn_github_ci_001';
const TENANT_ID = 'tenant-alpha';

function hmacSha256(body: Buffer | string, secret: string, prefix = 'sha256='): string {
  return `${prefix}${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function sha256Hex(body: Buffer | string): string {
  return createHash('sha256').update(body).digest('hex');
}

function makeConnection(overrides: Partial<WebhookConnectionRecord> = {}): WebhookConnectionRecord {
  return {
    connectionId: CONN_ID,
    tenantId: TENANT_ID,
    provider: 'github',
    enabled: true,
    auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
    currentSecret: CURRENT_SECRET,
    idempotencySource: 'headers["x-github-delivery"]',
    eventTypeHeader: 'x-github-event',
    defaultEventType: 'github.webhook',
    requireBodyHashCheck: true,
    sourceBindings: {
      installationId: '4242',
      repositoryIds: ['100200300'],
    },
    rateLimit: { requestsPerMinute: 60 },
    ...overrides,
  };
}

class InMemoryConnectionLookup implements IConnectionLookup {
  private readonly records = new Map<string, WebhookConnectionRecord>();

  set(record: WebhookConnectionRecord): void {
    this.records.set(record.connectionId, record);
  }

  async getById(connectionId: string): Promise<WebhookConnectionRecord | null> {
    return this.records.get(connectionId) ?? null;
  }
}

class InMemoryDurableEventIngestor implements IDurableEventIngestor {
  readonly accepted: Array<DurableWebhookIngestInput & { eventId: string }> = [];
  readonly byDelivery = new Map<string, string>();
  readonly byBodyHash = new Set<string>();
  nextError: Error | null = null;
  callCount = 0;

  async ingestWebhookEvent(input: DurableWebhookIngestInput): Promise<DurableWebhookIngestResult> {
    this.callCount++;
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }

    const deliveryKey = `${input.connection.connectionId}:${input.deliveryId}`;
    const existingEventId = this.byDelivery.get(deliveryKey);
    if (existingEventId) {
      return { status: 'duplicate', eventId: existingEventId };
    }

    if (input.connection.requireBodyHashCheck && this.byBodyHash.has(`${input.connection.connectionId}:${input.bodyHash}`)) {
      return { status: 'replay_rejected', reason: 'body_hash_already_seen' };
    }

    const eventId = `evt_${randomUUID()}`;
    this.byDelivery.set(deliveryKey, eventId);
    this.byBodyHash.add(`${input.connection.connectionId}:${input.bodyHash}`);
    this.accepted.push({ ...input, eventId });
    return { status: 'accepted', eventId };
  }
}

async function createTestApp(options: {
  connections?: IConnectionLookup;
  eventIngestor?: IDurableEventIngestor;
  manifests?: WebhookManifestEntry[];
  cache?: InMemoryCache;
  broker?: ResourceBroker;
  maxBodyBytes?: number;
}): Promise<{ app: FastifyInstance; cache: InMemoryCache; broker: ResourceBroker }> {
  const cache = options.cache ?? new InMemoryCache();
  const broker = options.broker ?? new ResourceBroker(new InMemoryRateLimitBackend());
  const app = Fastify({ logger: false });
  await registerWebhookRoutes(app, {
    cache,
    broker,
    logger: new NoOpLogger(),
    manifests: options.manifests ?? [],
    historyStore: new WebhookHistoryStore(createInMemoryDocumentDatabase()),
    connections: options.connections,
    eventIngestor: options.eventIngestor,
    maxBodyBytes: options.maxBodyBytes,
  });
  await app.ready();
  return { app, cache, broker };
}

function makeManifest(pluginId: string, handlers: WebhookHandlerDecl[]): ManifestV3 {
  return {
    schema: 'kb.plugin/3',
    id: pluginId,
    version: '1.0.0',
    webhooks: { handlers },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('S-440.1 — Durable webhook ingress without x-kb-namespace or connected hosts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Simulate 0 execution hosts connected.
    mockDispatcher.firstHostWithCapability.mockReturnValue(undefined);
    mockDispatcher.call.mockRejectedValue(new Error('should not dispatch to host'));
  });

  // case: S-440.1
  it('registers POST /webhooks/v1/:connectionId with empty manifests and enforces auth, bindings, replay protection, and durable 202 admission', async () => {
    const connections = new InMemoryConnectionLookup();
    connections.set(makeConnection());
    const ingestor = new InMemoryDurableEventIngestor();

    const { app } = await createTestApp({ connections, eventIngestor: ingestor, manifests: [] });
    try {
      const validPayload = JSON.stringify({
        action: 'completed',
        workflow_run: { id: 99, conclusion: 'failure' },
        installation: { id: 4242 },
        repository: { id: 100200300 },
      });

      // (a) Invalid HMAC signature -> 401 before touching durable inbox
      const resInvalidSig = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'del-invalid-sig',
          'x-hub-signature-256': hmacSha256(validPayload, 'wrong-secret'),
        },
        payload: validPayload,
      });
      expect(resInvalidSig.statusCode).toBe(401);
      expect(ingestor.callCount).toBe(0);

      // (b) Valid signature for unbound repository.id -> 403 before touching durable inbox
      const unboundRepoPayload = JSON.stringify({
        action: 'completed',
        installation: { id: 4242 },
        repository: { id: 999999999 },
      });
      const resUnboundRepo = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'del-unbound-repo',
          'x-hub-signature-256': hmacSha256(unboundRepoPayload, CURRENT_SECRET),
        },
        payload: unboundRepoPayload,
      });
      expect(resUnboundRepo.statusCode).toBe(403);
      expect(ingestor.callCount).toBe(0);

      // Valid signature for wrong installation.id -> 403 before touching durable inbox
      const unboundInstallPayload = JSON.stringify({
        action: 'completed',
        installation: { id: 7777 },
        repository: { id: 100200300 },
      });
      const resUnboundInstall = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'del-unbound-install',
          'x-hub-signature-256': hmacSha256(unboundInstallPayload, CURRENT_SECRET),
        },
        payload: unboundInstallPayload,
      });
      expect(resUnboundInstall.statusCode).toBe(403);
      expect(ingestor.callCount).toBe(0);

      // (d) Valid workflow_run.completed with NO x-kb-namespace and 0 hosts connected -> 202 Accepted
      const resAccepted = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'del-valid-001',
          'x-hub-signature-256': hmacSha256(validPayload, CURRENT_SECRET),
        },
        payload: validPayload,
      });
      expect(resAccepted.statusCode).toBe(202);
      const acceptedBody = resAccepted.json() as { status: string; eventId: string; correlationId: string };
      expect(acceptedBody.status).toBe('accepted');
      expect(acceptedBody.eventId).toMatch(/^evt_/);
      expect(typeof acceptedBody.correlationId).toBe('string');
      expect(acceptedBody.correlationId.length).toBeGreaterThan(0);

      expect(ingestor.accepted).toHaveLength(1);
      expect(ingestor.accepted[0]).toMatchObject({
        eventId: acceptedBody.eventId,
        eventType: 'workflow_run.completed',
        deliveryId: 'del-valid-001',
        bodyHash: sha256Hex(validPayload),
        correlationId: acceptedBody.correlationId,
      });
      expect(ingestor.accepted[0]?.connection.tenantId).toBe(TENANT_ID);
      expect(mockDispatcher.firstHostWithCapability).not.toHaveBeenCalled();

      // (c) Replayed signed payload with spoofed X-GitHub-Delivery -> 409 Conflict replay_detected
      const resReplay = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'del-spoofed-999',
          'x-hub-signature-256': hmacSha256(validPayload, CURRENT_SECRET),
        },
        payload: validPayload,
      });
      expect(resReplay.statusCode).toBe(409);
      expect(resReplay.json()).toMatchObject({
        status: 'replay_rejected',
        code: 'replay_detected',
        error: { code: 'KB_ACTIVITY_CONFLICT' },
      });
      expect(ingestor.accepted).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  // case: S-440.1
  it('returns 404 for unknown or disabled connection, 413 for oversized body, and 429 when rate limited', async () => {
    const connections = new InMemoryConnectionLookup();
    connections.set(makeConnection({ connectionId: 'conn_disabled', enabled: false }));
    connections.set(makeConnection({ connectionId: 'conn_tight', rateLimit: { requestsPerMinute: 1 }, maxBodyBytes: 128 }));
    const ingestor = new InMemoryDurableEventIngestor();

    const { app } = await createTestApp({ connections, eventIngestor: ingestor });
    try {
      const resMissing = await app.inject({
        method: 'POST',
        url: '/webhooks/v1/conn_unknown',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({}),
      });
      expect(resMissing.statusCode).toBe(404);

      const resDisabled = await app.inject({
        method: 'POST',
        url: '/webhooks/v1/conn_disabled',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({}),
      });
      expect(resDisabled.statusCode).toBe(404);

      const oversized = JSON.stringify({
        installation: { id: 4242 },
        repository: { id: 100200300 },
        padding: 'x'.repeat(256),
      });
      const resTooLarge = await app.inject({
        method: 'POST',
        url: '/webhooks/v1/conn_tight',
        headers: {
          'content-type': 'application/json',
          'x-github-delivery': 'del-big',
          'x-hub-signature-256': hmacSha256(oversized, CURRENT_SECRET),
        },
        payload: oversized,
      });
      expect(resTooLarge.statusCode).toBe(413);
      expect(ingestor.callCount).toBe(0);

      const small1 = JSON.stringify({ installation: { id: 4242 }, repository: { id: 100200300 }, n: 1 });
      const small2 = JSON.stringify({ installation: { id: 4242 }, repository: { id: 100200300 }, n: 2 });
      const resFirst = await app.inject({
        method: 'POST',
        url: '/webhooks/v1/conn_tight',
        headers: {
          'content-type': 'application/json',
          'x-github-delivery': 'del-rl-1',
          'x-hub-signature-256': hmacSha256(small1, CURRENT_SECRET),
        },
        payload: small1,
      });
      expect(resFirst.statusCode).toBe(202);

      const resRateLimited = await app.inject({
        method: 'POST',
        url: '/webhooks/v1/conn_tight',
        headers: {
          'content-type': 'application/json',
          'x-github-delivery': 'del-rl-2',
          'x-hub-signature-256': hmacSha256(small2, CURRENT_SECRET),
        },
        payload: small2,
      });
      expect(resRateLimited.statusCode).toBe(429);
      expect(resRateLimited.headers['retry-after']).toBeDefined();
    } finally {
      await app.close();
    }
  });

  // case: S-440.1
  it('enforces connection lookup, maxBodyBytes, prefix, and HMAC auth in preParsing before JSON.parse', async () => {
    const connections = new InMemoryConnectionLookup();
    connections.set(makeConnection({ maxBodyBytes: 64 }));
    connections.set(makeConnection({ connectionId: 'conn_paused', enabled: false }));
    const ingestor = new InMemoryDurableEventIngestor();

    const { app } = await createTestApp({ connections, eventIngestor: ingestor, manifests: [] });
    try {
      const malformed = '{unclosed-json-payload';

      // 1) Invalid/missing HMAC on malformed JSON -> 401 (never reaches JSON.parse -> 400)
      const resInvalid = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': hmacSha256(malformed, 'wrong-secret'),
        },
        payload: malformed,
      });
      expect(resInvalid.statusCode).toBe(401);
      expect(resInvalid.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });

      // 2) Valid hex digest missing required sha256= prefix -> 401
      const resNoPrefix = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': hmacSha256(malformed, CURRENT_SECRET, ''),
        },
        payload: malformed,
      });
      expect(resNoPrefix.statusCode).toBe(401);
      expect(resNoPrefix.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });

      // 3) Unknown or disabled connection on malformed JSON -> 404 (never reaches JSON.parse -> 400)
      for (const connId of ['conn_missing', 'conn_paused']) {
        const resNotFound = await app.inject({
          method: 'POST',
          url: `/webhooks/v1/${connId}`,
          headers: { 'content-type': 'application/json' },
          payload: malformed,
        });
        expect(resNotFound.statusCode).toBe(404);
        expect(resNotFound.json()).toMatchObject({ error: { code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' } });
      }

      // 4) Per-connection maxBodyBytes overflow with invalid JSON -> 413
      const oversizedInvalid = '{' + 'x'.repeat(200);
      const resTooLarge = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: { 'content-type': 'application/json' },
        payload: oversizedInvalid,
      });
      expect(resTooLarge.statusCode).toBe(413);

      // 5) Valid HMAC over malformed JSON passes preParsing auth and THEN JSON.parse returns 400
      const resValidSigMalformed = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': hmacSha256(malformed, CURRENT_SECRET),
        },
        payload: malformed,
      });
      expect(resValidSigMalformed.statusCode).toBe(400);
      expect(ingestor.callCount).toBe(0);
    } finally {
      await app.close();
    }
  });
});

describe('S-440.2 — Pre-persist failure retry, duplicate admission, and dual-secret rotation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatcher.firstHostWithCapability.mockReturnValue(undefined);
  });

  // case: S-440.2
  it('returns 503 on pre-persist ingestor failure without burning delivery key, admits retry with 202, and returns 200 duplicate afterwards', async () => {
    const connections = new InMemoryConnectionLookup();
    connections.set(makeConnection());
    const ingestor = new InMemoryDurableEventIngestor();

    const { app } = await createTestApp({ connections, eventIngestor: ingestor });
    try {
      const payload = JSON.stringify({
        installation: { id: 4242 },
        repository: { id: 100200300 },
        workflow_run: { id: 101, conclusion: 'failure' },
      });
      const headers = {
        'content-type': 'application/json',
        'x-github-event': 'workflow_run',
        'x-github-delivery': 'del-retry-001',
        'x-hub-signature-256': hmacSha256(payload, CURRENT_SECRET),
      };

      // Pre-persist failure
      ingestor.nextError = new Error('sqlite busy');
      const resFail = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers,
        payload,
      });
      expect(resFail.statusCode).toBe(503);
      expect(ingestor.accepted).toHaveLength(0);

      // Retry with same X-GitHub-Delivery succeeds with 202
      const resRetry = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers,
        payload,
      });
      expect(resRetry.statusCode).toBe(202);
      const retryBody = resRetry.json() as { status: string; eventId: string; correlationId: string };
      expect(retryBody.status).toBe('accepted');
      expect(ingestor.accepted).toHaveLength(1);

      // Post-admission duplicate returns 200 duplicate with same eventId
      const resDup = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers,
        payload,
      });
      expect(resDup.statusCode).toBe(200);
      expect(resDup.json()).toMatchObject({
        status: 'duplicate',
        eventId: retryBody.eventId,
      });
      expect(ingestor.accepted).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  // case: S-440.2
  it('supports HMAC and static secret rotation: current and unexpired previous succeed; expired previous returns 401', async () => {
    const connections = new InMemoryConnectionLookup();
    connections.set(
      makeConnection({
        connectionId: 'conn_hmac_active',
        previousSecret: PREVIOUS_SECRET,
        previousExpiresAt: Date.now() + 60_000,
      }),
    );
    connections.set(
      makeConnection({
        connectionId: 'conn_hmac_expired',
        previousSecret: PREVIOUS_SECRET,
        previousExpiresAt: Date.now() - 1_000,
      }),
    );
    connections.set(
      makeConnection({
        connectionId: 'conn_static_active',
        auth: { type: 'secret', header: 'x-webhook-secret' },
        previousSecret: PREVIOUS_SECRET,
        previousExpiresAt: Date.now() + 60_000,
      }),
    );
    connections.set(
      makeConnection({
        connectionId: 'conn_static_expired',
        auth: { type: 'secret', header: 'x-webhook-secret' },
        previousSecret: PREVIOUS_SECRET,
        previousExpiresAt: Date.now() - 1_000,
      }),
    );
    const ingestor = new InMemoryDurableEventIngestor();

    const { app } = await createTestApp({ connections, eventIngestor: ingestor });
    try {
      const makePayload = (seq: number) =>
        JSON.stringify({ installation: { id: 4242 }, repository: { id: 100200300 }, seq });

      const p1 = makePayload(1);
      expect(
        (await app.inject({
          method: 'POST',
          url: '/webhooks/v1/conn_hmac_active',
          headers: {
            'content-type': 'application/json',
            'x-github-delivery': 'd-1',
            'x-hub-signature-256': hmacSha256(p1, CURRENT_SECRET),
          },
          payload: p1,
        })).statusCode,
      ).toBe(202);

      const p2 = makePayload(2);
      expect(
        (await app.inject({
          method: 'POST',
          url: '/webhooks/v1/conn_hmac_active',
          headers: {
            'content-type': 'application/json',
            'x-github-delivery': 'd-2',
            'x-hub-signature-256': hmacSha256(p2, PREVIOUS_SECRET),
          },
          payload: p2,
        })).statusCode,
      ).toBe(202);

      const p3 = makePayload(3);
      expect(
        (await app.inject({
          method: 'POST',
          url: '/webhooks/v1/conn_hmac_expired',
          headers: {
            'content-type': 'application/json',
            'x-github-delivery': 'd-3',
            'x-hub-signature-256': hmacSha256(p3, PREVIOUS_SECRET),
          },
          payload: p3,
        })).statusCode,
      ).toBe(401);

      const p4 = makePayload(4);
      expect(
        (await app.inject({
          method: 'POST',
          url: '/webhooks/v1/conn_static_active',
          headers: {
            'content-type': 'application/json',
            'x-github-delivery': 'd-4',
            'x-webhook-secret': PREVIOUS_SECRET,
          },
          payload: p4,
        })).statusCode,
      ).toBe(202);

      const p5 = makePayload(5);
      expect(
        (await app.inject({
          method: 'POST',
          url: '/webhooks/v1/conn_static_expired',
          headers: {
            'content-type': 'application/json',
            'x-github-delivery': 'd-5',
            'x-webhook-secret': PREVIOUS_SECRET,
          },
          payload: p5,
        })).statusCode,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('Legacy webhook idempotency: header keys, instanceId isolation, and non-burning 503/500', () => {
  const PLUGIN_ID = 'ci-plugin';
  const EVENT = 'workflow_run';
  const NS = 'ns-legacy';
  const SECRET = 'legacy-secret';

  beforeEach(() => {
    vi.clearAllMocks();
    mockDispatcher.firstHostWithCapability.mockReturnValue('host-001');
    mockDispatcher.call.mockResolvedValue({ ok: true });
  });

  // case: S-440.2
  it('extracts idempotency keys from header syntax (case-insensitive) and body dot-paths', () => {
    expect(
      extractIdempotencyKey(
        { headers: { 'x-github-delivery': 'hdr-1' }, body: {} },
        'headers["X-GitHub-Delivery"]',
      ),
    ).toBe('hdr-1');
    expect(
      extractIdempotencyKey(
        { headers: { 'X-GitHub-Delivery': 'hdr-2' }, body: {} },
        "headers['x-github-delivery']",
      ),
    ).toBe('hdr-2');
    expect(
      extractIdempotencyKey(
        { headers: { 'x-github-delivery': 'hdr-3' }, body: {} },
        'headers.x-github-delivery',
      ),
    ).toBe('hdr-3');
    expect(
      extractIdempotencyKey(
        { headers: {}, body: { delivery: { id: 'body-4' } } },
        'delivery.id',
      ),
    ).toBe('body-4');
  });

  // case: S-440.2
  it('isolates WebhookIdempotencyStore keys by instanceId and supports release()', async () => {
    const store = new WebhookIdempotencyStore(new InMemoryCache());

    expect(await store.checkAndMark(NS, PLUGIN_ID, EVENT, 'k1', 'inst-a')).toBe(false);
    expect(await store.checkAndMark(NS, PLUGIN_ID, EVENT, 'k1', 'inst-b')).toBe(false);
    expect(await store.checkAndMark(NS, PLUGIN_ID, EVENT, 'k1', 'inst-a')).toBe(true);

    await store.release(NS, PLUGIN_ID, EVENT, 'k1', 'inst-a');
    expect(await store.checkAndMark(NS, PLUGIN_ID, EVENT, 'k1', 'inst-a')).toBe(false);
    // inst-b remains marked
    expect(await store.checkAndMark(NS, PLUGIN_ID, EVENT, 'k1', 'inst-b')).toBe(true);
  });

  // case: S-440.2
  it('does not burn header idempotency key on 503 offline host or 500 dispatch failure, and isolates multi-instance deliveries', async () => {
    const cache = new InMemoryCache();
    const secretStore = new WebhookSecretStore(cache);
    await secretStore.set(NS, PLUGIN_ID, EVENT, { current: SECRET }, 'inst-a');
    await secretStore.set(NS, PLUGIN_ID, EVENT, { current: SECRET }, 'inst-b');

    const manifest = makeManifest(PLUGIN_ID, [
      {
        event: EVENT,
        handler: './dist/handler.js#default',
        auth: { type: 'secret', header: 'x-webhook-secret' },
        multi: true,
        idempotencyKey: 'headers["x-github-delivery"]',
      },
    ]);

    const { app } = await createTestApp({
      cache,
      manifests: [{ pluginId: PLUGIN_ID, manifest, pluginRoot: '/plugins/ci-plugin' }],
    });
    try {
      // Offline host -> 503, must NOT burn key
      mockDispatcher.firstHostWithCapability.mockReturnValue(undefined);
      const resOffline = await app.inject({
        method: 'POST',
        url: `/webhooks/${PLUGIN_ID}/${EVENT}/inst-a`,
        headers: {
          'x-kb-namespace': NS,
          'x-webhook-secret': SECRET,
          'x-github-delivery': 'shared-del-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ event: 'ci' }),
      });
      expect(resOffline.statusCode).toBe(503);

      // Host comes online, sync dispatch fails -> 500, must release key
      mockDispatcher.firstHostWithCapability.mockReturnValue('host-001');
      mockDispatcher.call.mockRejectedValueOnce(new Error('transient error'));
      const resErr = await app.inject({
        method: 'POST',
        url: `/webhooks/${PLUGIN_ID}/${EVENT}/inst-a`,
        headers: {
          'x-kb-namespace': NS,
          'x-webhook-secret': SECRET,
          'x-github-delivery': 'shared-del-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ event: 'ci' }),
      });
      expect(resErr.statusCode).toBe(500);

      // Retry succeeds with 200 (not dropped as duplicate)
      mockDispatcher.call.mockResolvedValueOnce({ ok: true });
      const resOkA = await app.inject({
        method: 'POST',
        url: `/webhooks/${PLUGIN_ID}/${EVENT}/inst-a`,
        headers: {
          'x-kb-namespace': NS,
          'x-webhook-secret': SECRET,
          'x-github-delivery': 'shared-del-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ event: 'ci' }),
      });
      expect(resOkA.statusCode).toBe(200);
      expect((resOkA.json() as { status: string }).status).toBe('ok');

      // Same delivery key on inst-b is isolated and processed (not duplicate)
      mockDispatcher.call.mockResolvedValueOnce({ ok: true });
      const resOkB = await app.inject({
        method: 'POST',
        url: `/webhooks/${PLUGIN_ID}/${EVENT}/inst-b`,
        headers: {
          'x-kb-namespace': NS,
          'x-webhook-secret': SECRET,
          'x-github-delivery': 'shared-del-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ event: 'ci' }),
      });
      expect(resOkB.statusCode).toBe(200);
      expect((resOkB.json() as { status: string }).status).toBe('ok');

      // Repeat on inst-a is now a duplicate
      const resDupA = await app.inject({
        method: 'POST',
        url: `/webhooks/${PLUGIN_ID}/${EVENT}/inst-a`,
        headers: {
          'x-kb-namespace': NS,
          'x-webhook-secret': SECRET,
          'x-github-delivery': 'shared-del-1',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ event: 'ci' }),
      });
      expect(resDupA.statusCode).toBe(200);
      expect((resDupA.json() as { status: string }).status).toBe('duplicate');
    } finally {
      await app.close();
    }
  });

  // Regression for E2E WH-10a: durable webhook ingress with empty plugin manifests
  // must not register wildcard legacy /webhooks/:pluginId/:event routes that get
  // intercepted by the global auth gate as 401 instead of Fastify 404.
  it('returns 404 (not 401) for unknown legacy plugin webhooks when only durable ingress is active in secured mode', async () => {
    const cache = new InMemoryCache();
    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    const logger = new NoOpLogger();
    const historyStore = new WebhookHistoryStore(createInMemoryDocumentDatabase());
    const connections = new InMemoryConnectionLookup();
    connections.set(makeConnection());
    const eventIngestor = new InMemoryDurableEventIngestor();

    const app: FastifyInstance = Fastify({ logger: false });
    app.addHook(
      'onRequest',
      createAuthMiddleware(
        cache,
        { secret: 'test-jwt-secret-at-least-32-chars-long!' },
        { authEnabled: true, webhookManifests: [] },
      ),
    );
    await registerWebhookRoutes(app, {
      cache,
      broker,
      logger,
      manifests: [],
      historyStore,
      connections,
      eventIngestor,
    });
    await app.ready();

    try {
      const legacyUnknownRes = await app.inject({
        method: 'POST',
        url: `/webhooks/${encodeURIComponent('@nonexistent/plugin-xyz')}/no-such-event`,
        headers: {
          'content-type': 'application/json',
          'x-kb-namespace': 'e2e',
        },
        payload: JSON.stringify({ foo: 'bar' }),
      });
      expect(legacyUnknownRes.statusCode).toBe(404);

      const legacyMultiUnknownRes = await app.inject({
        method: 'POST',
        url: `/webhooks/${encodeURIComponent('@nonexistent/plugin-xyz')}/no-such-event/inst-1`,
        headers: {
          'content-type': 'application/json',
          'x-kb-namespace': 'e2e',
        },
        payload: JSON.stringify({ foo: 'bar' }),
      });
      expect(legacyMultiUnknownRes.statusCode).toBe(404);

      const payload = JSON.stringify({
        action: 'completed',
        installation: { id: 4242 },
        repository: { id: 100200300 },
      });
      const durableRes = await app.inject({
        method: 'POST',
        url: `/webhooks/v1/${CONN_ID}`,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'wh10a-durable-ok',
          'x-hub-signature-256': hmacSha256(payload, CURRENT_SECRET),
        },
        payload,
      });
      expect(durableRes.statusCode).toBe(202);
    } finally {
      await app.close();
    }
  });
});

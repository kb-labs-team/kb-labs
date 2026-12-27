/**
 * Integration tests for Telemetry Ingestion endpoint.
 *
 * Covers:
 *   POST /telemetry/v1/ingest
 *     - 401 without auth
 *     - 400 with invalid body
 *     - 400 with empty events array
 *     - 503 when analytics not configured
 *     - 200 single event ingest
 *     - 200 batch ingest (multiple events)
 *     - 200 with default timestamp when omitted
 *     - 422 when all events fail
 *     - Partial success (some accepted, some rejected)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { IAnalytics } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { JwtConfig } from '@kb-labs/gateway-auth';
import { hashHostToken } from '@kb-labs/gateway-core';
import { createAuthMiddleware } from '../auth/middleware.js';
import { registerTelemetryRoutes } from '../telemetry/routes.js';
import { registerGatewayUxErrorResponses } from '../ux-boundary.js';

// ── Mocks ─────────────────────────────────────────────────────────────────

const mockAnalytics: IAnalytics = {
  track: vi.fn(),
  identify: vi.fn(),
  flush: vi.fn(),
};

let analyticsEnabled = true;

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get analytics() { return analyticsEnabled ? mockAnalytics : undefined; },
  },
}));

const makeCache = () => new InMemoryCache();

const noopLogger = new NoOpLogger();

const stubJwtConfig: JwtConfig = { secret: 'test-secret' };
const TEST_TOKEN = 'test-telemetry-token';
const TEST_AUTH_HEADER = `Bearer ${TEST_TOKEN}`;

// ── Test app builder ──────────────────────────────────────────────────────

async function buildApp(opts: { uxErrors?: boolean } = {}): Promise<FastifyInstance> {
  const cache = makeCache();
  await cache.set(`host:token:${hashHostToken(TEST_TOKEN)}`, {
    hostId: 'host-test',
    namespaceId: 'ns-test',
  });

  const app = Fastify({ logger: false });
  if (opts.uxErrors) {
    registerGatewayUxErrorResponses(app);
  }
  await app.register(async function scope(s) {
    s.addHook('onRequest', createAuthMiddleware(cache, stubJwtConfig));
    registerTelemetryRoutes(s as any, noopLogger);
  });

  await app.ready();
  return app;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function makeIngestPayload(overrides: Record<string, unknown> = {}) {
  return {
    events: [
      {
        source: 'my-product',
        type: 'user.signup',
        payload: { plan: 'pro' },
      },
    ],
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('POST /telemetry/v1/ingest', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    analyticsEnabled = true;
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── Auth ──────────────────────────────────────────────────────────────

  it('returns 401 without auth token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      payload: makeIngestPayload(),
    });
    expect(res.statusCode).toBe(401);
  });

  // ── Validation ────────────────────────────────────────────────────────

  it('returns 400 with empty body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 with empty events array', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: { events: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when event missing required source field', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: { events: [{ type: 'test' }] }, // missing source
    });
    expect(res.statusCode).toBe(400);
  });

  // ── Analytics unavailable ─────────────────────────────────────────────

  it('returns 503 when analytics adapter not configured', async () => {
    analyticsEnabled = false;
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeIngestPayload(),
    });
    expect(res.statusCode).toBe(503);
  });

  // ── Happy path ────────────────────────────────────────────────────────

  it('ingests single event and calls analytics.track()', async () => {
    (mockAnalytics.track as any).mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeIngestPayload(),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.accepted).toBe(1);
    expect(body.rejected).toBe(0);

    expect(mockAnalytics.track).toHaveBeenCalledTimes(1);
    expect(mockAnalytics.track).toHaveBeenCalledWith(
      'user.signup',
      expect.objectContaining({
        _source: 'my-product',
        _tenantId: 'ns-test',
        plan: 'pro',
      }),
    );
  });

  it('ingests batch of multiple events', async () => {
    (mockAnalytics.track as any).mockResolvedValue(undefined);

    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: {
        events: [
          { source: 'api', type: 'request', payload: { path: '/a' } },
          { source: 'api', type: 'request', payload: { path: '/b' } },
          { source: 'api', type: 'error', payload: { code: 500 } },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.accepted).toBe(3);
    expect(body.rejected).toBe(0);
    expect(mockAnalytics.track).toHaveBeenCalledTimes(3);
  });

  it('uses current timestamp when event.timestamp is omitted', async () => {
    (mockAnalytics.track as any).mockResolvedValue(undefined);

    await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeIngestPayload(),
    });

    const trackCall = (mockAnalytics.track as any).mock.calls[0];
    expect(trackCall[1]._ts).toBeDefined();
    // Should be a valid ISO string
    expect(new Date(trackCall[1]._ts).getTime()).toBeGreaterThan(0);
  });

  it('passes tags as flat properties', async () => {
    (mockAnalytics.track as any).mockResolvedValue(undefined);

    await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: {
        events: [
          {
            source: 'my-app',
            type: 'deploy',
            tags: { env: 'prod', region: 'eu' },
            payload: { version: '1.2.3' },
          },
        ],
      },
    });

    expect(mockAnalytics.track).toHaveBeenCalledWith(
      'deploy',
      expect.objectContaining({
        env: 'prod',
        region: 'eu',
        version: '1.2.3',
      }),
    );
  });

  // ── Error handling ────────────────────────────────────────────────────

  it('returns 422 when all events fail', async () => {
    (mockAnalytics.track as any).mockRejectedValue(new Error('DB write failed'));

    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeIngestPayload(),
    });

    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.accepted).toBe(0);
    expect(body.rejected).toBe(1);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].message).toContain('DB write failed');
  });

  it('handles partial failure (some events succeed, some fail)', async () => {
    let callCount = 0;
    (mockAnalytics.track as any).mockImplementation(async () => {
      callCount++;
      if (callCount === 2) {throw new Error('Failed event 2');}
    });

    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: {
        events: [
          { source: 'app', type: 'ok1' },
          { source: 'app', type: 'fail' },
          { source: 'app', type: 'ok2' },
        ],
      },
    });

    expect(res.statusCode).toBe(200); // partial success = 200
    const body = res.json();
    expect(body.accepted).toBe(2);
    expect(body.rejected).toBe(1);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].index).toBe(1);
  });

  // case: S-380.3
  it('does not let caller tags or payload overwrite _tenantId, _source, or _ts', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: {
        events: [
          {
            source: 'real-source',
            type: 'user.action',
            timestamp: '2026-12-21T00:00:00.000Z',
            tags: { _tenantId: 'victim-tag-ns', _source: 'spoof-tag', _ts: '1999-01-01T00:00:00.000Z', env: 'prod' },
            payload: { _tenantId: 'victim-payload-ns', _source: 'spoof-payload', _ts: '2000-01-01T00:00:00.000Z', plan: 'pro' },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(mockAnalytics.track).toHaveBeenCalledTimes(1);
    const [, props] = (mockAnalytics.track as ReturnType<typeof vi.fn>).mock.calls[0] as [string, Record<string, unknown>];
    expect(props._tenantId).toBe('ns-test');
    expect(props._source).toBe('real-source');
    expect(props._ts).toBe('2026-12-21T00:00:00.000Z');
    expect(props.env).toBe('prod');
    expect(props.plan).toBe('pro');
  });

  // case: S-190.1
  it('accepts a batch of exactly 500 valid events', async () => {
    (mockAnalytics.track as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    const events = Array.from({ length: 500 }, (_, i) => ({
      source: 'batch-client',
      type: 'batch.event',
      payload: { seq: i },
    }));
    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: { events },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 500, rejected: 0 });
    expect(mockAnalytics.track).toHaveBeenCalledTimes(500);
  });

  // case: S-190.2
  it('rejects a batch of 501 events before ingestion with KB_RUNTIME_INPUT_INVALID', async () => {
    const uxApp = await buildApp({ uxErrors: true });
    try {
      const events = Array.from({ length: 501 }, (_, i) => ({
        source: 'batch-client',
        type: 'batch.event',
        payload: { seq: i },
      }));
      const res = await uxApp.inject({
        method: 'POST',
        url: '/telemetry/v1/ingest',
        headers: { authorization: TEST_AUTH_HEADER },
        payload: { events },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        ok: false,
        error: {
          code: 'KB_RUNTIME_INPUT_INVALID',
        },
      });
      expect(mockAnalytics.track).not.toHaveBeenCalled();
    } finally {
      await uxApp.close();
    }
  });
});

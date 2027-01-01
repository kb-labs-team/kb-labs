import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { createErrorEnvelope, getCatalogEntry } from '@kb-labs/core-platform';
import { InMemoryAnalyticsBuffer } from '@kb-labs/core-platform/inmemory';

const mockPlatform = vi.hoisted(() => ({ analytics: {} as object, cache: { get: vi.fn(), set: vi.fn() } }));

vi.mock('@kb-labs/core-runtime', () => ({ platform: mockPlatform }));

const BASE_CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: { origins: [], allowCredentials: true, profile: 'dev' },
  plugins: [],
  mockMode: false,
};

describe('registerAnalyticsRoutes', () => {
  let app: ReturnType<typeof Fastify> | undefined;

  beforeEach(() => {
    mockPlatform.analytics = {};
    mockPlatform.cache.get.mockResolvedValue(undefined);
    mockPlatform.cache.set.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('returns the catalogued unsupported-stats envelope and status', async () => {
    const { registerAnalyticsRoutes } = await import('../analytics.js');
    app = Fastify({ logger: false });
    await registerAnalyticsRoutes(app, BASE_CONFIG);

    const response = await app.inject({ method: 'GET', url: '/api/v1/analytics/stats' });
    const code = 'KB_ANALYTICS_STATS_UNSUPPORTED';
    const expectedError = createErrorEnvelope(code);

    expect(response.statusCode, response.body).toBe(getCatalogEntry(code).httpStatus);
    expect(response.json()).toEqual({ ok: false, error: expectedError });
  });

  // case: S-275.1
  it('returns the configured adapter stats persistence capability', async () => {
    const analytics = new InMemoryAnalyticsBuffer();
    await analytics.track('workflow.completed');
    mockPlatform.analytics = analytics;
    const { registerAnalyticsRoutes } = await import('../analytics.js');
    app = Fastify({ logger: false });
    await registerAnalyticsRoutes(app, BASE_CONFIG);

    const response = await app.inject({ method: 'GET', url: '/api/v1/analytics/stats' });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.totalEvents).toBe(1);
    expect(response.json().data.persistence).toMatchObject({ kind: 'ephemeral' });
    expect(response.json().data.persistence.notice).toEqual({
      message: createErrorEnvelope('KB_ANALYTICS_PERSISTENCE_VOLATILE').message,
      hint: createErrorEnvelope('KB_ANALYTICS_PERSISTENCE_VOLATILE').hint,
    });
  });

  // case: S-201.1
  it('excludes cross-project events by projectId and workspace and preserves pagination totals', async () => {
    const projectAEvent = {
      id: 'evt-a-1',
      schema: 'kb.v1' as const,
      type: 'workflow.run.created',
      ts: '2027-01-01T00:00:01.000Z',
      ingestTs: '2027-01-01T00:00:01.000Z',
      source: { product: 'kb-labs', version: '1.0.0' },
      runId: 'run-a-1',
      ctx: { projectId: 'prj_a', workspace: '/tmp/project-a' },
      payload: { runId: 'run-a-1' },
    };
    const projectAWorkspaceOnly = {
      id: 'evt-a-2',
      schema: 'kb.v1' as const,
      type: 'workflow.job.started',
      ts: '2027-01-01T00:00:02.000Z',
      ingestTs: '2027-01-01T00:00:02.000Z',
      source: { product: 'kb-labs', version: '1.0.0' },
      runId: 'run-a-1',
      ctx: { workspace: '/tmp/project-a/packages/app' },
      payload: { runId: 'run-a-1' },
    };
    const projectBById = {
      id: 'evt-b-1',
      schema: 'kb.v1' as const,
      type: 'workflow.run.created',
      ts: '2027-01-01T00:00:03.000Z',
      ingestTs: '2027-01-01T00:00:03.000Z',
      source: { product: 'kb-labs', version: '1.0.0' },
      runId: '0f2c24c8-c05e-4e5f-ad09-c0e6bd2093f1',
      ctx: { workspace: '/tmp/project-b' },
      payload: { projectId: 'prj_b', runId: '0f2c24c8-c05e-4e5f-ad09-c0e6bd2093f1' },
    };
    const projectBPrefixCollision = {
      id: 'evt-b-2',
      schema: 'kb.v1' as const,
      type: 'workflow.run.created',
      ts: '2027-01-01T00:00:04.000Z',
      ingestTs: '2027-01-01T00:00:04.000Z',
      source: { product: 'kb-labs', version: '1.0.0' },
      runId: 'run-b-2',
      ctx: { workspace: '/tmp/project-a-b' },
      payload: { runId: 'run-b-2' },
    };

    mockPlatform.analytics = {
      getEvents: vi.fn(async () => ({
        events: [projectAEvent, projectBById, projectAWorkspaceOnly, projectBPrefixCollision],
        total: 4,
        hasMore: false,
      })),
    };

    const { registerAnalyticsRoutes } = await import('../analytics.js');
    app = Fastify({ logger: false });
    await registerAnalyticsRoutes(app, BASE_CONFIG, {
      projectId: 'prj_a',
      projectRoot: '/tmp/project-a',
    });

    const page = await app.inject({ method: 'GET', url: '/api/v1/analytics/events?limit=1&offset=0' });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json().data).toEqual({
      events: [projectAEvent],
      total: 2,
      hasMore: true,
    });

    const all = await app.inject({ method: 'GET', url: '/api/v1/analytics/events' });
    expect(all.statusCode, all.body).toBe(200);
    expect(all.json().data.events.map((e: { id: string }) => e.id)).toEqual(['evt-a-1', 'evt-a-2']);
    expect(all.json().data.total).toBe(2);
    expect(all.json().data.hasMore).toBe(false);
    expect(all.body).not.toContain('0f2c24c8-c05e-4e5f-ad09-c0e6bd2093f1');
  });

  // case: S-201.1
  it('scopes the analytics stats cache key per project', async () => {
    const analytics = new InMemoryAnalyticsBuffer();
    await analytics.track('workflow.completed');
    mockPlatform.analytics = analytics;
    mockPlatform.cache.get.mockClear();
    mockPlatform.cache.set.mockClear();

    const { registerAnalyticsRoutes } = await import('../analytics.js');
    app = Fastify({ logger: false });
    await registerAnalyticsRoutes(app, BASE_CONFIG, {
      projectId: 'prj_alpha',
      projectRoot: '/tmp/alpha',
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1/analytics/stats' });
    expect(response.statusCode, response.body).toBe(200);
    expect(mockPlatform.cache.get).toHaveBeenCalledWith('analytics:stats:prj_alpha');
    expect(mockPlatform.cache.set).toHaveBeenCalledWith(
      'analytics:stats:prj_alpha',
      expect.anything(),
      60 * 1000,
    );
  });
});

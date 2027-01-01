/**
 * @module @kb-labs/rest-api-app/middleware/__tests__/rate-limit
 *
 * Tests for tenant-aware rate limiting middleware.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';

import { statusForHttpFailure } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  extractTenantId,
  createRateLimitMiddleware,
  registerTenantRateLimitMiddleware,
} from '../tenant-rate-limit';

interface TenantRateLimiter {
  checkLimit(tenantId: string, resource: string): Promise<RateLimitResult>;
}

interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

describe('extractTenantId', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.KB_TENANT_ID;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should extract tenant ID from X-Tenant-ID header', () => {
    const request = {
      headers: { 'x-tenant-id': 'acme-corp' },
    } as any;

    expect(extractTenantId(request)).toBe('acme-corp');
  });

  it('should fall back to KB_TENANT_ID env var when header is missing', () => {
    process.env.KB_TENANT_ID = 'env-tenant';

    const request = {
      headers: {},
    } as any;

    expect(extractTenantId(request)).toBe('env-tenant');
  });

  it('should use default when no header and no env var', () => {
    const request = {
      headers: {},
    } as any;

    expect(extractTenantId(request)).toBe('default');
  });

  it('should prefer header over env var', () => {
    process.env.KB_TENANT_ID = 'env-tenant';

    const request = {
      headers: { 'x-tenant-id': 'header-tenant' },
    } as any;

    expect(extractTenantId(request)).toBe('header-tenant');
  });
});

describe('createRateLimitMiddleware', () => {
  let app: ReturnType<typeof Fastify>;
  let mockRateLimiter: TenantRateLimiter;

  const createMockRateLimiter = (overrides: Partial<RateLimitResult> = {}): TenantRateLimiter => {
    const defaultResult: RateLimitResult = {
      allowed: true,
      limit: 100,
      remaining: 99,
      resetAt: Date.now() + 60000,
      ...overrides,
    };

    return {
      checkLimit: vi.fn().mockResolvedValue(defaultResult),
    } as any;
  };

  beforeEach(async () => {
    mockRateLimiter = createMockRateLimiter();
    app = Fastify({ logger: false });
  });

  afterEach(async () => {
    await app.close();
  });

  describe('allowed requests', () => {
    it('should allow request and add rate limit headers', async () => {
      mockRateLimiter = createMockRateLimiter({
        allowed: true,
        limit: 100,
        remaining: 95,
        resetAt: Date.now() + 60000,
      });

      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async () => ({ ok: true }));
      await app.ready();

      const response = await app.inject({
        method: 'GET',
        url: '/test',
        headers: { 'x-tenant-id': 'test-tenant' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['x-ratelimit-limit']).toBe('100');
      expect(response.headers['x-ratelimit-remaining']).toBe('95');
      expect(response.headers['x-ratelimit-reset']).toBeDefined();

      expect(mockRateLimiter.checkLimit).toHaveBeenCalledWith('test-tenant', 'requests');
    });

    it('should store tenantId in request context', async () => {
      let capturedTenantId: string | undefined;

      mockRateLimiter = createMockRateLimiter({ allowed: true });
      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async (request: FastifyRequest) => {
        capturedTenantId = (request as any).tenantId;
        return { tenantId: capturedTenantId };
      });

      await app.ready();

      await app.inject({
        method: 'GET',
        url: '/test',
        headers: { 'x-tenant-id': 'captured-tenant' },
      });

      expect(capturedTenantId).toBe('captured-tenant');
    });
  });

  describe('rate limited requests', () => {
    it('should return 429 when rate limit exceeded', async () => {
      const resetAt = Date.now() + 30000; // 30 seconds from now

      mockRateLimiter = createMockRateLimiter({
        allowed: false,
        limit: 100,
        remaining: 0,
        resetAt,
      });

      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async () => ({ ok: true }));
      await app.ready();

      const response = await app.inject({
        method: 'GET',
        url: '/test',
        headers: { 'x-tenant-id': 'limited-tenant' },
      });

      expect(response.statusCode).toBe(429);

      const body = response.json();
      expect(body).toMatchObject({
        ok: false,
        error: {
          code: 'KB_RUNTIME_RATE_LIMITED',
          details: {
            retryAfter: expect.stringMatching(/^\d+s$/),
          },
        },
      });
      expect(statusForHttpFailure(body, 429)).toBe(429);
    });

    it('should include Retry-After header when rate limited', async () => {
      const resetAt = Date.now() + 45000; // 45 seconds from now

      mockRateLimiter = createMockRateLimiter({
        allowed: false,
        resetAt,
      });

      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async () => ({ ok: true }));
      await app.ready();

      const response = await app.inject({
        method: 'GET',
        url: '/test',
      });

      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBeDefined();

      const retryAfter = parseInt(response.headers['retry-after'] as string, 10);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(45);
    });

    it('should still include rate limit headers when limited', async () => {
      mockRateLimiter = createMockRateLimiter({
        allowed: false,
        limit: 50,
        remaining: 0,
        resetAt: Date.now() + 60000,
      });

      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async () => ({ ok: true }));
      await app.ready();

      const response = await app.inject({
        method: 'GET',
        url: '/test',
      });

      expect(response.headers['x-ratelimit-limit']).toBe('50');
      expect(response.headers['x-ratelimit-remaining']).toBe('0');
    });
  });

  describe('tenant isolation', () => {
    it('should check rate limit for each tenant separately', async () => {
      mockRateLimiter = createMockRateLimiter({ allowed: true });
      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async () => ({ ok: true }));
      await app.ready();

      // First tenant
      await app.inject({
        method: 'GET',
        url: '/test',
        headers: { 'x-tenant-id': 'tenant-a' },
      });

      // Second tenant
      await app.inject({
        method: 'GET',
        url: '/test',
        headers: { 'x-tenant-id': 'tenant-b' },
      });

      expect(mockRateLimiter.checkLimit).toHaveBeenCalledTimes(2);
      expect(mockRateLimiter.checkLimit).toHaveBeenCalledWith('tenant-a', 'requests');
      expect(mockRateLimiter.checkLimit).toHaveBeenCalledWith('tenant-b', 'requests');
    });
  });

  describe('default tenant', () => {
    it('should use default tenant when no header provided', async () => {
      mockRateLimiter = createMockRateLimiter({ allowed: true });
      const middleware = createRateLimitMiddleware(mockRateLimiter);
      app.addHook('preHandler', middleware);

      app.get('/test', async () => ({ ok: true }));
      await app.ready();

      await app.inject({
        method: 'GET',
        url: '/test',
      });

      expect(mockRateLimiter.checkLimit).toHaveBeenCalledWith('default', 'requests');
    });
  });

  describe('allowlist and local default tier', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = { ...originalEnv };
      delete process.env.KB_TENANT_DEFAULT_TIER;
      delete process.env.KB_SECURED_MODE;
      delete process.env.KB_TOPOLOGY;
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it('bypasses rate limiting for health, registry, and log stream endpoints', async () => {
      const limiter = createMockRateLimiter({ allowed: false, limit: 1, remaining: 0 });
      app.addHook('preHandler', createRateLimitMiddleware(limiter));
      for (const route of [
        '/health',
        '/api/v1/health',
        '/api/v1/ready',
        '/api/v1/observability/health',
        '/api/v1/studio/registry',
        '/api/v1/logs/stream',
      ]) {
        app.get(route, async () => ({ ok: true }));
      }
      await app.ready();

      for (const route of [
        '/health',
        '/api/v1/health',
        '/api/v1/ready',
        '/api/v1/observability/health',
        '/api/v1/studio/registry',
        '/api/v1/logs/stream?follow=true',
      ]) {
        const res = await app.inject({ method: 'GET', url: route });
        expect(res.statusCode, route).toBe(200);
      }
      expect(limiter.checkLimit).not.toHaveBeenCalled();
    });

    it('defaults unknown tenants to enterprise in local mode and free in secured mode', async () => {
      const localApp: ReturnType<typeof Fastify> = Fastify({ logger: false });
      registerTenantRateLimitMiddleware(localApp, new InMemoryCache(), new NoOpLogger());
      localApp.get('/api/v1/test', async () => ({ ok: true }));
      await localApp.ready();
      const localRes = await localApp.inject({ method: 'GET', url: '/api/v1/test', headers: { 'x-tenant-id': 'local' } });
      expect(Number(localRes.headers['x-ratelimit-limit'])).toBeGreaterThan(100);
      await localApp.close();

      process.env.KB_SECURED_MODE = 'true';
      const securedApp: ReturnType<typeof Fastify> = Fastify({ logger: false });
      registerTenantRateLimitMiddleware(securedApp, new InMemoryCache(), new NoOpLogger());
      securedApp.get('/api/v1/test', async () => ({ ok: true }));
      await securedApp.ready();
      const securedRes = await securedApp.inject({ method: 'GET', url: '/api/v1/test', headers: { 'x-tenant-id': 'tenant-x' } });
      expect(securedRes.headers['x-ratelimit-limit']).toBe('100');
      await securedApp.close();
    });
  });

  describe('fail-open on cache/broker errors', () => {
    it('logs a warning and fails open instead of returning 500 when cache throws', async () => {
      const cache = new InMemoryCache();
      vi.spyOn(cache, 'get').mockRejectedValue(new Error('broker socket closed'));
      const logger = new NoOpLogger();
      const warnSpy = vi.spyOn(logger, 'warn');

      registerTenantRateLimitMiddleware(app, cache, logger);
      app.get('/api/v1/logs/stream', async () => ({ ok: true, stream: true }));
      app.get('/api/v1/activity/list', async () => ({ ok: true, items: [] }));
      await app.ready();

      const logsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/stream',
        headers: { 'x-tenant-id': 'tenant-degraded' },
      });
      const activityRes = await app.inject({
        method: 'GET',
        url: '/api/v1/activity/list',
        headers: { 'x-tenant-id': 'tenant-degraded' },
      });

      expect(logsRes.statusCode).toBe(200);
      expect(logsRes.json()).toEqual({ ok: true, stream: true });
      expect(activityRes.statusCode).toBe(200);
      expect(activityRes.json()).toEqual({ ok: true, items: [] });
      expect(warnSpy).toHaveBeenCalledWith(
        'Tenant rate limit check failed; failing open',
        expect.objectContaining({
          tenantId: 'tenant-degraded',
          error: 'broker socket closed',
        }),
      );
    });
  });
});

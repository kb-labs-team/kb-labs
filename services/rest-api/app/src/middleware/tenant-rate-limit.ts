/**
 * @module @kb-labs/rest-api-app/middleware/tenant-rate-limit
 * Wires TenantRateLimiter (backed by platform.cache) into Fastify.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  createErrorEnvelope,
  type ICache,
  type ILogger,
} from '@kb-labs/core-platform';
import { createUxFailureResult } from '@kb-labs/core-platform/ux-result';
import { TenantRateLimiter, getDefaultTenantTier, type TenantTier } from '@kb-labs/core-tenant';

const RATE_LIMIT_ALLOWLIST = new Set([
  '/health',
  '/api/v1/health',
  '/api/v1/ready',
  '/api/v1/observability/health',
  '/api/v1/studio/registry',
  '/api/v1/logs/stream',
]);

function resolveDefaultTenantTier(): TenantTier {
  if (process.env.KB_TENANT_DEFAULT_TIER) {
    return getDefaultTenantTier();
  }
  const isSecured = process.env.KB_SECURED_MODE === 'true' || process.env.KB_TOPOLOGY === 'secured';
  return isSecured ? getDefaultTenantTier() : 'enterprise';
}

interface TenantRateLimiterLike {
  checkLimit(tenantId: string, resource: string): Promise<{
    allowed: boolean;
    limit: number;
    remaining: number;
    resetAt: number;
  }>;
}

export function extractTenantId(request: FastifyRequest): string {
  return (
    (request.headers['x-tenant-id'] as string) ||
    process.env.KB_TENANT_ID ||
    'default'
  );
}

export function createRateLimitMiddleware(
  rateLimiter: TenantRateLimiterLike,
  logger?: Pick<ILogger, 'warn'>,
) {
  return async function rateLimitMiddleware(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const pathname = (request.url ?? '').split('?')[0] ?? '';
    if (RATE_LIMIT_ALLOWLIST.has(pathname)) {
      return;
    }

    const tenantId = extractTenantId(request);
    request.tenantId = tenantId;

    let result: Awaited<ReturnType<TenantRateLimiterLike['checkLimit']>>;
    try {
      result = await rateLimiter.checkLimit(tenantId, 'requests');
    } catch (error) {
      logger?.warn('Tenant rate limit check failed; failing open', {
        tenantId,
        method: request.method,
        url: request.url,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    reply.header('X-RateLimit-Limit', result.limit);
    reply.header('X-RateLimit-Remaining', result.remaining);
    reply.header('X-RateLimit-Reset', result.resetAt);

    if (!result.allowed) {
      const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
      reply.header('Retry-After', retryAfter);
      return reply.code(429).send(
        createUxFailureResult(
          createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
            details: { retryAfter: `${retryAfter}s` },
            correlationId: String(request.id || ''),
          }),
        ),
      );
    }
  };
}

/**
 * Register tenant-aware rate limiting as a global preHandler hook.
 *
 * Uses platform.cache as the backing store — same adapter that all other
 * platform components use (memory in dev, Redis in prod, etc.).
 *
 * When KB_TENANT_DEFAULT_TIER is set, it controls the default tier for all
 * unconfigured tenants. Otherwise local single-user deployments default to
 * 'enterprise' so interactive Studio polling never trips a 100 req/min limit,
 * while secured/multi-tenant deployments keep the 'free' default.
 */
export function registerTenantRateLimitMiddleware(
  server: FastifyInstance,
  cache: ICache,
  logger?: Pick<ILogger, 'warn'>,
): void {
  const defaultTier = resolveDefaultTenantTier();
  const limiter = new TenantRateLimiter(cache, undefined, defaultTier);
  limiter.setTier('default', defaultTier);
  const handler = createRateLimitMiddleware(limiter, logger);
  server.addHook('preHandler', handler);
}

export { TenantRateLimiter };

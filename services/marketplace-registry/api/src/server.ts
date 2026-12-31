import { type FastifyInstance, type FastifyError } from 'fastify';
import multipart from '@fastify/multipart';
import {
  HttpObservabilityCollector,
  createDaemonServer,
  createServiceReadyResponse,
  redactHttpUrl,
  type ObservabilityCollectorLike,
} from '@kb-labs/shared-http';
import type { ILogger } from '@kb-labs/core-platform';
import type { ServiceHealthStatus, ObservabilityCheckStatus } from '@kb-labs/core-contracts';
import type { RegistryService } from '@kb-labs/marketplace-registry-core';
import { registerPackageRoutes } from './routes/packages.js';
import { createRegistryAuthMiddleware } from './auth-middleware.js';

export interface RegistryServerOptions {
  port?: number;
  host?: string;
  logger: ILogger;
  registry: RegistryService;
  internalSecret?: string;
  /** Maximum multipart upload file size in bytes (default: 50 MB). */
  maxUploadBytes?: number;
  /** Per-author mutation requests allowed per minute (0 disables; default: 20). */
  maxMutationsPerAuthorPerMinute?: number;
}

/**
 * Wraps HttpObservabilityCollector to satisfy ObservabilityCollectorLike.
 * The buildHealth() no-arg call from createDaemonServer routes uses a fixed
 * "service registered" check — the same information the original routes conveyed.
 */
function wrapObservability(collector: HttpObservabilityCollector): ObservabilityCollectorLike {
  return {
    register: (server: FastifyInstance) => collector.register(server),
    buildDescribe: () => collector.buildDescribe(),
    renderPrometheusMetrics: (status: string, extra?: string[]) => collector.renderPrometheusMetrics(status as ServiceHealthStatus, extra),
    buildHealth: (_params?: Record<string, unknown>) =>
      collector.buildHealth({
        status: 'healthy' as ServiceHealthStatus,
        checks: [{ id: 'registry-service', status: 'ok' as ObservabilityCheckStatus, message: 'Registry service registered' }],
        meta: { serviceHealthEndpoint: '/health' },
      }),
  };
}

export async function createRegistryServer(opts: RegistryServerOptions): Promise<FastifyInstance> {
  const {
    logger,
    registry,
    internalSecret,
    maxUploadBytes = 50 * 1024 * 1024,
    maxMutationsPerAuthorPerMinute = 20,
  } = opts;

  const collector = new HttpObservabilityCollector({
    serviceId: 'marketplace-registry',
    serviceType: 'http-api',
    version: '0.1.0',
    logsSource: 'marketplace-registry',
  });
  const observability = wrapObservability(collector);

  const server = await createDaemonServer({
    serviceId: 'marketplace-registry',
    logger,
    observability,
    onRequest: createRegistryAuthMiddleware(internalSecret),
    // The Gateway's trusted service identity may probe health; Registry APIs and
    // the other operational routes still require an authenticated user identity.
    standardRouteConfig: { registryAccess: 'user' },
    healthRouteConfig: { registryAccess: 'public' },
    // Preserve the legacy /health contract { status:'ok', service, ts } — e2e RG-H01.
    healthResponse: () => ({ status: 'ok', service: 'marketplace-registry', ts: Date.now() }),
    // /ready must return { ready, components } — e2e RG-H02 asserts body.ready === true.
    readyCheck: () =>
      createServiceReadyResponse({
        ready: true,
        components: { registryService: { ready: true } },
      }),
    openapi: {
      title: 'KB Labs Marketplace Registry',
      description: 'Public registry for KB Labs plugins and adapters',
    },
    setErrorHandler: (app) => {
      app.setErrorHandler((err: FastifyError, request, reply) => {
        const code: string = (err as FastifyError & { code?: string }).code ?? 'UNKNOWN';

        const hint = (err as FastifyError & { hint?: string }).hint;
        const retryAfterRaw = (err as FastifyError & { retryAfter?: number }).retryAfter;
        if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'TARBALL_TOO_LARGE') {
          return reply.code(422).send({ error: 'UnprocessableEntity', code: 'TARBALL_TOO_LARGE', message: err.message, ...(hint ? { hint } : {}) });
        }
        if (
          code === 'FST_PARTS_LIMIT'
          || code === 'FST_FILES_LIMIT'
          || code === 'FST_FIELDS_LIMIT'
          || code === 'FST_FIELD_LIMIT'
        ) {
          return reply.code(422).send({ error: 'UnprocessableEntity', code: 'INVALID_METADATA', message: err.message });
        }
        if (code === 'PACKAGE_NOT_FOUND' || code === 'VERSION_NOT_FOUND') {
          return reply.code(404).send({ error: 'NotFound', code, message: err.message });
        }
        if (code === 'VERSION_ALREADY_EXISTS' || code === 'CHANNEL_REVISION_CONFLICT') {
          return reply.code(409).send({ error: 'Conflict', code, message: err.message, ...(hint ? { hint } : {}) });
        }
        if (
          code === 'INVALID_MANIFEST'
          || code === 'INVALID_METADATA'
          || code === 'INVALID_CHANNEL'
          || code === 'ARCHIVE_INVALID'
          || code === 'QUOTA_EXCEEDED'
        ) {
          return reply.code(422).send({ error: 'UnprocessableEntity', code, message: err.message, ...(hint ? { hint } : {}) });
        }
        if (code === 'RATE_LIMITED') {
          const retryAfter = typeof retryAfterRaw === 'number' && Number.isFinite(retryAfterRaw)
            ? Math.max(1, Math.ceil(retryAfterRaw))
            : 60;
          reply.header('Retry-After', String(retryAfter));
          return reply.code(429).send({
            error: 'TooManyRequests',
            code,
            message: err.message,
            retryAfter,
            ...(hint ? { hint } : {}),
          });
        }
        if (code === 'REGISTRY_CAPACITY_EXCEEDED') {
          return reply.code(507).send({ error: 'InsufficientStorage', code, message: err.message, ...(hint ? { hint } : {}) });
        }
        if (code === 'REGISTRY_PUBLISH_SUSPENDED') {
          return reply.code(503).send({ error: 'ServiceUnavailable', code, message: err.message, ...(hint ? { hint } : {}) });
        }
        if (code === 'FORBIDDEN' || code === 'VERSION_YANKED' || code === 'OFFICIAL_NAMESPACE_FORBIDDEN' || code === 'PUBLISHER_PERMISSION_REQUIRED') {
          return reply.code(403).send({ error: 'Forbidden', code, message: err.message, ...(hint ? { hint } : {}) });
        }
        if (err.statusCode === 401) {
          return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED', message: err.message });
        }
        // Unhandled error — log full stack so failures surface in service logs.
        logger.error('Unhandled registry error', err, {
          route: `${request.method} ${redactHttpUrl(request.url)}`,
          code,
        });
        return reply.code(500).send({ error: 'InternalServerError', code, message: err.message });
      });
    },
    registerRoutes: async (app) => {
      await app.register(multipart, {
        limits: {
          fileSize: maxUploadBytes,
          files: 1,
          fields: 4,
          fieldSize: 512 * 1024,
          parts: 5,
        },
      });

      app.decorate('registry', registry);
      app.decorate('observability', collector);

      await collector.observeOperation('marketplace-registry.bootstrap', () =>
        registerPackageRoutes(app, registry, {
          maxUploadBytes,
          maxMutationsPerAuthorPerMinute,
        }),
      );
    },
  });

  return server;
}

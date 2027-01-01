/**
 * @module @kb-labs/rest-api-app/routes
 * Route registration
 */

import type { FastifyInstance } from 'fastify';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import { QuotaGovernanceEngine, type ICronManager, type IServiceTransport } from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';

type RedisStatus = {
  enabled: boolean;
  healthy: boolean;
  roles: { publisher?: string | null; subscriber?: string | null; cache?: string | null };
};
import { platform } from '@kb-labs/core-runtime';
import { EventHub } from '../events/hub';
import { registerEventRoutes } from './events';
import { registerHealthRoutes } from './health';
import { registerOpenAPIRoutes } from './openapi';
import { registerMetricsRoutes } from './metrics';
import { registerPluginRoutes, registerPluginSnapshotRoutes } from './plugins';
import { registerProjectCommandExecutionRoute } from './command-execution.js';
import { registerProjectActivityRoutes } from './activity.js';
import { registerWorkflowRoutes } from './workflows';
import { registerJobsRoutes } from './jobs';
import { registerCacheRoutes } from './cache';
import { registerObservabilityRoutes } from './observability';
import { registerAnalyticsRoutes } from './analytics';
import { registerAdaptersRoutes } from './adapters';
import { registerLogRoutes } from './logs';
import { registerPlatformRoutes } from './platform';
import { executionBillingRegistry, registerExecutionWorkersRoutes } from './execution-workers.js';
import { registerAdapterCallRoutes } from './adapter-call';
import { registerDebugRoutes, registerRouteCollector } from './debug';
import type { ReadinessState } from './readiness';
import { isReady, resolveReadinessReason } from './readiness';
import { metricsCollector } from '../middleware/metrics.js';
import { HistoricalMetricsCollector } from '../daemon/metrics';

function normalizeBasePath(basePath?: string): string {
  if (!basePath || basePath === '/') {
    return '';
  }
  return basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
}

/**
 * Register all routes
 */
export async function registerRoutes(
  server: FastifyInstance,
  config: RestApiConfig,
  repoRoot: string,
  registry: IEntityRegistry,
  projectExecution?: { projectId?: string; projectRoot: string; platformRoot: string; runtimeToken?: string; serviceManifests?: readonly import('@kb-labs/plugin-contracts').ServiceManifest[] },
): Promise<void> {
  // Register route collector hook FIRST, before any routes are registered
  // This allows us to collect all routes for the /routes endpoint
  registerRouteCollector(server);

  if (projectExecution) {
    await registerProjectCommandExecutionRoute(server, { registry, ...projectExecution });
    await registerProjectActivityRoutes(server, { projectId: projectExecution.projectId, documentDatabase: platform.documentDatabase, config: platform.config,
      transport: platform.getAdapter<IServiceTransport>('serviceTransport'), manifests: projectExecution.serviceManifests });
  }

  const initialSnapshot = registry.snapshot();
  const initialRedisStatus = ('getRedisStatus' in registry && typeof (registry as { getRedisStatus?: () => RedisStatus }).getRedisStatus === 'function')
    ? (registry as { getRedisStatus: () => RedisStatus }).getRedisStatus()
    : undefined;
  const initialRedisStates = {
    publisher: initialRedisStatus?.roles.publisher ?? null,
    subscriber: initialRedisStatus?.roles.subscriber ?? null,
    cache: initialRedisStatus?.roles.cache ?? null,
  };

  const registryLoaded =
    !initialSnapshot.partial && !initialSnapshot.stale;

  const readiness: ReadinessState = {
    cliApiInitialized: true,
    registryLoaded,
    registryPartial: initialSnapshot.partial,
    registryStale: initialSnapshot.stale,
    pluginRoutesMounted: false,
    pluginMountInProgress: true,
    pluginRoutesCount: 0,
    pluginRouteErrors: 0,
    pluginRouteFailures: [],
    lastPluginMountTs: null,
    pluginRoutesLastDurationMs: null,
    redisEnabled: initialRedisStatus?.enabled ?? false,
    redisConnected: initialRedisStatus?.healthy ?? true,
    redisStates: initialRedisStates,
  };

  const handleRedisUpdate = (status: RedisStatus) => {
    metricsCollector.recordRedisStatus(status);
    if (!readiness.redisEnabled && status.enabled) {
      platform.logger.info('Redis support enabled', { redis: status });
    }
    if (readiness.redisConnected !== status.healthy) {
      const message = 'Redis health status changed';
      if (status.healthy) {
        platform.logger.info(message, { redis: status });
      } else {
        platform.logger.warn(message, { redis: status });
      }
    }
    const prevStates = readiness.redisStates;
    if (
      prevStates.publisher !== (status.roles.publisher ?? null) ||
      prevStates.subscriber !== (status.roles.subscriber ?? null) ||
      prevStates.cache !== (status.roles.cache ?? null)
    ) {
      platform.logger.info('Redis role state changed', { redis: status.roles });
    }
  };

  if (initialRedisStatus) {
    handleRedisUpdate(initialRedisStatus);
  }
  server.kbReadiness = readiness;

  const eventHub = server.kbEventHub ?? new EventHub();
  server.kbEventHub = eventHub;

  const broadcastState = async (): Promise<void> => {
    const pluginsSnapshot = metricsCollector.getLastPluginMountSnapshot();
    const redisStatus = ('getRedisStatus' in registry && typeof (registry as { getRedisStatus?: () => RedisStatus }).getRedisStatus === 'function')
      ? (registry as { getRedisStatus: () => RedisStatus }).getRedisStatus()
      : undefined;
    if (redisStatus) {
      handleRedisUpdate(redisStatus);
      readiness.redisEnabled = redisStatus.enabled;
      readiness.redisConnected = redisStatus.healthy;
      readiness.redisStates = {
        publisher: redisStatus.roles.publisher ?? null,
        subscriber: redisStatus.roles.subscriber ?? null,
        cache: redisStatus.roles.cache ?? null,
      };
    }
    try {
      const snapshot = registry.snapshot();
      eventHub.publish({
        type: 'registry',
        rev: snapshot.rev,
        generatedAt: snapshot.generatedAt,
        partial: snapshot.partial,
        stale: snapshot.stale,
        expiresAt: snapshot.expiresAt ?? null,
        ttlMs: snapshot.ttlMs ?? null,
        checksum: snapshot.checksum ?? undefined,
        checksumAlgorithm: snapshot.checksumAlgorithm,
        previousChecksum: snapshot.previousChecksum ?? null,
      });
    } catch (error) {
      platform.logger.warn('Failed to publish registry snapshot event', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      const health = await registry.getSystemHealth();
      const ready = isReady(readiness);
      const reason = resolveReadinessReason(readiness);
      eventHub.publish({
        type: 'health',
        status: health.status,
        ts: health.ts,
        ready,
        reason,
        registryPartial: readiness.registryPartial,
        registryStale: readiness.registryStale,
        registryLoaded: readiness.registryLoaded,
        pluginsMounted: pluginsSnapshot?.succeeded ?? 0,
        pluginsFailed: pluginsSnapshot?.failed ?? 0,
        pluginMountInProgress: readiness.pluginMountInProgress,
        pluginRoutesMounted: readiness.pluginRoutesMounted,
        lastPluginMountTs: readiness.lastPluginMountTs ?? null,
        pluginRoutesLastDurationMs: readiness.pluginRoutesLastDurationMs ?? null,
        redisEnabled: readiness.redisEnabled,
        redisHealthy: readiness.redisConnected,
        redisStates: readiness.redisStates,
      });
    } catch (error) {
      platform.logger.warn('Failed to publish health event', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  await broadcastState();

  const runMount = async (): Promise<void> => {
    try {
      await registerPluginRoutes(server, config, repoRoot, registry, readiness, projectExecution?.projectId);
    } finally {
      await broadcastState();
    }
  };

  // Initial mount - wait for completion before server starts listening
  platform.logger.info('Starting initial plugin route mounting');
  try {
    await runMount();
    platform.logger.info('Plugin route mounting completed');
  } catch (error) {
    platform.logger.error(
      'Plugin route mounting failed',
      error instanceof Error ? error : new Error(String(error))
    );
  }

  const basePath = normalizeBasePath(config.basePath);

  await registerHealthRoutes(server, config, registry, readiness);

  await registerOpenAPIRoutes(server, registry);

  registerMetricsRoutes(server, config);

  await registerPluginSnapshotRoutes(server, config, registry, projectExecution?.projectId);

  // Workflow SSE streaming (long-lived connections that can't go through plugin execution)
  // All CRUD operations are handled by the project-scoped workflow service route.
  await registerWorkflowRoutes(server, config);

  // Register jobs management endpoints (scheduled jobs)
  const cronManager = (platform as { cron?: ICronManager }).cron ?? null;
  await registerJobsRoutes(server, config, cronManager);

  const platformServices = platform;

  await registerCacheRoutes(server, config, registry);

  // Initialize historical metrics collector
  const historicalCollector = new HistoricalMetricsCollector(
    platformServices.cache,
    {
      intervalMs: 5000, // Collect every 5 seconds
      debug: process.env.NODE_ENV !== 'production',
    },
    platformServices.logger
  );

  // Start background collection
  historicalCollector.start();
  platform.logger.info('Historical metrics collector started');

  // Stop collector on server close
  server.addHook('onClose', async () => {
    historicalCollector.stop();
    platform.logger.info('Historical metrics collector stopped');
  });

  await registerObservabilityRoutes(server, config, historicalCollector, platformServices);

  await registerAnalyticsRoutes(server, config, projectExecution);

  await registerAdaptersRoutes(server, config);

  await registerLogRoutes(server);

  await registerPlatformRoutes(server, config, repoRoot);

  await registerExecutionWorkersRoutes(server, config, projectExecution?.projectId);

  const platformDocs = (platform as { documentDatabase?: IDocumentDatabase }).documentDatabase;
  const platformKv = (platform as { kvStore?: IKVStore }).kvStore;
  const restQuotaEngine = platformDocs
    ? new QuotaGovernanceEngine({
        docs: platformDocs,
        kv: platformKv,
        logger: platform.logger,
        volatileKv: !platformKv,
      })
    : undefined;
  await registerAdapterCallRoutes(server, {
    resolveExecutionBillingContext: (executionRequestId) =>
      executionBillingRegistry.resolve(executionRequestId),
    quotaEngine: restQuotaEngine,
    installationId: process.env.KB_INSTALLATION_ID,
  });

  await registerDebugRoutes(server, config);

  await registerEventRoutes(server, basePath, registry, readiness, eventHub, config);
}

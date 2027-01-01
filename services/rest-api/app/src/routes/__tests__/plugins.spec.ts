import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { IEntityRegistry, RegistrySnapshot } from '@kb-labs/plugin-contracts';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fsSync from 'node:fs';
import {
  registerPluginRoutes,
  registerPluginSnapshotRoutes,
} from '../plugins';
import type { ReadinessState } from '../readiness';
import * as fs from 'node:fs/promises';
import { ErrorEnvelopeError, createQuotaExceededEnvelope } from '@kb-labs/core-platform';
import { platform } from '@kb-labs/core-runtime';
import { resolveProjectRoot } from '@kb-labs/core-workspace';
import { registerEnvelopeMiddleware } from '../../middleware/envelope.js';

const { mountWebSocketChannelsMock, mountedBackend, routeBackend } = vi.hoisted(() => {
  const mountedBackend = { value: undefined as unknown };
  const routeBackend = { value: undefined as unknown };
  const mountWebSocketChannelsMock = vi.fn(async (_server: unknown, _manifest: unknown, options: { backend: unknown }) => {
    mountedBackend.value = options.backend;
    return { mounted: 1, errors: [] };
  });
  return { mountWebSocketChannelsMock, mountedBackend, routeBackend };
});

vi.mock('@kb-labs/plugin-execution', () => ({
  mountEventStreams: vi.fn().mockResolvedValue({ mounted: 0, errors: [] }),
  mountWebSocketChannels: mountWebSocketChannelsMock,
}));

// Mock dependencies
vi.mock('@kb-labs/plugin-execution/http', () => ({
  mountRoutes: vi.fn(async (_server: unknown, _manifest: unknown, options: { backend: unknown }) => {
    routeBackend.value = options.backend;
  }),
}));

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    executionBackend: { type: 'mock-backend' },
    config: { getConfig: vi.fn().mockResolvedValue(undefined) },
    shutdown: vi.fn().mockResolvedValue(undefined),
    logger: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn().mockReturnThis(),
    },
  },
}));

vi.mock('@kb-labs/core-workspace', () => ({
  resolveProjectRoot: vi.fn().mockResolvedValue({
    rootDir: '/mock/workspace',
    source: 'KB_LABS_WORKSPACE_ROOT',
  }),
}));

vi.mock('../../middleware/metrics', () => ({
  metricsCollector: {
    resetPluginRouteBudgets: vi.fn(),
    beginPluginMount: vi.fn(() => ({
      recordSuccess: vi.fn(),
      recordFailure: vi.fn(),
    })),
    registerRouteBudget: vi.fn(),
    completePluginMount: vi.fn(),
  },
  restDomainOperationMetrics: {
    recordOperation: vi.fn(),
    observeOperation: vi.fn(async (_operation: string, fn: () => unknown | Promise<unknown>) => fn()),
    getTopOperations: vi.fn(() => []),
    getMetricLines: vi.fn(() => []),
  },
}));

vi.mock('node:fs/promises');

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    // Real module underneath: the state-dir resolver reached through core-registry needs realpath,
    // and trust checks need real existsSync for marketplace lock/trust files.
    ...actual,
    existsSync: vi.fn((filePath: fsSync.PathLike) => {
      const value = String(filePath);
      if (value.includes('marketplace.lock') || value.includes('marketplace-trust.json')) {
        return actual.existsSync(filePath);
      }
      return true;
    }),
    statSync: vi.fn().mockReturnValue({ isFile: () => true, size: 42, mtimeMs: 42 }),
    createReadStream: vi.fn().mockReturnValue(Buffer.from('fake-chunk')),
  };
});

const BASE_CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: {
    origins: [],
    allowCredentials: true,
    profile: 'dev',
  },
  plugins: [],
  mockMode: false,
  timeouts: {
    requestTimeout: 30000,
    bodyLimit: 10_485_760,
  },
};

function createMockManifest(overrides: Partial<ManifestV3> = {}): ManifestV3 {
  return {
    schema: 'kb.plugin/3',
    id: '@kb-labs/test-plugin',
    version: '1.0.0',
    display: {
      name: 'Test Plugin',
      description: 'A test plugin',
    },
    ...overrides,
  } as ManifestV3;
}

function createMockReadinessState(): ReadinessState {
  return {
    cliApiInitialized: true,
    registryLoaded: true,
    registryPartial: false,
    registryStale: false,
    pluginRoutesMounted: false,
    pluginMountInProgress: false,
    pluginRoutesCount: 0,
    pluginRouteErrors: 0,
    pluginRouteFailures: [],
    lastPluginMountTs: null,
    pluginRoutesLastDurationMs: null,
    redisEnabled: false,
    redisConnected: false,
    redisStates: {
      publisher: null,
      subscriber: null,
      cache: null,
    },
  };
}

function createMockSnapshot(manifests: Array<{
  pluginId: string;
  manifest: ManifestV3;
  pluginRoot: string;
  source?: string;
  scope?: 'platform' | 'project';
}>, options?: {
  diagnostics?: Array<{
    severity: 'error' | 'warning' | 'info' | 'debug';
    code: string;
    message: string;
    pluginId?: string;
    filePath?: string;
    remediation?: string;
    ts?: number;
  }>;
}): RegistrySnapshot {
  return {
    schema: 'kb.registry/2',
    rev: 1,
    version: '1.0.0',
    generatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ttlMs: 60_000,
    partial: false,
    stale: false,
    source: { platformVersion: 'test', cwd: path.join(os.tmpdir(), 'kb-rest-api-plugins-spec-mock-root') },
    corrupted: false,
    plugins: [],
    observations: [],
    inputFingerprint: '',
    requestIdentity: 'test-request',
    ts: Date.now(),
    manifests: manifests.map((entry) => ({
      pluginId: entry.pluginId,
      manifest: entry.manifest,
      pluginRoot: entry.pluginRoot,
      source: { kind: 'local' as const, path: entry.source ?? 'test' },
      packageName: entry.pluginId,
      scope: (entry.scope ?? 'project') as 'platform' | 'project',
      origin: 'workspace' as const,
      manifestPath: `${entry.pluginRoot}/manifest.json`,
      manifestKind: 'static' as const,
    })),
    diagnostics: options?.diagnostics?.map((diagnostic) => ({
      severity: diagnostic.severity,
      code: diagnostic.code,
      message: diagnostic.message,
      context: diagnostic.pluginId || diagnostic.filePath ? {
        pluginId: diagnostic.pluginId,
        filePath: diagnostic.filePath,
      } : undefined,
      remediation: diagnostic.remediation,
      ts: diagnostic.ts ?? Date.now(),
    })),
  };
}

describe('registerPluginRoutes', () => {
  let app: ReturnType<typeof Fastify>;
  let readiness: ReadinessState;
  let fsAccessMock: any;
  let previousPlatformRoot: string | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    previousPlatformRoot = process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_PLATFORM_ROOT;
    app = Fastify({ logger: false });
    registerEnvelopeMiddleware(app, BASE_CONFIG);
    readiness = createMockReadinessState();

    // Mock fs.access to simulate file existence
    fsAccessMock = vi.mocked(fs.access);
    fsAccessMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (previousPlatformRoot === undefined) {
      delete process.env.KB_PLATFORM_ROOT;
    } else {
      process.env.KB_PLATFORM_ROOT = previousPlatformRoot;
    }
    await app.close();
  });

  // case: S-192.2
  it('uses the host KB_HOME when resolving a registered project for plugin route mounting', async () => {
    const previousKbHome = process.env.KB_HOME;
    process.env.KB_HOME = '/tmp/kb-home-route-mount-test';
    try {
      const registry = { snapshot: () => createMockSnapshot([]) } as unknown as IEntityRegistry;
      await registerPluginRoutes(app, BASE_CONFIG, '/mock/repo', registry, readiness);

      expect(vi.mocked(resolveProjectRoot)).toHaveBeenCalledWith(expect.objectContaining({
        env: expect.objectContaining({ KB_HOME: '/tmp/kb-home-route-mount-test' }),
      }));
    } finally {
      if (previousKbHome === undefined) {delete process.env.KB_HOME;}
      else {process.env.KB_HOME = previousKbHome;}
    }
  });

  it('mounts a platform-scope plugin route in the effective discovered set', async () => {
    const manifest = createMockManifest({
      id: '@kb-labs/test-platform-plugin',
      rest: {
        basePath: '/v1/plugins/test-platform-plugin',
        routes: [{ method: 'GET', path: '/status', handler: './handlers/status.js#default' }],
      },
    });
    const registry = { snapshot: () => createMockSnapshot([{
      pluginId: manifest.id,
      manifest,
      pluginRoot: '/mock/plugins/platform',
      scope: 'platform',
    }]) } as unknown as IEntityRegistry;

    await registerPluginRoutes(app, BASE_CONFIG, '/mock/repo', registry, readiness);

    expect(readiness.pluginRoutesCount).toBe(1);
  });

  it('mounts REST WebSocket channels through the platform execution backend', async () => {
    const manifest = createMockManifest({
      ws: {
        basePath: '/v1/ws/plugins/test-plugin',
        channels: [{ path: '/events', handler: './handlers/events.js' }],
      },
    });
    const registry = { snapshot: () => createMockSnapshot([{
      pluginId: manifest.id,
      manifest,
      pluginRoot: '/mock/plugins/test',
    }]) } as unknown as IEntityRegistry;

    await registerPluginRoutes(app, BASE_CONFIG, '/mock/repo', registry, readiness);

    expect(mountWebSocketChannelsMock).toHaveBeenCalledWith(
      expect.anything(),
      manifest,
      expect.anything(),
    );
    expect(mountedBackend.value).toBe(routeBackend.value);
  });

  it('mounts platform-scope routes in single-root development discovery', async () => {
    const manifest = createMockManifest({
      id: '@kb-labs/dev-plugin',
      rest: {
        basePath: '/v1/plugins/dev-plugin',
        routes: [{ method: 'GET', path: '/status', handler: './handlers/status.js#default' }],
      },
    });
    // Discovery reports every plugin as platform scope when projectRoot === platformRoot.
    const registry = { snapshot: () => createMockSnapshot([{
      pluginId: manifest.id,
      manifest,
      pluginRoot: '/mock/plugins/dev',
      scope: 'platform',
    }]) } as unknown as IEntityRegistry;

    await registerPluginRoutes(app, BASE_CONFIG, '/mock/repo', registry, readiness);

    expect(readiness.pluginRoutesCount).toBe(1);
  });

  it('successfully mounts plugin routes with REST endpoints', async () => {
    const manifest = createMockManifest({
      rest: {
        basePath: '/v1/plugins/test-plugin',
        routes: [
          {
            method: 'GET',
            path: '/hello',
            description: 'Say hello',
            handler: './dist/handlers/hello.js#default',
          },
          {
            method: 'POST',
            path: '/echo',
            description: 'Echo input',
            handler: './dist/handlers/echo.js#echoHandler',
          },
        ],
      },
    });

    const snapshot = createMockSnapshot([
      {
        pluginId: '@kb-labs/test-plugin',
        manifest,
        pluginRoot: '/mock/plugins/test',
      },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(readiness.pluginRoutesMounted).toBe(true);
    expect(readiness.pluginRoutesCount).toBe(2);
    expect(readiness.pluginRouteErrors).toBe(0);
    expect(readiness.pluginRouteFailures).toEqual([]);
    expect(readiness.pluginMountInProgress).toBe(false);
    expect(readiness.pluginRoutesLastDurationMs).toBeGreaterThan(0);
  });

  it('handles plugins without REST routes', async () => {
    const manifest = createMockManifest({
      // No rest configuration
    });

    const snapshot = createMockSnapshot([
      {
        pluginId: '@kb-labs/cli-only',
        manifest,
        pluginRoot: '/mock/plugins/cli-only',
      },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(readiness.pluginRoutesMounted).toBe(true);
    expect(readiness.pluginRoutesCount).toBe(0);
    expect(readiness.pluginRouteErrors).toBe(0);
  });

  it('validates handler file existence and skips missing handlers', async () => {
    fsAccessMock.mockImplementation((filePath: string) => {
      if (filePath.includes('missing-handler.js')) {
        return Promise.reject(new Error('File not found'));
      }
      return Promise.resolve();
    });

    const manifest = createMockManifest({
      rest: {
        routes: [
          {
            method: 'GET',
            path: '/valid',
            handler: './dist/handlers/valid.js#default',
          },
          {
            method: 'POST',
            path: '/invalid',
            handler: './dist/handlers/missing-handler.js#default',
          },
        ],
      },
    });

    const snapshot = createMockSnapshot([
      {
        pluginId: '@kb-labs/test-plugin',
        manifest,
        pluginRoot: '/mock/plugins/test',
      },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    // Should mount only valid routes
    expect(readiness.pluginRoutesMounted).toBe(true);
    expect(readiness.pluginRoutesCount).toBe(1);
    expect(readiness.pluginRouteErrors).toBe(0);
    expect(platform.logger.warn).toHaveBeenCalledWith(
      'Plugin route validation failed',
      expect.objectContaining({
        diagnosticEvent: 'plugin.routes.validation',
        reasonCode: 'handler_not_found',
        pluginId: '@kb-labs/test-plugin',
      }),
    );
  });

  it('handles invalid handler references gracefully', async () => {
    const manifest = createMockManifest({
      rest: {
        routes: [
          {
            method: 'GET',
            path: '/broken',
            handler: '', // Invalid: empty handler
          },
        ],
      },
    });

    const snapshot = createMockSnapshot([
      {
        pluginId: '@kb-labs/broken-plugin',
        manifest,
        pluginRoot: '/mock/plugins/broken',
      },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    // Should skip plugin entirely due to validation errors
    expect(readiness.pluginRoutesCount).toBe(0);
    expect(readiness.pluginRouteErrors).toBe(1);
    expect(readiness.pluginRouteFailures).toHaveLength(1);
    expect(readiness.pluginRouteFailures[0]?.error).toContain('rest_validation_failed');
    expect(platform.logger.error).toHaveBeenCalledWith(
      'All plugin routes failed validation; skipping plugin',
      undefined,
      expect.objectContaining({
        diagnosticEvent: 'plugin.routes.validation',
        reasonCode: 'route_validation_failed',
        pluginId: '@kb-labs/test-plugin',
      }),
    );
  });

  it('mounts multiple plugins in parallel', async () => {
    const plugin1 = createMockManifest({
      id: '@kb-labs/plugin-1',
      rest: {
        routes: [
          { method: 'GET', path: '/one', handler: './dist/one.js#default' },
        ],
      },
    });

    const plugin2 = createMockManifest({
      id: '@kb-labs/plugin-2',
      rest: {
        routes: [
          { method: 'POST', path: '/two', handler: './dist/two.js#default' },
          { method: 'PUT', path: '/three', handler: './dist/three.js#default' },
        ],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/plugin-1', manifest: plugin1, pluginRoot: '/mock/p1' },
      { pluginId: '@kb-labs/plugin-2', manifest: plugin2, pluginRoot: '/mock/p2' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(readiness.pluginRoutesMounted).toBe(true);
    expect(readiness.pluginRoutesCount).toBe(3); // 1 + 2
    expect(readiness.pluginRouteErrors).toBe(0);
  });

  it('continues mounting other plugins when one fails', async () => {
    const { mountRoutes } = await import('@kb-labs/plugin-execution/http');
    const mountRoutesMock = vi.mocked(mountRoutes);

    // Make first plugin fail, second succeed
    mountRoutesMock
      .mockRejectedValueOnce(new Error('Mount failed for plugin-1'))
      .mockResolvedValueOnce(undefined);

    const plugin1 = createMockManifest({
      id: '@kb-labs/failing-plugin',
      rest: {
        routes: [{ method: 'GET', path: '/fail', handler: './dist/fail.js#default' }],
      },
    });

    const plugin2 = createMockManifest({
      id: '@kb-labs/working-plugin',
      rest: {
        routes: [{ method: 'GET', path: '/work', handler: './dist/work.js#default' }],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/failing-plugin', manifest: plugin1, pluginRoot: '/mock/p1' },
      { pluginId: '@kb-labs/working-plugin', manifest: plugin2, pluginRoot: '/mock/p2' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(readiness.pluginRoutesCount).toBe(1); // Only plugin2 succeeded
    expect(readiness.pluginRouteErrors).toBe(1);
    expect(readiness.pluginRouteFailures).toHaveLength(1);
    expect(readiness.pluginRouteFailures[0]?.id).toBe('@kb-labs/failing-plugin');
  });

  it('handles partial/stale registry snapshots', async () => {
    const manifest = createMockManifest({
      rest: {
        routes: [{ method: 'GET', path: '/test', handler: './dist/test.js#default' }],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/test', manifest, pluginRoot: '/mock/test' },
    ]);
    snapshot.partial = true;
    snapshot.stale = true;

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    // Should still mount routes but log warnings
    expect(readiness.pluginRoutesMounted).toBe(true);
    expect(readiness.pluginRoutesCount).toBe(1);
    expect(platform.logger.warn).toHaveBeenCalledWith(
      'Registry snapshot is partial',
      expect.objectContaining({
        diagnosticEvent: 'plugin.registry.snapshot',
        reasonCode: 'snapshot_partial',
        serviceId: 'rest',
      }),
    );
    expect(platform.logger.warn).toHaveBeenCalledWith(
      'Registry snapshot is stale',
      expect.objectContaining({
        diagnosticEvent: 'plugin.registry.snapshot',
        reasonCode: 'snapshot_stale',
        serviceId: 'rest',
      }),
    );
  });

  it('uses custom basePath from manifest.rest.basePath', async () => {
    const { mountRoutes } = await import('@kb-labs/plugin-execution/http');
    const mountRoutesMock = vi.mocked(mountRoutes);

    const manifest = createMockManifest({
      id: '@kb-labs/custom-base',
      rest: {
        basePath: '/v1/plugins/custom',
        routes: [{ method: 'GET', path: '/test', handler: './dist/test.js#default' }],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/custom-base', manifest, pluginRoot: '/mock/custom' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(mountRoutesMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        basePath: '/api/v1/plugins/custom', // Should replace /v1 with config.basePath
      })
    );
  });

  it('falls back to default basePath when manifest does not specify one', async () => {
    const { mountRoutes } = await import('@kb-labs/plugin-execution/http');
    const mountRoutesMock = vi.mocked(mountRoutes);

    const manifest = createMockManifest({
      id: '@kb-labs/default-base',
      rest: {
        routes: [{ method: 'GET', path: '/test', handler: './dist/test.js#default' }],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/default-base', manifest, pluginRoot: '/mock/default' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(mountRoutesMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        basePath: '/api/v1/plugins/@kb-labs/default-base',
      })
    );
  });

  it('handles discovery failure gracefully', async () => {
    const cliApi = {
      snapshot: vi.fn(() => {
        throw new Error('Registry unavailable');
      }),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(readiness.pluginRoutesMounted).toBe(false);
    expect(readiness.pluginRoutesCount).toBe(0);
    expect(readiness.pluginRouteErrors).toBe(1);
    expect(readiness.pluginRouteFailures).toHaveLength(1);
    expect(readiness.pluginRouteFailures[0]?.id).toBe('discovery');
  });

  it('works without readiness tracking', async () => {
    const manifest = createMockManifest({
      rest: {
        routes: [{ method: 'GET', path: '/test', handler: './dist/test.js#default' }],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/test', manifest, pluginRoot: '/mock/test' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    // No readiness object passed
    await expect(
      registerPluginRoutes(app, BASE_CONFIG, '/mock/repo', cliApi)
    ).resolves.not.toThrow();
  });

  it('registers route budgets for metrics tracking', async () => {
    const { metricsCollector } = await import('../../middleware/metrics');
    const registerBudgetMock = vi.mocked(metricsCollector.registerRouteBudget);

    const manifest = createMockManifest({
      id: '@kb-labs/metrics-test',
      rest: {
        basePath: '/v1/plugins/metrics',
        routes: [
          {
            method: 'GET',
            path: '/fast',
            handler: './dist/fast.js#default',
            timeoutMs: 5000,
          },
          {
            method: 'POST',
            path: '/slow',
            handler: './dist/slow.js#default',
            // Uses default timeout
          },
        ],
      },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/metrics-test', manifest, pluginRoot: '/mock/metrics' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginRoutes(
      app,
      BASE_CONFIG,
      '/mock/repo',
      cliApi,
      readiness
    );

    expect(registerBudgetMock).toHaveBeenCalledWith(
      'GET',
      '/api/v1/plugins/metrics/fast',
      5000,
      '@kb-labs/metrics-test'
    );

    expect(registerBudgetMock).toHaveBeenCalledWith(
      'POST',
      '/api/v1/plugins/metrics/slow',
      30000, // Default from config
      '@kb-labs/metrics-test'
    );
  });
});

describe('registerPluginSnapshotRoutes', () => {
  let app: ReturnType<typeof Fastify>;
  let previousPlatformRoot: string | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    previousPlatformRoot = process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_PLATFORM_ROOT;
    app = Fastify({ logger: false });
    registerEnvelopeMiddleware(app, BASE_CONFIG);
  });

  afterEach(async () => {
    if (previousPlatformRoot === undefined) {
      delete process.env.KB_PLATFORM_ROOT;
    } else {
      process.env.KB_PLATFORM_ROOT = previousPlatformRoot;
    }
    await app.close();
  });

  it('logs a structured diagnostic when plugin registry refresh fails', async () => {
    const cliApi = {
      refresh: vi.fn(async () => {
        throw new Error('Refresh exploded');
      }),
      snapshot: vi.fn(() => createMockSnapshot([])),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/refresh',
    });

    expect(response.statusCode).toBe(500);
    expect(platform.logger.error).toHaveBeenCalledWith(
      'Failed to refresh plugin registry',
      expect.any(Error),
      expect.objectContaining({
        diagnosticEvent: 'plugin.registry.refresh',
        reasonCode: 'registry_refresh_failed',
        serviceId: 'rest',
      }),
    );
  });

  it('logs discovery diagnostics when plugin registry refresh succeeds with blocking issues', async () => {
    const cliApi = {
      refresh: vi.fn(async () => undefined),
      snapshot: vi.fn(() => createMockSnapshot([], {
        diagnostics: [{
          severity: 'error',
          code: 'INTEGRITY_MISMATCH',
          message: 'Integrity mismatch for "@kb-labs/commit"',
          pluginId: '@kb-labs/commit',
          filePath: '/workspace/plugins/commit/package.json',
          remediation: 'Re-install: kb marketplace install @kb-labs/commit',
        }],
      })),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/refresh',
    });

    expect(response.statusCode).toBe(200);
    expect(platform.logger.error).toHaveBeenCalledWith(
      'Integrity mismatch for "@kb-labs/commit"',
      undefined,
      expect.objectContaining({
        diagnosticEvent: 'plugin.discovery.diagnostic',
        reasonCode: 'integrity_mismatch',
        pluginId: '@kb-labs/commit',
        serviceId: 'rest',
        discoveryCode: 'INTEGRITY_MISMATCH',
      }),
    );
  });

  // case: S-426.7
  it('signals routesRequireRestart and reloadRequired when refresh discovers a changed plugin set', async () => {
    let currentPlugins: Array<{ id: string; version: string; source: { kind: 'local'; path: string } }> = [
      { id: '@kb-labs/initial', version: '1.0.0', source: { kind: 'local', path: '/plugins/initial' } },
    ];
    const cliApi = {
      refresh: vi.fn(async () => undefined),
      snapshot: vi.fn(() => ({
        ...createMockSnapshot([]),
        rev: currentPlugins.length,
        plugins: currentPlugins,
      })),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const unchanged = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/refresh',
    });
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.json().data).toMatchObject({
      total: 1,
      routesRequireRestart: false,
      reloadRequired: false,
    });

    currentPlugins = [
      ...currentPlugins,
      { id: '@kb-labs/new-plugin', version: '1.0.0', source: { kind: 'local', path: '/plugins/new-plugin' } },
    ];
    const firstChanged = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/refresh',
    });
    expect(firstChanged.statusCode).toBe(200);
    expect(firstChanged.json().data).toMatchObject({
      total: 2,
      routesRequireRestart: true,
      reloadRequired: true,
    });

    // Remains true on subsequent refreshes until the process restarts and remounts Fastify routes.
    const secondChanged = await app.inject({
      method: 'POST',
      url: '/api/v1/plugins/refresh',
    });
    expect(secondChanged.statusCode).toBe(200);
    expect(secondChanged.json().data).toMatchObject({
      total: 2,
      routesRequireRestart: true,
      reloadRequired: true,
    });
  });

  // case: S-426.7
  it('signals routesRequireRestart when a linked plugin changes REST, SSE, or WS declarations at the same version', async () => {
    let manifest = createMockManifest({
      id: '@kb-labs/linked-plugin',
      version: '1.0.0',
      rest: {
        basePath: '/v1/plugins/linked',
        routes: [{ method: 'GET', path: '/v1/status', handler: './dist/status.js' }],
      },
    });
    const cliApi = {
      refresh: vi.fn(async () => undefined),
      snapshot: vi.fn(() => createMockSnapshot([
        { pluginId: '@kb-labs/linked-plugin', manifest, pluginRoot: '/plugins/linked', source: 'local' },
      ])),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const initial = await app.inject({ method: 'POST', url: '/api/v1/plugins/refresh' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toMatchObject({
      routesRequireRestart: false,
      reloadRequired: false,
    });

    // Same id and version, changed WS/SSE/REST route surface.
    manifest = createMockManifest({
      id: '@kb-labs/linked-plugin',
      version: '1.0.0',
      rest: {
        basePath: '/v1/plugins/linked',
        routes: [{ method: 'POST', path: '/v1/status', handler: './dist/status.js' }],
      },
      ws: {
        channels: [{ path: '/v1/stream', handler: './dist/ws.js' }],
      },
    });

    const changed = await app.inject({ method: 'POST', url: '/api/v1/plugins/refresh' });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().data).toMatchObject({
      routesRequireRestart: true,
      reloadRequired: true,
    });
  });

  // case: S-426.7
  it('signals routesRequireRestart when plugin-wide manifest.permissions are revoked at the same version', async () => {
    let manifest = createMockManifest({
      id: '@kb-labs/perm-plugin',
      version: '1.0.0',
      permissions: {
        fs: { read: ['src/**'], write: ['src/**'] },
      },
      rest: {
        basePath: '/v1/plugins/perm-plugin',
        routes: [{ method: 'GET', path: '/v1/data', handler: './dist/data.js' }],
      },
    });
    const cliApi = {
      refresh: vi.fn(async () => undefined),
      snapshot: vi.fn(() => createMockSnapshot([
        { pluginId: '@kb-labs/perm-plugin', manifest, pluginRoot: '/plugins/perm', source: 'local' },
      ])),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const initial = await app.inject({ method: 'POST', url: '/api/v1/plugins/refresh' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toMatchObject({
      routesRequireRestart: false,
      reloadRequired: false,
    });

    // Same id, version, and route paths, but inherited plugin-wide permissions removed.
    manifest = createMockManifest({
      id: '@kb-labs/perm-plugin',
      version: '1.0.0',
      rest: {
        basePath: '/v1/plugins/perm-plugin',
        routes: [{ method: 'GET', path: '/v1/data', handler: './dist/data.js' }],
      },
    });

    const revoked = await app.inject({ method: 'POST', url: '/api/v1/plugins/refresh' });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data).toMatchObject({
      routesRequireRestart: true,
      reloadRequired: true,
    });
  });

  it('returns plugin registry from legacy endpoint', async () => {
    const manifest1 = createMockManifest({
      id: '@kb-labs/plugin-1',
      display: { name: 'Plugin One' },
    });

    const manifest2 = createMockManifest({
      id: '@kb-labs/plugin-2',
      display: { name: 'Plugin Two' },
    });

    const snapshot = createMockSnapshot([
      { pluginId: '@kb-labs/plugin-1', manifest: manifest1, pluginRoot: '/p1', source: 'workspace' },
      { pluginId: '@kb-labs/plugin-2', manifest: manifest2, pluginRoot: '/p2', source: 'npm' },
    ]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/registry',
    });

    expect(response.statusCode).toBe(200);
    const payload = response.json().data as { manifests: any[] };
    expect(payload.manifests).toHaveLength(2);
    expect(payload.manifests[0]).toMatchObject({
      pluginId: '@kb-labs/plugin-1',
      manifest: expect.objectContaining({ id: '@kb-labs/plugin-1' }),
      pluginRoot: '/p1',
      source: expect.objectContaining({ kind: 'local' }),
    });
  });

  // Studio widget system is being reworked — test removed

  it('handles registry errors gracefully', async () => {
    const cliApi = {
      snapshot: vi.fn(() => {
        throw new Error('Registry service unavailable');
      }),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/registry',
    });

    expect(response.statusCode).toBe(500);
    const payload = response.json() as { ok: false; error: { code: string; hint: string; correlationId: string } };
    expect(payload.ok).toBe(false);
    expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String), correlationId: expect.any(String) });
  });

  it('handles studio registry generation errors', async () => {
    const cliApi = {
      snapshot: vi.fn(() => {
        throw new Error('Studio registry generation failed');
      }),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/studio/registry',
    });

    expect(response.statusCode).toBe(500);
    const payload = response.json() as { ok: false; error: { code: string; hint: string; correlationId: string } };
    expect(payload.ok).toBe(false);
    expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String), correlationId: expect.any(String) });
  });

  it('returns empty manifests when registry is empty', async () => {
    const snapshot = createMockSnapshot([]);

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/registry',
    });

    expect(response.statusCode).toBe(200);
    const payload = response.json().data as { manifests: any[] };
    expect(payload.manifests).toEqual([]);
  });

  it('returns discovery diagnostics in plugin registry payload', async () => {
    const snapshot = createMockSnapshot([], {
      diagnostics: [{
        severity: 'error',
        code: 'INTEGRITY_MISMATCH',
        message: 'Integrity mismatch for "@kb-labs/commit"',
        pluginId: '@kb-labs/commit',
        filePath: '/workspace/plugins/commit/package.json',
        remediation: 'Re-install: kb marketplace install @kb-labs/commit',
      }],
    });

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/registry',
    });

    expect(response.statusCode).toBe(200);
    const payload = response.json().data as {
      diagnostics: {
        total: number;
        items: Array<{ code: string; reasonCode: string; pluginId?: string }>;
      };
    };
    expect(payload.diagnostics.total).toBe(1);
    expect(payload.diagnostics.items[0]).toMatchObject({
      code: 'INTEGRITY_MISMATCH',
      reasonCode: 'integrity_mismatch',
      pluginId: '@kb-labs/commit',
    });
  });

  it('returns discovery diagnostics in plugin health payload', async () => {
    const snapshot = createMockSnapshot([], {
      diagnostics: [{
        severity: 'error',
        code: 'INTEGRITY_MISMATCH',
        message: 'Integrity mismatch for "@kb-labs/commit"',
        pluginId: '@kb-labs/commit',
      }],
    });

    const cliApi = {
      snapshot: vi.fn(() => snapshot),
    } as unknown as IEntityRegistry;

    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/health',
    });

    expect(response.statusCode).toBe(200);
    const payload = response.json().data as {
      healthy: boolean;
      diagnostics: {
        total: number;
        errors: number;
        items: Array<{ code: string; reasonCode: string; pluginId?: string }>;
      };
      message: string;
    };
    expect(payload.healthy).toBe(false);
    expect(payload.diagnostics.total).toBe(1);
    expect(payload.diagnostics.errors).toBe(1);
    expect(payload.diagnostics.items[0]).toMatchObject({
      code: 'INTEGRITY_MISMATCH',
      reasonCode: 'integrity_mismatch',
      pluginId: '@kb-labs/commit',
    });
    expect(payload.message).toContain('discovery diagnostics');
  });

  describe('widget bundle Cache-Control headers', () => {
    let pluginRoot: string;

    beforeEach(async () => {
      pluginRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'rest-api-widget-cache-'));
      const widgetsDir = path.join(pluginRoot, 'dist', 'widgets');
      fsSync.mkdirSync(widgetsDir, { recursive: true });
      fsSync.writeFileSync(path.join(widgetsDir, 'remoteEntry.js'), 'remote entry');
      fsSync.writeFileSync(path.join(widgetsDir, '162.js'), 'widget chunk');
      vi.mocked(fs.realpath).mockImplementation(async (filePath) => path.resolve(String(filePath)));
      vi.mocked(fs.stat).mockImplementation(async (filePath) => fsSync.statSync(filePath));
    });

    afterEach(async () => {
      fsSync.rmSync(pluginRoot, { recursive: true, force: true });
    });

    function makeWidgetSnapshot(pluginRoot: string) {
      const manifest = createMockManifest({
        id: '@kb-labs/workflow',
        studio: { version: 2, remoteName: 'workflowPlugin', pages: [], menus: [] },
      });
      return createMockSnapshot([
        { pluginId: '@kb-labs/workflow', manifest, pluginRoot, source: 'workspace' },
      ]);
    }

    it('serves remoteEntry.js with short-lived revalidation header', async () => {
      const cliApi = { snapshot: vi.fn(() => makeWidgetSnapshot(pluginRoot)) } as unknown as IEntityRegistry;
      await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

      const response = await app.inject({
        method: 'GET',
        url: '/plugins/@kb-labs/workflow/widgets/remoteEntry.js',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('public, max-age=10, must-revalidate');
    });

    // case: S-123.2
    it('serves project widgets within the REST service prefix and advertises the Gateway URL', async () => {
      const cliApi = { snapshot: vi.fn(() => makeWidgetSnapshot(pluginRoot)) } as unknown as IEntityRegistry;
      await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi, 'project-a');

      const registry = await app.inject('/api/v1/studio/registry');
      expect(registry.statusCode, registry.body).toBe(200);
      expect(registry.json().data.plugins[0].remoteEntryUrl).toMatch(
        /^\/api\/v1\/projects\/project-a\/rest\/plugins\/@kb-labs\/workflow\/widgets\/remoteEntry\.js\?v=1\.0\.0-\d+$/,
      );
      const widget = await app.inject('/api/v1/plugins/@kb-labs/workflow/widgets/remoteEntry.js');
      expect(widget.statusCode).toBe(200);
      expect(widget.headers['cache-control']).toBe('private, max-age=10, must-revalidate');
      expect(fsSync.createReadStream).toHaveBeenCalledWith(path.join(pluginRoot, 'dist', 'widgets', 'remoteEntry.js'));

      const chunk = await app.inject('/api/v1/plugins/@kb-labs/workflow/widgets/162.js');
      expect(chunk.statusCode).toBe(200);
      expect(chunk.headers['cache-control']).toBe('private, no-cache');
    });

    it('serves non-entry chunk with no-cache in dev (was immutable — broke MF hot reload)', async () => {
      const original = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      try {
        const cliApi = { snapshot: vi.fn(() => makeWidgetSnapshot(pluginRoot)) } as unknown as IEntityRegistry;
        await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

        const response = await app.inject({
          method: 'GET',
          url: '/plugins/@kb-labs/workflow/widgets/162.js',
        });

        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-cache');
      } finally {
        process.env.NODE_ENV = original;
      }
    });

    it('serves non-entry chunk with immutable cache in production', async () => {
      const original = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const cliApi = { snapshot: vi.fn(() => makeWidgetSnapshot(pluginRoot)) } as unknown as IEntityRegistry;
        await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

        const response = await app.inject({
          method: 'GET',
          url: '/plugins/@kb-labs/workflow/widgets/162.js',
        });

        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      } finally {
        process.env.NODE_ENV = original;
      }
    });
  });

  it('propagates 429 KB_QUOTA_EXCEEDED with redacted ancestor fields on POST /api/v1/plugins/:pluginId/ask', async () => {
    const manifest = createMockManifest({ id: 'quota-plugin' });
    const snapshot = createMockSnapshot([
      { pluginId: 'quota-plugin', manifest, pluginRoot: '/tmp/quota-plugin', source: 'workspace' },
    ]);
    const cliApi = { snapshot: vi.fn(() => snapshot) } as unknown as IEntityRegistry;
    await registerPluginSnapshotRoutes(app, BASE_CONFIG, cliApi);

    const quotaError = new ErrorEnvelopeError(
      createQuotaExceededEnvelope({
        scopeType: 'tenant',
        scopeId: 'ten-secret',
        resource: 'llm',
        metric: 'llm.tokens',
        window: 'day',
        effectiveLimit: '1000',
        settled: '950',
        held: '50',
        available: '0',
        resetsAt: '2027-01-02T00:00:00.000Z',
        parentHealth: 'exhausted',
        retryable: false,
        recoveryActions: ['wait_for_reset'],
      }),
    );

    const prevLlm = (platform as { llm?: unknown }).llm;
    Object.defineProperty(platform, 'llm', {
      configurable: true,
      get: () => ({ complete: vi.fn(async () => { throw quotaError; }) }),
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/plugins/quota-plugin/ask',
        payload: { question: 'What does this plugin do?' },
      });

      expect(response.statusCode).toBe(429);
      const body = response.json();
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe('KB_QUOTA_EXCEEDED');
      expect(body.error.details.parentHealth).toBe('exhausted');
      expect(body.error.details.scopeId).toBeUndefined();
      expect(body.error.details.effectiveLimit).toBeUndefined();
      expect(body.error.details.settled).toBeUndefined();
      expect(body.error.details.held).toBeUndefined();
      expect(body.error.details.available).toBeUndefined();
    } finally {
      Object.defineProperty(platform, 'llm', {
        configurable: true,
        value: prevLlm,
        writable: true,
      });
    }
  });
});

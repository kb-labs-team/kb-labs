import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import { GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { ServiceContext } from '@kb-labs/shared-daemon';
import type { UserAuthServerDeps } from '../server.js';
import { startGateway } from '../bootstrap.js';

const originalEnv = { ...process.env };

function makeServiceContext(
  rootDir: string,
  docs: IDocumentDatabase,
  topology: 'local' | 'cloud',
): ServiceContext {
  const logger = new NoOpLogger() as unknown as ServiceContext['logger'];
  logger.forComponent = () => logger;
  logger.forOperation = () => logger;

  const serviceTransport = mockServiceTransport({
    call: async () => ({ ok: true, statusCode: 200, payload: null }),
  });

  return {
    platform: {
      logger,
      cache: new InMemoryCache(),
      eventBus: { publish: vi.fn(), subscribe: vi.fn() },
      getAdapter: (name: string) => {
        if (name === 'serviceTransport') {
          return serviceTransport;
        }
        if (name === 'documentDatabase') {
          return docs;
        }
        return undefined;
      },
      hasResourceBroker: false,
    } as unknown as ServiceContext['platform'],
    projectRoot: rootDir,
    platformRoot: rootDir,
    port: 0,
    host: '127.0.0.1',
    logger,
    activeWork: { count: 0, track: (fn: unknown) => fn } as unknown as ServiceContext['activeWork'],
    publishListenAddress: async () => {},
    runtime: {
      effectiveConfig: { platform: { deployment: { topology } } },
      catalog: {
        snapshot: () => ({ manifests: [] }),
      },
    } as unknown as ServiceContext['runtime'],
    netOffset: 0,
  };
}

describe('local -> secured gateway restart auth sync', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kb-gw-local-to-secured-'));
    process.env = { ...originalEnv };
    process.env.GATEWAY_JWT_SECRET = 'test-local-to-secured-jwt-secret-min-32-chars!!';
    process.env.GATEWAY_INTERNAL_SECRET = 'test-internal-secret-min-32-chars!!';
    delete process.env.GATEWAY_BOOTSTRAP_TENANT_ID;
  });

  afterEach(async () => {
    process.env = originalEnv;
    await rm(tempDir, { recursive: true, force: true });
  });

  it('keeps local RBAC sync on "local" so secured restart initializes "kblabs-cloud" at policyRevision 1', async () => {
    const dbFile = join(tempDir, 'platform.sqlite');

    // Boot 1: local mode against fresh SQLite DB
    const localDocs = createSqliteDocumentDatabase({ filename: dbFile, wal: true, ttlSweepIntervalMs: 0 });
    let localUserAuth: UserAuthServerDeps | undefined;
    const stopLocal = await startGateway(makeServiceContext(tempDir, localDocs, 'local'), {
      configScope: 'platform',
      documentDatabase: localDocs,
      configure: (cfg) => GatewayConfigSchema.parse({
        ...cfg,
        host: '127.0.0.1',
        access: { mode: 'local' },
        auth: { enabled: false },
      }),
      onUserAuthReady: (ua) => {
        localUserAuth = ua;
      },
    });

    try {
      expect(localUserAuth).toBeDefined();
      expect(localUserAuth!.bootstrapTenantId).toBe('local');

      // Simulate Host's syncHostPluginRbacCatalog using userAuth.bootstrapTenantId
      await localUserAuth!.roles!.ensureBuiltInRoles(localUserAuth!.bootstrapTenantId);
      await localUserAuth!.rbacPluginCatalog!.syncInstalledPlugins(localUserAuth!.bootstrapTenantId, []);

      expect(await localUserAuth!.policyRevisions!.getAuthoritativeRevision('local')).toBeGreaterThanOrEqual(1);
      expect(await localUserAuth!.policyRevisions!.getAuthoritativeRevision('kblabs-cloud')).toBeNull();
    } finally {
      await stopLocal();
      await localDocs.close();
    }

    // Boot 2: secured mode against the EXACT same SQLite DB
    const securedDocs = createSqliteDocumentDatabase({ filename: dbFile, wal: true, ttlSweepIntervalMs: 0 });
    let securedUserAuth: UserAuthServerDeps | undefined;
    const stopSecured = await startGateway(makeServiceContext(tempDir, securedDocs, 'cloud'), {
      configScope: 'platform',
      documentDatabase: securedDocs,
      configure: (cfg) => GatewayConfigSchema.parse({
        ...cfg,
        host: '127.0.0.1',
        access: { mode: 'secured' },
        auth: { enabled: true },
      }),
      onUserAuthReady: (ua) => {
        securedUserAuth = ua;
      },
    });

    try {
      expect(securedUserAuth).toBeDefined();
      expect(securedUserAuth!.bootstrapTenantId).toBe('kblabs-cloud');
      expect(await securedUserAuth!.policyRevisions!.getAuthoritativeRevision('kblabs-cloud')).toBe(1);
    } finally {
      await stopSecured();
      await securedDocs.close();
    }
  });
});

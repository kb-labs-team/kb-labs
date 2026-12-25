import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createContextLogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { MarketplaceSource } from '@kb-labs/marketplace-contracts';
import { MarketplaceService } from '@kb-labs/marketplace-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../server.js';

const internalSecret = 'marketplace-parity-test-secret';

describe('Marketplace API Registry install route & auth parity', () => {
  let root: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  let previousSecret: string | undefined;

  beforeEach(async () => {
    previousSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = internalSecret;
    root = await mkdtemp(path.join(tmpdir(), 'kb-marketplace-parity-'));
    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const source: MarketplaceSource = {
      kind: 'registry',
      resolve: async () => {
        throw new Error('not implemented in stub');
      },
      install: async () => {
        throw new Error('not implemented in stub');
      },
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
      remove: async () => undefined,
      resolveIdentity: async () => ({ status: 'not-found-unowned' }),
    };
    const service = new MarketplaceService({
      platformRoot: root,
      logger: baseLogger,
      sources: [source],
      resolveSelectedAdapterSlot: async () => null,
    });
    server = await createServer({
      service,
      logger,
    });
  });

  afterEach(async () => {
    if (previousSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = previousSecret;
    }
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });

  // case: S-431.5
  it('registers POST /api/v1/marketplace/packages/registry/install instead of returning 404', async () => {
    const adminHeaders = forwardedIdentityHeaders({
      type: 'user',
      userId: 'admin-1',
      namespaceId: 'tenant-1',
      tier: 'pro',
      permissions: ['plugins:write'],
    }, internalSecret);

    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: adminHeaders,
      payload: {
        spec: '@kb-labs/commit@2.121.0',
        scope: 'project',
        projectRoot: root,
      },
    });

    expect(res.statusCode).not.toBe(404);
  });

  // case: S-431.3
  it('rejects viewer without marketplace:read from reading GET /api/v1/marketplace/packages', async () => {
    const viewerHeaders = forwardedIdentityHeaders({
      type: 'user',
      userId: 'viewer-1',
      namespaceId: 'tenant-1',
      tier: 'free',
      permissions: ['plugins:read'],
    }, internalSecret);

    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/marketplace/packages?scope=platform',
      headers: viewerHeaders,
    });

    expect(res.statusCode).toBe(403);
  });
});

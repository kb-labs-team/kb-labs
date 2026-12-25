import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createContextLogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { MarketplaceService } from '@kb-labs/marketplace-core';
import { createServer } from '../server.js';

const SECRET = 'wave2-test-secret';

function signedHeaders(permissions: string[], userId = 'u-test'): Record<string, string> {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      userId,
      namespaceId: 'local',
      tier: 'pro',
      permissions,
    },
    SECRET,
  );
}

describe('Marketplace trust, sources, and PermissionDiffGate API', () => {
  let root: string;
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = SECRET;
    root = mkdtempSync(path.join(tmpdir(), 'kb-mkt-trust-api-'));
  });

  afterEach(() => {
    if (prevSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
    }
    rmSync(root, { recursive: true, force: true });
  });

  async function buildApp() {
    const baseLogger = new NoOpLogger();
    const logger = createContextLogger(baseLogger, {
      applicationId: 'marketplace-api-test',
      serviceId: 'marketplace',
      instanceId: 'test',
      layer: 'service',
    });
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [],
      logger: baseLogger,
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
    });
    return createServer({ service, logger });
  }

  // case: S-433.4
  it('enforces marketplace:trust for grant/revoke and stores grants outside marketplace.lock', async () => {
    const app = await buildApp();
    try {
      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE, PERMISSIONS.MARKETPLACE_READ]),
        payload: {
          id: 'local-tool',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'a'.repeat(64),
          source: 'local',
        },
      });
      expect(denied.statusCode).toBe(403);

      const granted = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/grant',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: {
          id: 'local-tool',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          mode: 'pinned',
          version: '1.0.0',
          artifactSha256: 'a'.repeat(64),
          source: 'local',
          permissions: { fs: { read: ['**/*'] } },
        },
      });
      expect(granted.statusCode).toBe(200);
      expect(granted.json().data.grant.id).toBe('local-tool');

      const listed = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/trust',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data.grants).toHaveLength(1);

      const revoked = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/trust/revoke',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_TRUST]),
        payload: { id: 'local-tool', scope: 'project', projectId: 'proj-a' },
      });
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json().data.revoked).toBe(true);
      expect(revoked.json().data.requiresReload).toBe(true);
    } finally {
      await app.close();
    }
  });

  // case: S-434.1
  it('manages named multi-registry sources with redacted authToken', async () => {
    const app = await buildApp();
    try {
      const added = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        payload: {
          name: 'acme',
          tier: 'corporate',
          url: 'https://registry.acme.example',
          signingPublicKey: 'ed25519:acme-key',
          authToken: 'secret-token-value',
        },
      });
      expect(added.statusCode).toBe(200);
      const body = added.json();
      expect(body.data.source.name).toBe('acme');
      expect(body.data.source.hasAuthToken).toBe(true);
      expect(JSON.stringify(body)).not.toContain('secret-token-value');

      const listed = await app.inject({
        method: 'GET',
        url: '/api/v1/marketplace/sources',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data.sources).toHaveLength(1);

      const removed = await app.inject({
        method: 'DELETE',
        url: '/api/v1/marketplace/sources/acme',
        headers: signedHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().data.sources).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  // case: S-433.6
  it('computes authoritative permission diff and fingerprint including **/* wildcards', async () => {
    const app = await buildApp();
    try {
      const plan = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/plan',
        headers: signedHeaders([PERMISSIONS.MARKETPLACE_READ]),
        payload: {
          canonicalId: '@acme/helper',
          kind: 'plugin',
          scope: 'project',
          projectId: 'proj-a',
          source: 'registry',
          targetVersion: '2.0.0',
          currentPermissions: { fs: { read: ['src/**'] } },
          nextPermissions: { fs: { read: ['src/**', '**/*'] } },
        },
      });
      expect(plan.statusCode).toBe(200);
      const data = plan.json().data;
      expect(data.requiresApproval).toBe(true);
      expect(data.addedPermissions).toContain('fs.read:**/*');
      expect(typeof data.permissionsFingerprint).toBe('string');
      expect(typeof data.targetDigest).toBe('string');

      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/marketplace/packages/update',
        headers: signedHeaders([PERMISSIONS.PLUGINS_WRITE]),
        payload: {
          scope: 'project',
          projectRoot: root,
          packageIds: ['@acme/helper'],
          currentPermissions: { fs: { read: ['src/**'] } },
          nextPermissions: { fs: { read: ['src/**', '**/*'] } },
        },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED');
    } finally {
      await app.close();
    }
  });
});

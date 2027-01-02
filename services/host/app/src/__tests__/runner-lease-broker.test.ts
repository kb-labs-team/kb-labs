/**
 * Integration tests for Host runner-lease broker endpoints
 * (`/api/v1/platform/mcp/runner-leases` & `/:leaseId/revoke`, `ADR-0077`, `S-508.6`).
 */

import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthenticatedPrincipal } from '@kb-labs/core-contracts';
import type { IProjectRegistry } from '@kb-labs/core-project-registry';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { createPlatformMcpRoutes } from '../platform-mcp-routes.js';

const HOST_SECRET = 'host-broker-internal-secret';
const RUNTIME_TOKEN = 'prj-runtime-token-1';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kb-host-lease-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Host runner-lease broker routes (S-508.6)', () => {
  // case: S-508.6
  it('enforces runtime token, plugin platform.mcp grant, and non-delegated caller on BOTH issue and revoke before forwarding with Host secret', async () => {
    const captured: Array<{ url: string; secret: string | undefined; body: Record<string, unknown> }> = [];
    const gateway = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += String(chunk); });
      req.on('end', () => {
        captured.push({
          url: req.url ?? '',
          secret: typeof req.headers['x-internal-secret'] === 'string' ? req.headers['x-internal-secret'] : undefined,
          body: raw ? JSON.parse(raw) as Record<string, unknown> : {},
        });
        res.writeHead(req.url?.endsWith('/revoke') ? 200 : 201, { 'content-type': 'application/json' });
        if (req.url?.endsWith('/revoke')) {
          res.end(JSON.stringify({ revoked: true, status: 'revoked' }));
        } else {
          res.end(JSON.stringify({
            leaseId: 'lease-gw-1',
            token: ['kbl', 'pat', 'brokered12345678'].join('_'),
            envVarName: 'KB_MCP_TOKEN',
            isolatedEnvVarName: 'KB_MCP_TOKEN_11223344',
            expiresAt: Date.now() + 300_000,
          }));
        }
      });
    });
    await new Promise<void>((resolve) => { gateway.listen(0, '127.0.0.1', () => { resolve(); }); });
    const address = gateway.address();
    if (!address || typeof address === 'string') { throw new Error('expected TCP address'); }

    const platformRoot = await makeTempDir();
    const projectRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    const projectId = 'prj_0123456789abcdef';

    const app = Fastify();
    let currentAuth: AuthContext = {
      type: 'user',
      source: 'browser-session',
      namespaceId: 'tenant-1',
      tier: 'pro',
      userId: 'usr_real',
      permissions: ['plugins:read'],
    };
    let currentPrincipal: AuthenticatedPrincipal = {
      kind: 'human',
      tenantId: 'tenant-1',
      userId: 'usr_real',
      sessionFamilyId: 'fam_real_123',
      assurance: 'browser-operator',
    };

    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = currentAuth;
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = currentPrincipal;
    });

    await app.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry: {
          getById: async () => ({
            project: { id: projectId, name: 'demo', status: 'active', path: projectRoot },
            pathExists: true,
            stateDir: path.join(platformRoot, 'state', projectId),
          }),
        } as unknown as IProjectRegistry,
        authEnabled: true,
        getGatewayOrigin: () => `http://127.0.0.1:${address.port}`,
        getInternalSecret: () => HOST_SECRET,
        verifyProjectRuntimeToken: (pid, token) => pid === projectId && token === RUNTIME_TOKEN,
        getPluginManifests: () => [
          { pluginId: '@kb-labs/agents', manifest: { permissions: { platform: { mcp: { discover: true, call: true } } } } },
          { pluginId: '@kb-labs/no-mcp', manifest: { permissions: {} } },
        ],
      }),
    );

    try {
      const noToken = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents' },
        payload: { projectId, runId: 'run-1', backendId: 'agy' },
      });
      expect(noToken.statusCode).toBe(403);

      const noGrant = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/no-mcp', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-1', backendId: 'agy' },
      });
      expect(noGrant.statusCode).toBe(403);

      // Revoke must also reject plugins without platform.mcp grant.
      const revokeNoGrant = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases/lease-gw-1/revoke',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/no-mcp', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-1' },
      });
      expect(revokeNoGrant.statusCode).toBe(403);

      // Delegated PAT callers cannot mint OR revoke runner leases.
      currentAuth = { ...currentAuth, source: 'api-token', type: 'machine' };
      const delegated = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-1', backendId: 'agy' },
      });
      expect(delegated.statusCode).toBe(403);
      const delegatedRevoke = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases/lease-gw-1/revoke',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-1' },
      });
      expect(delegatedRevoke.statusCode).toBe(403);
      expect(captured).toHaveLength(0);

      // Restore human browser caller; forged tenantId/userId in body must be ignored.
      currentAuth = { ...currentAuth, source: 'browser-session', type: 'user' };
      currentPrincipal = {
        kind: 'human',
        tenantId: 'tenant-1',
        userId: 'usr_real',
        sessionFamilyId: 'fam_real_123',
        assurance: 'browser-operator',
      };

      const invalidScope = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-bad-scope', backendId: 'agy', executionScope: 'admin' },
      });
      expect(invalidScope.statusCode).toBe(400);
      const numericScope = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-bad-scope-2', backendId: 'agy', executionScope: 123 },
      });
      expect(numericScope.statusCode).toBe(400);
      expect(captured).toHaveLength(0);

      const issued = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: {
          projectId,
          runId: 'run-1',
          backendId: 'agy',
          executionScope: 'dev',
          tenantId: 'spoofed-tenant',
          userId: 'spoofed-user',
        },
      });
      expect(issued.statusCode).toBe(200);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.url).toBe('/internal/auth/runner-leases');
      expect(captured[0]!.secret).toBe(HOST_SECRET);
      expect(captured[0]!.body).toMatchObject({
        tenantId: 'tenant-1',
        userId: 'usr_real',
        principalKind: 'human',
        sessionFamilyId: 'fam_real_123',
        projectId,
        runId: 'run-1',
        backendId: 'agy',
        executionScope: 'dev',
      });

      // Malformed supplied runId values on revoke MUST return 400 and never forward to Gateway.
      for (const badRunId of ['', '   ', 123, 'bad\nid']) {
        const badRevoke = await app.inject({
          method: 'POST',
          url: '/api/v1/platform/mcp/runner-leases/lease-gw-1/revoke',
          headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
          payload: { projectId, runId: badRunId },
        });
        expect(badRevoke.statusCode).toBe(400);
      }
      expect(captured).toHaveLength(1);

      const revoked = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/runner-leases/lease-gw-1/revoke',
        headers: { 'x-kb-mcp-plugin-id': '@kb-labs/agents', 'x-kb-project-runtime-token': RUNTIME_TOKEN },
        payload: { projectId, runId: 'run-1', tenantId: 'spoofed-tenant', userId: 'spoofed-user' },
      });
      expect(revoked.statusCode).toBe(200);
      expect(captured).toHaveLength(2);
      expect(captured[1]!.url).toBe('/internal/auth/runner-leases/lease-gw-1/revoke');
      expect(captured[1]!.secret).toBe(HOST_SECRET);
      expect(captured[1]!.body).toEqual({ tenantId: 'tenant-1', userId: 'usr_real', projectId, runId: 'run-1' });
    } finally {
      await app.close();
      await new Promise<void>((resolve) => { gateway.close(() => { resolve(); }); });
    }
  });
});

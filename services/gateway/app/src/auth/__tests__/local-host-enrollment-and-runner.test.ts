// Regression tests for local-mode (`authEnabled: false`) host enrollment (`kbl_enroll_*`),
// enrolled host-runner machine token auth (`kbl_host_*`), and durable `host_tokens` cold-store
// fallback across Gateway restarts (cache wipe).
import { describe, expect, it } from 'vitest';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import { HostStore } from '@kb-labs/gateway-core';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { createServer } from '../../server.js';
import { HostRegistry } from '../../hosts/registry.js';
import { resolveToken } from '../tokens.js';

const JWT = { secret: 'local-host-auth-test-secret-at-least-32-chars' };

function createLocalServer(cache: InMemoryCache, hostRegistry: HostRegistry) {
  return createServer(
    GatewayConfigSchema.parse({
      port: 0,
      host: '127.0.0.1',
      upstreams: {},
      staticTokens: {},
      auth: { enabled: false },
    }),
    cache,
    new NoOpLogger(),
    JWT,
    hostRegistry,
    mockServiceTransport(),
  );
}

describe('local-mode host enrollment, runner token precedence, and restart durability', () => {
  // case: S-421.1
  it('allows single-use kbl_enroll_* strictly on POST /hosts/register and rejects invalid/replayed/other-route uses without falling back to local-admin', async () => {
    const docs = createInMemoryDocumentDatabase();
    const cache = new InMemoryCache();
    const hostRegistry = new HostRegistry(cache, new HostStore(docs));
    const app = await createLocalServer(cache, hostRegistry);

    try {
      const enrollRes = await app.inject({
        method: 'POST',
        url: '/hosts/enrollments',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060' },
        payload: { namespaceId: 'local', ttlMs: 60_000, projectIds: ['prj_demo'] },
      });
      expect(enrollRes.statusCode).toBe(201);
      const enrollToken: string = enrollRes.json().data.token;
      expect(enrollToken.startsWith('kbl_enroll_')).toBe(true);

      // Enrollment tokens must NEVER authenticate other routes in local mode.
      const enrollOnHostsList = await app.inject({
        method: 'GET',
        url: '/hosts',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${enrollToken}` },
      });
      expect(enrollOnHostsList.statusCode).toBe(401);

      const enrollOnIssue = await app.inject({
        method: 'POST',
        url: '/hosts/enrollments',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${enrollToken}` },
        payload: { namespaceId: 'local' },
      });
      expect(enrollOnIssue.statusCode, enrollOnIssue.body).toBe(401);

      // Invalid enrollment token on POST /hosts/register -> 401 (never local-admin).
      const fakeEnrollToken = ['kbl_enroll', 'invalid_token_value'].join('_');
      const invalidRegister = await app.inject({
        method: 'POST',
        url: '/hosts/register',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${fakeEnrollToken}` },
        payload: {
          name: 'bad-node',
          namespaceId: 'local',
          capabilities: ['execution'],
          workspacePaths: ['/tmp/ws'],
        },
      });
      expect(invalidRegister.statusCode).toBe(401);

      // Valid single-use enrollment token -> 201 and returns hostId + kbl_host_* machineToken.
      const registerRes = await app.inject({
        method: 'POST',
        url: '/hosts/register',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${enrollToken}` },
        payload: {
          name: 'mac-local-01',
          namespaceId: 'local',
          capabilities: ['execution'],
          workspacePaths: ['/tmp/ws'],
        },
      });
      expect(registerRes.statusCode, registerRes.body).toBe(201);
      const registered = registerRes.json().data ?? registerRes.json();
      expect(registered.hostId).toMatch(/^host_/);
      expect(registered.machineToken.startsWith('kbl_host_')).toBe(true);

      // Replay of the same single-use enrollment token -> 401.
      const replayRes = await app.inject({
        method: 'POST',
        url: '/hosts/register',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${enrollToken}` },
        payload: {
          name: 'mac-local-02',
          namespaceId: 'local',
          capabilities: ['execution'],
          workspacePaths: ['/tmp/ws'],
        },
      });
      expect(replayRes.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  // case: S-421.4
  it('authenticates valid kbl_host_* strictly on host-runner routes, rejects unknown tokens, and falls back to durable HostStore after cache wipe', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new HostStore(docs);
    const cache1 = new InMemoryCache();
    const registry1 = new HostRegistry(cache1, store);
    const app1 = await createLocalServer(cache1, registry1);

    let hostId = '';
    let machineToken = '';
    try {
      const enrollRes = await app1.inject({
        method: 'POST',
        url: '/hosts/enrollments',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060' },
        payload: { namespaceId: 'local', ttlMs: 60_000 },
      });
      const enrollToken: string = enrollRes.json().data.token;

      const registerRes = await app1.inject({
        method: 'POST',
        url: '/hosts/register',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${enrollToken}` },
        payload: {
          name: 'mac-durable-01',
          namespaceId: 'local',
          capabilities: ['execution'],
          workspacePaths: ['/tmp/ws'],
        },
      });
      expect(registerRes.statusCode, registerRes.body).toBe(201);
      const registered = registerRes.json().data ?? registerRes.json();
      hostId = registered.hostId;
      machineToken = registered.machineToken;

      // Valid host-runner token accesses own host descriptor and own lease claim route.
      const ownHost = await app1.inject({
        method: 'GET',
        url: `/hosts/${hostId}`,
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${machineToken}` },
      });
      expect(ownHost.statusCode, ownHost.body).toBe(200);
      expect(ownHost.json().data.hostId).toBe(hostId);

      // Lease queue is not mounted in this minimal test server, so reaching 404 (not 401/403)
      // proves authMiddleware admitted the host-runner to its own lease claim endpoint.
      const ownClaim = await app1.inject({
        method: 'POST',
        url: `/hosts/${hostId}/leases/claim`,
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${machineToken}` },
        payload: {},
      });
      expect(ownClaim.statusCode).toBe(404);

      // Cross-host and admin routes are strictly denied (403).
      const otherHost = await app1.inject({
        method: 'GET',
        url: '/hosts/host_someone_else',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${machineToken}` },
      });
      expect(otherHost.statusCode).toBe(403);

      const issueWithHostToken = await app1.inject({
        method: 'POST',
        url: '/hosts/enrollments',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${machineToken}` },
        payload: { namespaceId: 'local' },
      });
      expect(issueWithHostToken.statusCode, issueWithHostToken.body).toBe(403);

      const listHostsWithHostToken = await app1.inject({
        method: 'GET',
        url: '/hosts',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${machineToken}` },
      });
      expect(listHostsWithHostToken.statusCode, listHostsWithHostToken.body).toBe(200);

      // Unknown kbl_host_* token -> 401 (never local-admin).
      const bogusHostToken = ['kbl_host', 'does_not_exist'].join('_');
      const bogusRes = await app1.inject({
        method: 'GET',
        url: `/hosts/${hostId}`,
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${bogusHostToken}` },
      });
      expect(bogusRes.statusCode).toBe(401);
    } finally {
      await app1.close();
    }

    // Simulate Gateway restart: brand-new empty InMemoryCache backed by the same HostStore.
    const cache2 = new InMemoryCache();
    const registry2 = new HostRegistry(cache2, store);
    await registry2.restore();
    const app2 = await createLocalServer(cache2, registry2);

    try {
      const resolved = await resolveToken(machineToken, cache2, JWT, registry2);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.payload.type).toBe('machine');
        expect(resolved.payload.source).toBe('host-runner');
        expect(resolved.payload.userId).toBe(hostId);
        expect(resolved.payload.namespaceId).toBe('local');
      }

      const ownHostAfterRestart = await app2.inject({
        method: 'GET',
        url: `/hosts/${hostId}`,
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4060', authorization: `Bearer ${machineToken}` },
      });
      expect(ownHostAfterRestart.statusCode).toBe(200);
      expect(ownHostAfterRestart.json().data.hostId).toBe(hostId);
    } finally {
      await app2.close();
    }
  });
});

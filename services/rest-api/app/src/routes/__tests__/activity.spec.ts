import Fastify from 'fastify';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerProjectActivityRoutes } from '../activity.js';

const secret = 'activity-test-internal-secret';
const publisher: AuthContext = {
  type: 'machine', userId: 'publisher', tokenId: 'token', namespaceId: 'tenant', tier: 'free',
  permissions: ['activity:read', 'activity:publish', 'activity:update'],
};

afterEach(() => vi.unstubAllEnvs());

describe('project Activity REST', () => {
  it('requires a verified identity and enforces project, tenant and permission boundaries', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', secret);
    const docs = new InMemoryDocumentDatabase();
    const app = Fastify();
    const other = Fastify();
    await registerProjectActivityRoutes(app, { projectId: 'project-a', documentDatabase: docs });
    await registerProjectActivityRoutes(other, { projectId: 'project-b', documentDatabase: docs });
    const headers = { ...forwardedIdentityHeaders(publisher, secret), 'x-kb-project-id': 'project-a' };
    const call = (operation: string, payload: object, selected = headers) =>
      app.inject({ method: 'POST', url: '/api/v1/activity/' + operation, headers: selected, payload });
    try {
      expect((await call('activity.create', { source: 'source', title: 'Private', requestKey: 'key' },
        { 'x-kb-project-id': 'project-a' })).statusCode).toBe(401);
      const created = await call('activity.create', { source: 'source', title: 'Private', requestKey: 'key' });
      expect(created.statusCode).toBe(200);
      const record = created.json().data;
      const read = await call('activity.read', { id: record.id });
      expect(read.json().data.record.id).toBe(record.id);
      const denied = await call('activity.update', { id: record.id, expectedVersion: 1, patch: { title: 'Changed' }, requestKey: 'update' },
        { ...forwardedIdentityHeaders({ ...publisher, permissions: ['activity:read'] }, secret), 'x-kb-project-id': 'project-a' });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe('KB_ACTIVITY_FORBIDDEN');
      const otherTenant = await call('activity.read', { id: record.id }, {
        ...forwardedIdentityHeaders({ ...publisher, namespaceId: 'other' }, secret), 'x-kb-project-id': 'project-a',
      });
      expect(otherTenant.statusCode).toBe(404);
      const otherProject = await other.inject({ method: 'POST', url: '/api/v1/activity/activity.read',
        headers: { ...forwardedIdentityHeaders(publisher, secret), 'x-kb-project-id': 'project-b' }, payload: { id: record.id } });
      expect(otherProject.statusCode).toBe(404);
      expect((await call('activity.read', { id: record.id }, { ...headers, 'x-kb-project-id': 'project-b' })).statusCode).toBe(401);
    } finally {
      await app.close();
      await other.close();
    }
  });
});

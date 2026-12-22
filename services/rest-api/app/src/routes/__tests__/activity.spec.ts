import Fastify from 'fastify';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerProjectActivityRoutes } from '../activity.js';
import { resolveActivityIdentity } from '../activity-identity.js';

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

  // case: S-357.3
  // case: S-357.4
  it('enforces cross-project link isolation and owner-only updates for Workflow, Marketplace, and custom sources', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', secret);
    const docs = new InMemoryDocumentDatabase();
    const appA = Fastify();
    const appB = Fastify();
    await registerProjectActivityRoutes(appA, { projectId: 'project-a', documentDatabase: docs });
    await registerProjectActivityRoutes(appB, { projectId: 'project-b', documentDatabase: docs });
    const ownerHeaders = { ...forwardedIdentityHeaders(publisher, secret), 'x-kb-project-id': 'project-a' };
    const otherPublisher: AuthContext = { ...publisher, userId: 'other-publisher', tokenId: 'token-2' };
    const otherHeaders = { ...forwardedIdentityHeaders(otherPublisher, secret), 'x-kb-project-id': 'project-a' };
    const projectBHeaders = { ...forwardedIdentityHeaders(publisher, secret), 'x-kb-project-id': 'project-b' };

    try {
      for (const source of ['Workflow', 'Marketplace', 'custom-ext-source']) {
        const created = await appA.inject({
          method: 'POST',
          url: '/api/v1/activity/activity.create',
          headers: ownerHeaders,
          payload: { source, title: `Initial ${source}`, requestKey: `create-${source}` },
        });
        expect(created.statusCode).toBe(200);
        const record = created.json().data as { id: string; version: number; source: string; title: string };
        expect(record.source).toBe(source);

        const denied = await appA.inject({
          method: 'POST',
          url: '/api/v1/activity/activity.update',
          headers: otherHeaders,
          payload: { id: record.id, expectedVersion: record.version, patch: { title: 'Tampered' }, requestKey: `deny-${source}` },
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error.code).toBe('KB_ACTIVITY_FORBIDDEN');

        const unchanged = await appA.inject({
          method: 'POST',
          url: '/api/v1/activity/activity.read',
          headers: ownerHeaders,
          payload: { id: record.id },
        });
        expect(unchanged.json().data.record).toMatchObject({ id: record.id, source, title: `Initial ${source}`, version: 1 });

        // Cross-project child linking fails with 404.
        const crossChild = await appB.inject({
          method: 'POST',
          url: '/api/v1/activity/activity.create',
          headers: projectBHeaders,
          payload: { source, title: 'Cross child', parentId: record.id, requestKey: `cross-${source}` },
        });
        expect(crossChild.statusCode).toBe(404);
      }

      // Authorized update by owner on its own custom-source activity succeeds without registration.
      const own = await appA.inject({
        method: 'POST',
        url: '/api/v1/activity/activity.create',
        headers: otherHeaders,
        payload: { source: 'unregistered-label', title: 'Own start', requestKey: 'own-start' },
      });
      const ownRecord = own.json().data as { id: string };
      const ownUpdate = await appA.inject({
        method: 'POST',
        url: '/api/v1/activity/activity.update',
        headers: otherHeaders,
        payload: { id: ownRecord.id, expectedVersion: 1, patch: { title: 'Own done', status: 'completed' }, requestKey: 'own-done' },
      });
      expect(ownUpdate.statusCode).toBe(200);
      expect(ownUpdate.json().data).toMatchObject({ id: ownRecord.id, source: 'unregistered-label', title: 'Own done', version: 2 });
    } finally {
      await appA.close();
      await appB.close();
    }
  });

  // case: S-369.10
  it('allows only a verified browser session with answer permission to satisfy human-only and operator-only approvals', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', secret);
    const docs = new InMemoryDocumentDatabase();
    const app = Fastify();
    await registerProjectActivityRoutes(app, { projectId: 'project-a', documentDatabase: docs });
    const ownerHeaders = { ...forwardedIdentityHeaders(publisher, secret), 'x-kb-project-id': 'project-a' };
    const machineWithAnswer: AuthContext = {
      type: 'machine', userId: 'local-admin', tokenId: 'api-token-1', namespaceId: 'tenant', tier: 'pro',
      permissions: ['activity:read', 'activity:answer'],
    };
    const userApiToken: AuthContext = {
      type: 'user', userId: 'alice', tokenId: 'api-token-2', namespaceId: 'tenant', tier: 'pro',
      permissions: ['activity:read', 'activity:answer'],
    };
    const browserSessionNoPerm: AuthContext = {
      type: 'user', userId: 'bob', source: 'browser-session', namespaceId: 'tenant', tier: 'pro',
      permissions: ['activity:read'],
    };
    const browserSession: AuthContext = {
      type: 'user', userId: 'alice', source: 'browser-session', namespaceId: 'tenant', tier: 'pro',
      permissions: ['activity:read', 'activity:answer'],
    };

    try {
      const root = (await app.inject({
        method: 'POST', url: '/api/v1/activity/activity.create', headers: ownerHeaders,
        payload: { source: 'agents', title: 'Turn', requestKey: 'turn-1' },
      })).json().data as { id: string };

      const operatorApproval = (await app.inject({
        method: 'POST', url: '/api/v1/activity/activity.interaction.open', headers: ownerHeaders,
        payload: {
          activityId: root.id, kind: 'choice', prompt: 'Allow shell command?',
          choices: ['approve', 'decline'], inputSchema: { type: 'string', enum: ['approve', 'decline'] },
          operatorOnly: true, requestKey: 'open-op',
        },
      })).json().data as { id: string };

      const humanApproval = (await app.inject({
        method: 'POST', url: '/api/v1/activity/activity.interaction.open', headers: ownerHeaders,
        payload: {
          activityId: root.id, kind: 'acknowledgement', prompt: 'Approve human-only action',
          inputSchema: { type: 'boolean' }, humanOnly: true, operatorOnly: true, requestKey: 'open-human',
        },
      })).json().data as { id: string };

      for (const [label, auth, expectedStatus] of [
        ['machine-token', machineWithAnswer, 403],
        ['user-api-token', userApiToken, 403],
        ['browser-no-perm', browserSessionNoPerm, 403],
      ] as const) {
        const headers = { ...forwardedIdentityHeaders(auth, secret), 'x-kb-project-id': 'project-a' };
        expect(resolveActivityIdentity(headers, 'project-a', false, secret)?.canApprove).toBeFalsy();
        const opRes = await app.inject({
          method: 'POST', url: '/api/v1/activity/activity.interaction.answer', headers,
          payload: { id: operatorApproval.id, expectedVersion: 1, answer: 'approve', requestKey: `op-${label}` },
        });
        expect(opRes.statusCode, `operatorOnly via ${label}`).toBe(expectedStatus);
        const humanRes = await app.inject({
          method: 'POST', url: '/api/v1/activity/activity.interaction.answer', headers,
          payload: { id: humanApproval.id, expectedVersion: 1, answer: true, requestKey: `human-${label}` },
        });
        expect(humanRes.statusCode, `humanOnly via ${label}`).toBe(expectedStatus);
      }

      // Verified signed-in browser session succeeds on both approvals and grants canApprove.
      const sessionHeaders = { ...forwardedIdentityHeaders(browserSession, secret), 'x-kb-project-id': 'project-a' };
      expect(resolveActivityIdentity(sessionHeaders, 'project-a', false, secret)?.canApprove).toBe(true);
      const opOk = await app.inject({
        method: 'POST', url: '/api/v1/activity/activity.interaction.answer', headers: sessionHeaders,
        payload: { id: operatorApproval.id, expectedVersion: 1, answer: 'approve', requestKey: 'op-session' },
      });
      expect(opOk.statusCode).toBe(200);
      expect(opOk.json().data.interactionId).toBe(operatorApproval.id);

      const humanOk = await app.inject({
        method: 'POST', url: '/api/v1/activity/activity.interaction.answer', headers: sessionHeaders,
        payload: { id: humanApproval.id, expectedVersion: 1, answer: true, requestKey: 'human-session' },
      });
      expect(humanOk.statusCode).toBe(200);
      expect(humanOk.json().data.interactionId).toBe(humanApproval.id);
    } finally {
      await app.close();
    }
  });

  // case: S-354.1
  it('allows project Activity reads in local mode without GATEWAY_INTERNAL_SECRET while keeping cross-project and secured mode fail-closed', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_MCP_AUTH_MODE', '');
    const docs = new InMemoryDocumentDatabase();
    const localConfig = {
      getConfig: async (section: string) => section === 'gateway' ? { access: { mode: 'local' } } : undefined,
      getRawConfig: async () => undefined,
    };
    const app = Fastify();
    await registerProjectActivityRoutes(app, { projectId: 'project-local', documentDatabase: docs, config: localConfig });
    try {
      const snapshot = await app.inject({
        method: 'POST',
        url: '/api/v1/activity/activity.snapshot',
        headers: { 'x-kb-project-id': 'project-local' },
        payload: { view: 'live' },
      });
      expect(snapshot.statusCode, snapshot.body).toBe(200);

      const notifications = await app.inject({
        method: 'POST',
        url: '/api/v1/activity/activity.notifications',
        headers: { 'x-kb-project-id': 'project-local' },
        payload: {},
      });
      expect(notifications.statusCode, notifications.body).toBe(200);

      const wrongProject = await app.inject({
        method: 'POST',
        url: '/api/v1/activity/activity.snapshot',
        headers: { 'x-kb-project-id': 'other-project' },
        payload: { view: 'live' },
      });
      expect(wrongProject.statusCode).toBe(401);

      vi.stubEnv('KB_SECURED_MODE', 'true');
      const securedNoSecret = await app.inject({
        method: 'POST',
        url: '/api/v1/activity/activity.snapshot',
        headers: { 'x-kb-project-id': 'project-local' },
        payload: { view: 'live' },
      });
      expect(securedNoSecret.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

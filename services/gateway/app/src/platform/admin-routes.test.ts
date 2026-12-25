import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { registerGatewayAdminRoutes } from './admin-routes.js';

async function buildApp(auth?: AuthContext, withAdminMeta = false) {
  const app = Fastify();
  app.addHook('onRequest', async (request) => { request.authContext = auth; });
  registerGatewayAdminRoutes(app, {
    platformConfig: {
      platform: {
        adapters: { cache: '@kb-labs/cache' },
        adapterOptions: { llm: { timeoutMs: 2000, apiKey: 'secret-value', nested: { password: 'secret-value' } } },
      },
    },
    executionMode: 'worker-pool',
    bootId: 'boot-test-1',
    activeConfigRevision: 'rev-test-1',
    ...(withAdminMeta
      ? {
          getAdminMeta: async () => ({
            capabilities: { adapters: { writable: true }, restartMode: 'launcher' as const },
            pendingRestart: {
              required: true,
              baseRevision: 'rev-test-1',
              stagedRevision: 'rev-test-2',
              changedPaths: ['platform.adapterOptions.llm.temperature'],
            },
            lastRestartOperation: null,
          }),
        }
      : {}),
    getDocument: () => ({ paths: { '/health': { get: {}, parameters: [] }, '/auth/me': { get: {} } } }),
  });
  await app.ready();
  return app;
}

const admin: AuthContext = {
  type: 'user', userId: 'admin', namespaceId: 'team', tier: 'pro', permissions: ['platform-settings:read'],
};

describe('Gateway administration', () => {
  // cases: S-362.4, S-362.5
  it('returns safe installation options and documented HTTP routes to administrators', async () => {
    const app = await buildApp(admin);
    const config = await app.inject('/api/v1/admin/platform/config');
    expect(config.statusCode).toBe(200);
    expect(config.json()).toMatchObject({
      schema: 'kb.platform.config/1',
      bootId: 'boot-test-1',
      activeConfigRevision: 'rev-test-1',
      adapters: { cache: '@kb-labs/cache' },
      adapterOptions: { llm: { timeoutMs: 2000 } },
      execution: { mode: 'worker-pool' },
      redacted: expect.arrayContaining(['llm.apiKey', 'llm.nested']),
      capabilities: { adapters: { writable: false, reason: 'unavailable' }, restartMode: 'none' },
      pendingRestart: { required: false, changedPaths: [] },
      lastRestartOperation: null,
    });
    expect(config.body).not.toContain('secret-value');
    const routes = await app.inject('/api/v1/admin/routes');
    expect(routes.json()).toMatchObject({
      schema: 'kb.routes/1', count: 2,
      routes: [{ method: 'GET', url: '/auth/me' }, { method: 'GET', url: '/health' }],
    });
    await app.close();
  });

  // cases: S-419.1
  it('reports live capabilities and pendingRestart metadata when supplied by host', async () => {
    const app = await buildApp(admin, true);
    const config = await app.inject('/api/v1/admin/platform/config');
    expect(config.statusCode).toBe(200);
    expect(config.json()).toMatchObject({
      bootId: 'boot-test-1',
      activeConfigRevision: 'rev-test-1',
      capabilities: { adapters: { writable: true }, restartMode: 'launcher' },
      pendingRestart: {
        required: true,
        baseRevision: 'rev-test-1',
        stagedRevision: 'rev-test-2',
        changedPaths: ['platform.adapterOptions.llm.temperature'],
      },
      lastRestartOperation: null,
    });
    await app.close();
  });

  // case: S-108.1
  it('denies both endpoints without the platform permission for users and machines', async () => {
    for (const auth of [
      undefined,
      { ...admin, permissions: ['projects:read'] },
      { ...admin, type: 'machine' as const, permissions: [] },
    ]) {
      const app = await buildApp(auth);
      for (const url of ['/api/v1/admin/platform/config', '/api/v1/admin/routes']) {
        expect((await app.inject(url)).statusCode).toBe(auth ? 403 : 401);
      }
      await app.close();
    }
  });
});

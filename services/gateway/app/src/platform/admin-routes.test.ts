import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { registerGatewayAdminRoutes } from './admin-routes.js';

async function buildApp(auth?: AuthContext) {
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
      adapters: { cache: '@kb-labs/cache' },
      adapterOptions: { llm: { timeoutMs: 2000 } },
      execution: { mode: 'worker-pool' },
      redacted: expect.arrayContaining(['llm.apiKey', 'llm.nested']),
    });
    expect(config.body).not.toContain('secret-value');
    const routes = await app.inject('/api/v1/admin/routes');
    expect(routes.json()).toMatchObject({
      schema: 'kb.routes/1', count: 2,
      routes: [{ method: 'GET', url: '/auth/me' }, { method: 'GET', url: '/health' }],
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

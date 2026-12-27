import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  INTENTIONAL_PUBLIC_ROUTES,
  checkRouteAuthCoverage,
  extractRoutesFromSource,
  validateRouteAuthScopes,
} from './check-route-auth-scope.mjs';

// audit: F-ARCH-06
test('an auth preHandler does not replace explicit route scope metadata', () => {
  const source = `
    export function register(app) {
      app.post('/api/v1/private', { preHandler: requireSession }, async () => ({ ok: true }));
    }
  `;

  const { fastifyRoutes } = extractRoutesFromSource(source, 'services/host/app/src/routes.ts');
  const result = validateRouteAuthScopes(fastifyRoutes);

  assert.equal(fastifyRoutes.length, 1);
  assert.equal(result.valid, false);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'MISSING_ROUTE_AUTH_SCOPE');
  assert.match(result.issues[0].message, /POST \/api\/v1\/private/);
});

test('auth coverage accepts route metadata and recognized guards, and uses exact service-scoped public exceptions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kb-route-auth-coverage-'));
  try {
    const gatewaySrc = path.join(root, 'services', 'gateway', 'app', 'src');
    const workflowSrc = path.join(root, 'services', 'workflow', 'daemon', 'src');
    const hostSrc = path.join(root, 'services', 'host', 'app', 'src');
    await Promise.all([
      mkdir(gatewaySrc, { recursive: true }),
      mkdir(workflowSrc, { recursive: true }),
      mkdir(hostSrc, { recursive: true }),
    ]);
    await writeFile(path.join(gatewaySrc, 'routes.ts'), `
      export function register(app) {
        app.route({ method: 'PUT', url: '/inline', handler: async req => { await requireAuth(req); } });
        app.get('/metadata', { config: { authScope: 'public' } }, async () => ({ ok: true }));
        app.post('/guarded', { preHandler: requireSession }, async () => ({ ok: true }));
        app.post('/payload-only', async () => ({ public: true, auth: 'not-route-metadata' }));
      }
      export function protectedGroup(app) {
        app.addHook('onRequest', verifyToken);
        app.get('/global-hook', async () => ({ ok: true }));
      }
    `);
    await writeFile(path.join(workflowSrc, 'routes.ts'), `
      export function register(server) { server.get('/health', async () => ({ ok: true })); }
    `);
    await writeFile(path.join(hostSrc, 'routes.ts'), `
      export function register(app) { app.get('/health', async () => ({ ok: true })); }
    `);

    const result = await checkRouteAuthCoverage(root, {
      files: [gatewaySrc, workflowSrc, hostSrc].map(dir => path.join(dir, 'routes.ts')),
    });
    assert.equal(result.checkedRoutes, 7);
    assert.equal(result.issues.length, 2);
    assert.ok(result.issues.some((issue) => issue.message.includes('POST /payload-only')));
    assert.ok(result.issues.some((issue) => issue.message.includes('GET /health') && issue.message.includes('host/app')));
    assert.ok(!result.issues.some((issue) => issue.message.includes('workflow/daemon')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('full scan includes new services and retires exceptions when a route gains metadata', async (t) => {
  assert.ok(INTENTIONAL_PUBLIC_ROUTES.length <= 6, 'public exceptions may only shrink');
  const root = await mkdtemp(path.join(os.tmpdir(), 'kb-auth-services-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'services', 'new-service', 'src');
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, 'register.mjs'), `
    router.post('/private', async () => ({ ok: true }));
    router.get('/guarded', async req => { await req.authenticate(); });
  `);
  await writeFile(path.join(src, 'register.test.ts'), "app.get('/fixture', handler);");
  for (const { service, method, url } of INTENTIONAL_PUBLIC_ROUTES) {
    const dir = path.join(root, 'services', service, 'src');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, encodeURIComponent(url) + '.ts');
    await writeFile(file, `app.${method.toLowerCase()}('${url}', { public: true }, handler);`);
  }
  const result = await checkRouteAuthCoverage(root);
  assert.equal(result.valid, false);
  assert.equal(result.checkedRoutes, 2 + INTENTIONAL_PUBLIC_ROUTES.length);
  assert.equal(result.issues.length, 1 + INTENTIONAL_PUBLIC_ROUTES.length);
  assert.equal(result.issues[0].code, 'MISSING_ROUTE_AUTH_COVERAGE');
  assert.match(result.issues[0].message, /POST \/private/);
  assert.equal(result.issues[0].line, 2);
  assert.ok(result.issues.slice(1).every(issue => issue.code === 'STALE_PUBLIC_ROUTE_ALLOWLIST'));
});

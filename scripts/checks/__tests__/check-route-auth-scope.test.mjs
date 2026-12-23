// case: S-401.10
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  VALID_AUTHORIZATION_SCOPES,
  checkWorkspaceRouteAuthScopes,
  extractRoutesFromSource,
  validateRouteAuthScopes,
} from '../check-route-auth-scope.mjs';
import { runExternalCheck } from '../lib/run-external-check.mjs';

const checkerPath = fileURLToPath(new URL('../check-route-auth-scope.mjs', import.meta.url));

test('validateRouteAuthScopes accepts all 6 canonical AuthorizationScope values and flags unclassified or invalid routes', () => {
  const validRoutes = VALID_AUTHORIZATION_SCOPES.map((scope, index) => ({
    method: 'GET',
    url: `/api/v1/test-${index}`,
    scope,
    ...(scope === 'organization'
      ? {
          requiredPermissions: ['iam:roles:manage'],
          minimumAssurance: 'browser-operator',
        }
      : {}),
  }));

  const okResult = validateRouteAuthScopes(validRoutes);
  assert.equal(okResult.valid, true);
  assert.deepEqual(okResult.issues, []);
  assert.equal(okResult.checkedCount, 6);

  const badResult = validateRouteAuthScopes([
    { method: 'GET', url: '/api/v1/plugins' }, // missing scope
    { method: 'POST', url: '/api/v1/plugins/install', scope: 'tenant-magic' }, // invalid scope
    {
      method: 'PUT',
      url: '/api/v1/auth/providers',
      scope: 'organization',
      minimumAssurance: 'super-admin', // invalid assurance
    },
    {
      method: 'DELETE',
      url: '/api/v1/roles/r1',
      scope: 'organization',
      requiredPermissions: ['*'], // wildcard forbidden in requiredPermissions
    },
  ]);

  assert.equal(badResult.valid, false);
  assert.equal(badResult.issues.length, 4);
  assert.ok(badResult.issues.some((i) => i.code === 'MISSING_ROUTE_AUTH_SCOPE'));
  assert.ok(badResult.issues.some((i) => i.code === 'INVALID_ROUTE_AUTH_SCOPE'));
  assert.ok(badResult.issues.some((i) => i.code === 'INVALID_ROUTE_ASSURANCE'));
  assert.ok(badResult.issues.some((i) => i.code === 'INVALID_ROUTE_PERMISSIONS'));
});

test('extractRoutesFromSource parses Fastify inline config.authScope and ROUTE_AUTH_SCOPES registries', () => {
  const source = `
    import type { FastifyInstance } from 'fastify';
    import type { RouteAuthScopeDeclaration } from '@kb-labs/core-contracts';

    export const ROUTE_AUTH_SCOPES: readonly RouteAuthScopeDeclaration[] = [
      { method: 'POST', url: '/api/v1/plugins/enable', scope: 'project', requiredPermissions: ['plugins:write'] },
    ];

    export async function register(app: FastifyInstance) {
      app.get('/api/v1/health', { config: { authScope: 'public' } }, async () => ({ ok: true }));
      app.post('/api/v1/plugins/enable', async () => ({ ok: true }));
      app.delete('/api/v1/unclassified', async () => ({ ok: true }));
    }
  `;

  const extracted = extractRoutesFromSource(source, 'services/host/app/src/sample.ts');
  assert.equal(extracted.fastifyRoutes.length, 3);

  const combined = [
    ...extracted.declaredRegistryRoutes,
    ...extracted.fastifyRoutes.filter(
      (r) =>
        !extracted.declaredRegistryRoutes.some(
          (d) => d.method === r.method && d.url === r.url,
        ),
    ),
  ];
  const validation = validateRouteAuthScopes(combined);
  assert.equal(validation.valid, false);
  assert.equal(validation.issues.length, 1);
  assert.equal(validation.issues[0].code, 'MISSING_ROUTE_AUTH_SCOPE');
  assert.match(validation.issues[0].message, /DELETE \/api\/v1\/unclassified/);
});

test('CLI check-route-auth-scope integrates with kb-devkit external-check contract on classified and unclassified fixtures', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'kb-route-auth-scope-'));
  try {
    const classifiedFile = path.join(tempDir, 'classified.route-scopes.json');
    await writeFile(
      classifiedFile,
      JSON.stringify([
        { method: 'GET', url: '/health', scope: 'public' },
        {
          method: 'GET',
          url: '/api/v1/plugins',
          scope: 'project',
          requiredPermissions: ['plugins:read'],
        },
        { method: 'PUT', url: '/state/:key', scope: 'internal-service' },
      ]),
    );

    const passRun = runExternalCheck(checkerPath, ['--fixture', classifiedFile], {
      cwd: tempDir,
    });
    assert.equal(passRun.exitCode, 0, passRun.stderr);
    assert.deepEqual(passRun.result.issues, []);

    const unclassifiedFile = path.join(tempDir, 'unclassified.ts');
    await writeFile(
      unclassifiedFile,
      `export function mount(server) {
        server.get('/api/v1/state/secret', async () => ({}));
      }\n`,
    );

    const failRun = runExternalCheck(checkerPath, ['--fixture', unclassifiedFile], {
      cwd: tempDir,
    });
    assert.equal(failRun.exitCode, 0, failRun.stderr);
    assert.equal(failRun.result.issues.length, 1);
    assert.match(failRun.result.issues[0].message, /GET \/api\/v1\/state\/secret/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('checkWorkspaceRouteAuthScopes fails closed on zero registries/routes, passes on classified workspace, and rejects unclassified Fastify routes', async () => {
  const emptyRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-route-scope-empty-'));
  const cleanRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-route-scope-clean-'));
  const unclassifiedRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-route-scope-bad-'));
  try {
    // Empty workspace: zero registries AND zero routes -> fails closed (`M6`)
    await mkdir(path.join(emptyRoot, 'services', 'gateway', 'app', 'src'), { recursive: true });
    const emptyRes = await checkWorkspaceRouteAuthScopes(emptyRoot);
    assert.equal(emptyRes.valid, false);
    assert.equal(emptyRes.checkedRoutes, 0);
    assert.ok(emptyRes.issues.some((i) => i.code === 'EMPTY_ROUTE_SCOPE_REGISTRIES'));
    assert.ok(emptyRes.issues.some((i) => i.code === 'EMPTY_ROUTE_COLLECTION'));

    // Clean workspace: registry + matching Fastify route + inline annotated route -> valid with checkedRoutes > 0
    const cleanSrcDir = path.join(cleanRoot, 'services', 'gateway', 'app', 'src');
    await mkdir(cleanSrcDir, { recursive: true });
    await writeFile(
      path.join(cleanSrcDir, 'route-auth-scopes.json'),
      JSON.stringify([
        { method: 'GET', url: '/api/v1/projects', scope: 'project', requiredPermissions: ['projects:read'] },
      ]),
    );
    await writeFile(
      path.join(cleanSrcDir, 'routes.ts'),
      `export function mount(app, server, map) {
        app.get('/api/v1/projects', async () => ({ ok: true }));
        server.get('/health', { config: { authScope: 'public' } }, async () => ({ ok: true }));
        // Non-Fastify receiver must not be misclassified as a route
        map.get('/internal-cache-key', async () => null);
      }\n`,
    );
    const cleanRes = await checkWorkspaceRouteAuthScopes(cleanRoot);
    assert.equal(cleanRes.valid, true, JSON.stringify(cleanRes.issues));
    assert.equal(cleanRes.checkedRoutes, 2);
    assert.deepEqual(cleanRes.issues, []);

    // Unclassified workspace: Fastify route missing from registry and inline config -> fails closed
    const badSrcDir = path.join(unclassifiedRoot, 'services', 'host', 'app', 'src');
    await mkdir(badSrcDir, { recursive: true });
    await writeFile(
      path.join(badSrcDir, 'route-auth-scopes.json'),
      JSON.stringify([{ method: 'GET', url: '/api/v1/projects', scope: 'project' }]),
    );
    await writeFile(
      path.join(badSrcDir, 'routes.ts'),
      `export function mount(fastify) {
        fastify.get('/api/v1/projects', async () => ({ ok: true }));
        fastify.post('/api/v1/projects/secret', async () => ({ ok: true }));
      }\n`,
    );
    const badRes = await checkWorkspaceRouteAuthScopes(unclassifiedRoot);
    assert.equal(badRes.valid, false);
    assert.equal(badRes.checkedRoutes, 2);
    assert.ok(badRes.issues.some((i) => i.code === 'MISSING_ROUTE_AUTH_SCOPE'));
    assert.ok(badRes.issues.some((i) => i.message.includes('POST /api/v1/projects/secret')));
  } finally {
    await rm(emptyRoot, { recursive: true, force: true });
    await rm(cleanRoot, { recursive: true, force: true });
    await rm(unclassifiedRoot, { recursive: true, force: true });
  }
});

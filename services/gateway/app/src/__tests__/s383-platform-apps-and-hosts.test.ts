import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ICache, ILogger, IServiceTransport } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { GatewayConfigSchema, type HostRegistration } from '@kb-labs/gateway-contracts';
import {
  ApiTokensStore,
  InvitesStore,
  MembershipsStore,
  PlatformAppsStore,
  ProviderRegistry,
  SessionsStore,
  UsersStore,
  createPolicyPDP,
  RolesStore,
  RoleBindingsStore,
  ProjectMembershipsStore,
  PolicyRevisionsStore,
  createTenantResolver,
  signUserAccessToken,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { HostRegistry } from '../hosts/registry.js';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { executionRegistry } from '../execute/execution-registry.js';
import { resolveToken } from '../auth/tokens.js';
import { createServer, type UserAuthServerDeps } from '../server.js';

const { mockCacheStore, mockCacheAdapter, mockStorageAdapter, noopLogger, runtimeState } = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  const logger: ILogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    flush: vi.fn(async () => {}),
    child: vi.fn(() => logger),
  };
  return {
    mockCacheStore: store,
    mockCacheAdapter: {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: unknown) => { store.set(k, v); }),
      delete: vi.fn(async (k: string) => { store.delete(k); }),
      clear: vi.fn(async () => { store.clear(); }),
    },
    mockStorageAdapter: {
      read: vi.fn(async () => Buffer.from('secret')),
      write: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
      exists: vi.fn(async () => false),
    },
    noopLogger: logger,
    runtimeState: { docs: undefined as ReturnType<typeof createInMemoryDocumentDatabase> | undefined },
  };
});

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get logger() { return noopLogger; },
    get cache() { return mockCacheAdapter; },
    get storage() { return mockStorageAdapter; },
    get documentDatabase() { return runtimeState.docs; },
    get llm() { return undefined; },
    get analytics() { return undefined; },
    get vectorStore() { return undefined; },
    get embeddings() { return undefined; },
    get eventBus() { return undefined; },
    get kvStore() { return undefined; },
    hasResourceBroker: false,
    hasExecutionBackend: false,
  },
  getAdapterStatus: () => [],
}));

const jwtConfig: JwtConfig = { secret: 's383-test-jwt-secret-at-least-32-chars!' };

const stubTransport: IServiceTransport = mockServiceTransport({
  call: async () => ({ ok: true, statusCode: 200, payload: null }),
  stream: async () => { throw new Error('not used'); },
});

const makeAuthCache = (): ICache => new InMemoryCache();

interface TestHarness {
  app: FastifyInstance;
  cache: ICache;
  registry: HostRegistry;
  platformApps: PlatformAppsStore;
  apiTokens: ApiTokensStore;
  adminToken: string;
  adminPat: string;
  tenantId: string;
}

async function createHarness(): Promise<TestHarness> {
  const docs = createInMemoryDocumentDatabase();
  runtimeState.docs = docs;
  const cache = makeAuthCache();
  const registry = new HostRegistry(cache);
  const users = new UsersStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const platformApps = new PlatformAppsStore(docs);
  const invites = new InvitesStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const providers = new ProviderRegistry();
  const policyRevisions = new PolicyRevisionsStore(docs);
  const tenantId = 'tenant-a';
  await policyRevisions.initializeForNewTenant(tenantId);
  const pdp = createPolicyPDP({
    users,
    roles: new RolesStore(docs),
    roleBindings: new RoleBindingsStore(docs),
    projectMemberships: new ProjectMembershipsStore(docs),
    policyRevisions,
    legacyMemberships: memberships,
    apiTokens,
  });
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.test' });

  const admin = await users.create({ userId: 'admin-1', email: 'admin@tenant-a.test', tenantId, status: 'active' });
  await memberships.addMembership({ userId: admin.userId, tenantId, groupId: 'tenant-admin' });
  const session = await sessions.createSession({ userId: admin.userId, tenantId, deviceCtx: { ip: '127.0.0.1' } });
  const access = await signUserAccessToken(
    { userId: admin.userId, tenantId, familyId: session.familyId, ttlSec: 600 },
    jwtConfig,
  );
  const pat = await apiTokens.create({ userId: admin.userId, tenantId, name: 'ci-pat' });

  const userAuth: UserAuthServerDeps = {
    userAuthService: {
      login: async () => { throw new Error('unused'); },
      refresh: async () => { throw new Error('unused'); },
      logout: async () => {},
      changePassword: async () => {},
      activate: async () => { throw new Error('unused'); },
      issuePasswordReset: async () => { throw new Error('unused'); },
      completePasswordReset: async () => {},
    },
    users,
    memberships,
    sessions,
    apiTokens,
    platformApps,
    invites,
    authAudit,
    providers,
    pdp,
    tenantResolver,
    bootstrapTenantId: tenantId,
    cookieSecure: false,
    accessTtlSec: 600,
    refreshTtlSec: 3600,
    inviteTtlMs: 3600_000,
  };

  const config = GatewayConfigSchema.parse({
    port: 4099,
    upstreams: {},
    staticTokens: {},
    auth: { enabled: true },
  });

  const app = await createServer(
    config,
    cache,
    noopLogger,
    jwtConfig,
    registry,
    stubTransport,
    userAuth,
  );
  await app.ready();

  return {
    app,
    cache,
    registry,
    platformApps,
    apiTokens,
    adminToken: access.token,
    adminPat: pat.token,
    tenantId,
  };
}

const HOST_REG_BODY: HostRegistration = {
  name: 'runner-1',
  namespaceId: 'tenant-a',
  capabilities: ['execution'],
  workspacePaths: ['/workspace'],
};

describe('S-383 — Platform App registration and single-use Host Runner enrollment', () => {
  let harness: TestHarness;
  const previousRequireEnrollment = process.env.KB_REQUIRE_HOST_ENROLLMENT;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockCacheStore.clear();
    delete process.env.KB_REQUIRE_HOST_ENROLLMENT;
    harness = await createHarness();
  });

  afterEach(async () => {
    if (previousRequireEnrollment === undefined) { delete process.env.KB_REQUIRE_HOST_ENROLLMENT; }
    else { process.env.KB_REQUIRE_HOST_ENROLLMENT = previousRequireEnrollment; }
    await harness.app.close();
  });

  // case: S-383.1
  it('gates remote/proxied/required host registration and enforces single-use namespace-scoped kbl_enroll_* tokens', async () => {
    // audit: F-GW-06 — direct loopback POST /hosts/register without enrollment token must fail closed in secured mode.
    const directLoopback = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:4000' },
      payload: HOST_REG_BODY,
    });
    expect(directLoopback.statusCode).toBe(401);
    expect(directLoopback.json().error.code).toBe('KB_AUTH_REQUIRED');

    const proxied = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { 'x-forwarded-for': '203.0.113.5' },
      payload: HOST_REG_BODY,
    });
    expect(proxied.statusCode).toBe(401);
    expect(proxied.json().error.code).toBe('KB_AUTH_REQUIRED');

    const withOrigin = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { origin: 'https://evil.example.com' },
      payload: HOST_REG_BODY,
    });
    expect(withOrigin.statusCode).toBe(401);
    expect(withOrigin.json().error.code).toBe('KB_AUTH_REQUIRED');

    process.env.KB_REQUIRE_HOST_ENROLLMENT = 'true';
    const required = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      payload: HOST_REG_BODY,
    });
    expect(required.statusCode).toBe(401);
    expect(required.json().error.code).toBe('KB_AUTH_REQUIRED');

    // api-token cannot mint enrollment tokens
    const patEnroll = await harness.app.inject({
      method: 'POST',
      url: '/hosts/enrollments',
      headers: { authorization: `Bearer ${harness.adminPat}` },
      payload: { namespaceId: harness.tenantId },
    });
    expect(patEnroll.statusCode).toBe(403);
    expect(patEnroll.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Human admin mints enrollment token
    const enrollRes = await harness.app.inject({
      method: 'POST',
      url: '/hosts/enrollments',
      headers: { authorization: `Bearer ${harness.adminToken}` },
      payload: { namespaceId: harness.tenantId },
    });
    expect(enrollRes.statusCode).toBe(201);
    const enrollToken = enrollRes.json().data.token as string;
    expect(enrollToken).toMatch(/^kbl_enroll_/);

    // Valid enrollment registers host and mints kbl_host_*
    const registered = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { authorization: `Bearer ${enrollToken}` },
      payload: HOST_REG_BODY,
    });
    expect(registered.statusCode).toBe(201);
    const machineToken = registered.json().data.machineToken as string;
    expect(machineToken).toMatch(/^kbl_host_/);

    const resolved = await resolveToken(machineToken, harness.cache, jwtConfig);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.payload.source).toBe('host-runner');
    }

    // Replaying consumed enrollment token returns 401
    const replay = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { authorization: `Bearer ${enrollToken}` },
      payload: HOST_REG_BODY,
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('KB_AUTH_REQUIRED');

    // Mismatched namespaceId returns 403
    const enrollRes2 = await harness.app.inject({
      method: 'POST',
      url: '/hosts/enrollments',
      headers: { authorization: `Bearer ${harness.adminToken}` },
      payload: { namespaceId: harness.tenantId },
    });
    const enrollToken2 = enrollRes2.json().data.token as string;
    const mismatch = await harness.app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { authorization: `Bearer ${enrollToken2}` },
      payload: { ...HOST_REG_BODY, namespaceId: 'other-tenant' },
    });
    expect(mismatch.statusCode).toBe(401);
    expect(mismatch.json().error.code).toBe('KB_AUTH_REQUIRED');
    expect(mismatch.body).not.toContain(harness.tenantId);
    expect(mismatch.body).not.toContain('other-tenant');
  });

  it('serves security.txt matching SECURITY.md and restricts DELETE /hosts/:hostId', async () => {
    const secTxt = await harness.app.inject({
      method: 'GET',
      url: '/.well-known/security.txt',
    });
    expect(secTxt.statusCode).toBe(200);
    expect(secTxt.body).toContain('Contact: mailto:security@kblabs.dev');
    expect(secTxt.body).toContain('Canonical: https://kblabs.ru/.well-known/security.txt');

    const host = await harness.registry.register(HOST_REG_BODY);
    const patDelete = await harness.app.inject({
      method: 'DELETE',
      url: `/hosts/${host.descriptor.hostId}`,
      headers: { authorization: `Bearer ${harness.adminPat}` },
    });
    expect(patDelete.statusCode).toBe(403);
    expect(patDelete.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    const adminDelete = await harness.app.inject({
      method: 'DELETE',
      url: `/hosts/${host.descriptor.hostId}`,
      headers: { authorization: `Bearer ${harness.adminToken}` },
    });
    expect(adminDelete.statusCode).toBe(204);
  });

  // case: S-383.2
  it('blocks kbl_host_* from platform APIs, execute, llm, app management, enrollments, and sibling host deletion', async () => {
    const first = await harness.registry.register(HOST_REG_BODY);
    const second = await harness.registry.register({ ...HOST_REG_BODY, name: 'runner-2' });
    const hostAuth = { authorization: `Bearer ${first.machineToken}` };

    for (const [method, url, payload] of [
      ['POST', '/platform/v1/cache/get', { args: ['k'] }],
      ['GET', '/platform/v1/adapters', undefined],
      ['POST', '/api/v1/execute', {}],
      ['POST', '/api/v1/llm/chat/completions', {}],
      ['GET', '/auth/apps', undefined],
      ['POST', '/hosts/enrollments', {}],
      ['DELETE', `/hosts/${second.descriptor.hostId}`, undefined],
    ] as const) {
      const res = await harness.app.inject({ method, url, headers: hostAuth, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().error.code, `${method} ${url}`).toBe('KB_AUTH_FORBIDDEN');
    }

    // case: S-383.5 — active host socket & in-flight execution must terminate on deregister
    const closeSpy = vi.fn();
    globalDispatcher.registerConnection(first.descriptor.hostId, HOST_REG_BODY.namespaceId, {
      send: vi.fn(),
      close: closeSpy,
    });
    const execId = `exec-deregister-${Date.now()}`;
    const execSignal = executionRegistry.register({
      executionId: execId,
      requestId: `req-${execId}`,
      namespaceId: HOST_REG_BODY.namespaceId,
      hostId: first.descriptor.hostId,
      pluginId: '@kb-labs/test',
      handlerRef: 'test:run',
    });

    try {
      // Host can deregister itself
      const selfDelete = await harness.app.inject({
        method: 'DELETE',
        url: `/hosts/${first.descriptor.hostId}`,
        headers: hostAuth,
      });
      expect(selfDelete.statusCode).toBe(204);
      expect(closeSpy).toHaveBeenCalledWith(1008, 'Host deregistered');
      expect(execSignal.aborted).toBe(true);

      // Revoked kbl_host_* token must be rejected immediately (not served from warm cache)
      const afterDelete = await harness.app.inject({
        method: 'GET',
        url: '/hosts',
        headers: hostAuth,
      });
      expect(afterDelete.statusCode).toBe(401);
    } finally {
      executionRegistry.remove(execId);
    }
  });

  // case: S-383.3
  it('manages Platform Apps via human session only and rejects invalid database grants', async () => {
    const createRes = await harness.app.inject({
      method: 'POST',
      url: '/auth/apps',
      headers: { authorization: `Bearer ${harness.adminToken}` },
      payload: {
        name: 'worker-app',
        projectId: 'proj-1',
        permissions: { platform: { cache: { namespaces: ['items:'] } } },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { app, token } = createRes.json().data as { app: { appId: string; projectId: string }; token: string };
    expect(token).toMatch(/^kbl_app_/);
    expect(app.projectId).toBe('proj-1');
    expect(app).not.toHaveProperty('tokenHash');

    const listRes = await harness.app.inject({
      method: 'GET',
      url: '/auth/apps',
      headers: { authorization: `Bearer ${harness.adminToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.apps).toHaveLength(1);
    expect(listRes.json().data.apps[0]).not.toHaveProperty('tokenHash');

    // PAT cannot manage platform apps
    const patList = await harness.app.inject({
      method: 'GET',
      url: '/auth/apps',
      headers: { authorization: `Bearer ${harness.adminPat}` },
    });
    expect(patList.statusCode).toBe(403);
    expect(patList.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Platform app token cannot manage platform apps
    const appList = await harness.app.inject({
      method: 'GET',
      url: '/auth/apps',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(appList.statusCode).toBe(403);
    expect(appList.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Invalid cross-plugin database grant rejected with 400
    const badGrant = await harness.app.inject({
      method: 'POST',
      url: '/auth/apps',
      headers: { authorization: `Bearer ${harness.adminToken}` },
      payload: {
        name: 'bad-grant-app',
        permissions: {
          platform: {
            database: {
              document: {
                access: [{ owner: 'other-plugin', collection: 'secrets', ops: ['read'] }],
              },
            },
          },
        },
      },
    });
    expect(badGrant.statusCode).toBe(400);
    expect(badGrant.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    // Revoke app
    const revokeRes = await harness.app.inject({
      method: 'POST',
      url: `/auth/apps/${app.appId}/revoke`,
      headers: { authorization: `Bearer ${harness.adminToken}` },
    });
    expect(revokeRes.statusCode).toBe(200);
  });

  // case: S-383.4
  it('enforces Platform App route allowlist and ExecutionScope-governed adapter calls', async () => {
    const createRes = await harness.app.inject({
      method: 'POST',
      url: '/auth/apps',
      headers: { authorization: `Bearer ${harness.adminToken}` },
      payload: {
        name: 'scoped-app',
        projectId: 'proj-42',
        permissions: {
          platform: {
            cache: { namespaces: ['items:'] },
            database: { document: { owns: ['notes'] } },
          },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { app, token } = createRes.json().data as { app: { appId: string }; token: string };
    const appAuth = { authorization: `Bearer ${token}` };

    // Allowed scoped cache write/read
    const setRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/cache/set',
      headers: appAuth,
      payload: { args: ['items:1', { hello: 'world' }] },
    });
    expect(setRes.statusCode).toBe(200);
    const storedKeys = [...mockCacheStore.keys()];
    expect(storedKeys).toHaveLength(1);
    expect(storedKeys[0]).toBe(`v1/t:tenant-a/p:proj-42/pl:${app.appId}/items:1`);

    const getRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/cache/get',
      headers: appAuth,
      payload: { args: ['items:1'] },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().data).toEqual({ hello: 'world' });

    // Allowed scoped documentDatabase insert/find
    const insRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/documentDatabase/insertOne',
      headers: appAuth,
      payload: { args: ['notes', { title: 'first' }] },
    });
    expect(insRes.statusCode).toBe(200);

    const findRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/documentDatabase/find',
      headers: appAuth,
      payload: { args: ['notes', {}] },
    });
    expect(findRes.statusCode).toBe(200);
    expect(findRes.json().data).toHaveLength(1);

    // Undeclared adapter returns 403 (not 502)
    const storageRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/storage/read',
      headers: appAuth,
      payload: { args: ['secret.txt'] },
    });
    expect(storageRes.statusCode).toBe(403);
    expect(storageRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Disallowed cache namespace returns 403 (not 502)
    const forbiddenKeyRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/cache/get',
      headers: appAuth,
      payload: { args: ['other:secret'] },
    });
    expect(forbiddenKeyRes.statusCode).toBe(403);
    expect(forbiddenKeyRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Non-platform routes denied
    for (const url of ['/auth/me', '/hosts']) {
      const denied = await harness.app.inject({ method: 'GET', url, headers: appAuth });
      expect(denied.statusCode, url).toBe(403);
      expect(denied.json().error.code, url).toBe('KB_AUTH_FORBIDDEN');
    }

    // Revoked app token rejected with 401
    await harness.platformApps.revoke(app.appId, harness.tenantId);
    const revokedRes = await harness.app.inject({
      method: 'POST',
      url: '/platform/v1/cache/get',
      headers: appAuth,
      payload: { args: ['items:1'] },
    });
    expect(revokedRes.statusCode).toBe(401);
  });
});

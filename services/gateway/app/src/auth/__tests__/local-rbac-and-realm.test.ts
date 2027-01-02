import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  ApiTokensStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  ProviderRegistry,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UsersStore,
  createPasswordPolicy,
  createPolicyPDP,
  createTenantResolver,
  createUserAuthService,
  runRbacStartupMigration,
} from '@kb-labs/gateway-auth';
import { createAuthMiddleware } from '../middleware.js';
import { registerUserAuthRoutes, type UserAuthRouteDeps } from '../user-routes.js';
import { registerExecuteRoutes } from '../../execute/routes.js';
import { registerAggregatedDocsRoutes } from '../../docs/routes.js';
import { registerLLMGatewayRoutes } from '../../llm/routes.js';
import { registerInternalRoutes } from '../../internal/routes.js';
import { HostRegistry } from '../../hosts/registry.js';
import { NoOpLogger } from '@kb-labs/core-platform/noop';

const JWT = { secret: 'local-rbac-test-secret-with-at-least-32-chars' };

async function buildLocalAndSecuredPair(
  setupRoutes?: (app: ReturnType<typeof Fastify>, deps: { localPdp: ReturnType<typeof createPolicyPDP> }) => Promise<void> | void,
  bindBuiltinMcp?: UserAuthRouteDeps['bindBuiltinMcp'],
) {
  const docs = createInMemoryDocumentDatabase();
  const cache = new InMemoryCache();
  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs);
  const securityAudit = new SecurityAuditStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
  const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const providers = new ProviderRegistry();
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });

  await policyRevisions.initializeForNewTenant('local');
  await roles.ensureBuiltInRoles('local');
  await users.create({
    userId: 'local-admin',
    tenantId: 'local',
    username: 'local-admin',
    displayName: 'Local Admin',
    status: 'active',
    isOwner: true,
    bootstrapManaged: true,
  });
  await roleBindings.addBinding({
    tenantId: 'local',
    scopeType: 'organization',
    userId: 'local-admin',
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'system',
    originRef: 'local-system-owner',
    grantedBy: 'system',
  });
  await rbacPluginCatalog.syncInstalledPlugins('local', [
    {
      pluginId: '@kb-labs/demo',
      title: 'Demo',
      version: '1.0.0',
      rbacPermissions: [{ id: 'read', title: 'Demo read', defaultGrant: 'member' }],
    },
  ]);

  const localPdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    pluginCatalog: rbacPluginCatalog,
    apiTokens,
    sessions,
    legacyMemberships: memberships,
    localMode: true,
  });

  const securedPdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    pluginCatalog: rbacPluginCatalog,
    apiTokens,
    sessions,
    legacyMemberships: memberships,
    localMode: false,
  });

  const userAuthService = createUserAuthService({
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    providers,
    passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 128, hibpEnabled: false }),
    jwtConfig: JWT,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
    docs,
    pdp: localPdp,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    securityAudit,
  });

  const localApp = Fastify({ logger: false });
  localApp.addHook('onRequest', createAuthMiddleware(cache, JWT, {
    authEnabled: false,
    internalSecret: 'internal-local-test',
    userAuth: { users, sessions, apiTokens, pdp: localPdp, tenantResolver, bootstrapTenantId: 'local', jwtConfig: JWT, providers },
  }));
  registerUserAuthRoutes(localApp, {
    localMode: true,
    bindBuiltinMcp,
    userAuthService,
    users,
    memberships,
    sessions,
    apiTokens,
    invites,
    authAudit,
    providers,
    pdp: localPdp,
    tenantResolver,
    bootstrapTenantId: 'local',
    cookieOpts: { cookieSecure: false },
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    inviteTtlMs: 60_000,
    jwtConfig: JWT,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    rbacPluginCatalog,
    securityAudit,
  });
  await setupRoutes?.(localApp, { localPdp });
  await localApp.ready();

  // Also test realm isolation directly with a secured-realm token record
  const securedToken = await apiTokens.create({
    userId: 'local-admin',
    tenantId: 'local',
    realm: 'secured',
    name: 'wrong-realm',
    allowedPermissions: [PERMISSIONS.PROJECTS_READ],
  });

  return { localApp, apiTokens, roles, projectMemberships, localPdp, securedPdp, securedToken };
}

describe('Unified Local RBAC & realm isolation (S-103.11)', () => {
  // case: S-103.11
  it('exposes local operator capabilities on /auth/me and blocks foreign Origin / cross-site mutations', async () => {
    const { localApp } = await buildLocalAndSecuredPair();

    const meRes = await localApp.inject({
      method: 'GET',
      url: '/auth/me',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020' },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toMatchObject({
      userId: 'local-admin',
      namespaceId: 'local',
      tenantId: 'local',
      accessMode: 'local',
      principalKind: 'local',
      capabilities: {
        manageRoles: true,
        manageApiTokens: true,
        manageUsers: false,
        manageSessions: false,
      },
    });

    const foreignOrigin = await localApp.inject({
      method: 'POST',
      url: '/auth/tokens',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', origin: 'https://evil.example' },
      payload: { name: 'csrf-token', profile: 'all' },
    });
    expect(foreignOrigin.statusCode).toBe(403);
    expect(foreignOrigin.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    const crossSite = await localApp.inject({
      method: 'POST',
      url: '/auth/tokens',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', 'sec-fetch-site': 'cross-site' },
      payload: { name: 'cross-site', profile: 'all' },
    });
    expect(crossSite.statusCode).toBe(403);

    const proxied = await localApp.inject({
      method: 'GET',
      url: '/auth/tokens',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', 'x-forwarded-for': '10.0.0.1' },
    });
    expect(proxied.statusCode).toBe(403);

    await localApp.close();
  });

  // case: S-374.19
  it('delivers only a time-limited single-project grant to Host and revokes failed deliveries', async () => {
    let calls = 0;
    let lastId = '';
    const { localApp, apiTokens } = await buildLocalAndSecuredPair(undefined, async ({ projectId, tokenId }) => {
      expect(projectId).toBe('proj-a');
      lastId = tokenId;
      if (++calls === 2) { throw new Error('unavailable'); }
    });
    try {
      const bind = (extra = {}) => localApp.inject({
        method: 'POST', url: '/auth/tokens', remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4020' },
        payload: { name: 'builtin', purpose: 'mcp', delivery: 'builtin-mcp', expiresInDays: 30,
          allowedProjectIds: ['proj-a'], allowedPermissions: ['projects:read'], ...extra },
      });
      expect((await bind({ allowedProjectIds: ['proj-a', 'proj-b'] })).statusCode).toBe(400);
      expect((await bind({ expiresInDays: 31 })).statusCode).toBe(400);
      expect((await bind({ purpose: 'cli' })).statusCode).toBe(400);
      expect(calls).toBe(0);
      const receipt = await bind();
      expect(receipt.statusCode).toBe(201);
      expect(receipt.json().bound).toBe(true);
      expect(receipt.body.includes('kbl_pat_')).toBe(false);
      expect(lastId).toBe(receipt.json().tokenRecord.tokenId);
      expect((await bind()).statusCode).toBe(503);
      expect(await apiTokens.findActiveById(lastId, 'local')).toBeNull();
    } finally { await localApp.close(); }
  });

  // case: S-103.11
  it('mints/revokes local-realm PATs, fails closed on invalid/revoked/wrong-realm/malformed headers, and blocks PAT self-management', async () => {
    const { localApp, apiTokens, securedPdp, securedToken } = await buildLocalAndSecuredPair();

    const createRes = await localApp.inject({
      method: 'POST',
      url: '/auth/tokens',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020' },
      payload: {
        name: 'local-viewer',
        allowedProjectIds: ['proj-a'],
        profile: 'role:viewer',
        purpose: 'mcp',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const { token, tokenRecord } = createRes.json();
    expect(tokenRecord.realm).toBe('local');
    expect(tokenRecord.tenantId).toBe('local');

    // Wrong realm (secured token against local gateway) -> 401 (never falls back to local-admin)
    const wrongRealm = await localApp.inject({
      method: 'GET',
      url: '/auth/me',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${securedToken.token}` },
    });
    expect(wrongRealm.statusCode).toBe(401);

    // Malformed / unknown Bearer -> 401 (never falls back to local-admin)
    const badPat = await localApp.inject({
      method: 'GET',
      url: '/auth/me',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: 'Bearer kbl_pat_does_not_exist' },
    });
    expect(badPat.statusCode).toBe(401);

    const badScheme = await localApp.inject({
      method: 'GET',
      url: '/auth/me',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: 'Basic abc123' },
    });
    expect(badScheme.statusCode).toBe(401);

    // Valid local PAT cannot manage tokens or roles -> 403
    const patListTokens = await localApp.inject({
      method: 'GET',
      url: '/auth/tokens',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${token}` },
    });
    expect(patListTokens.statusCode).toBe(403);

    const patListRoles = await localApp.inject({
      method: 'GET',
      url: '/auth/roles',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${token}` },
    });
    expect(patListRoles.statusCode).toBe(403);

    // Secured PDP rejects local-realm PAT and missing PAT record
    const securedEvalLocalPat = await securedPdp.enumerateScopedPermissions({
      kind: 'pat',
      tokenId: tokenRecord.tokenId,
      ownerUserId: 'local-admin',
      tenantId: 'local',
      allowedProjectIds: ['proj-a'],
      allowedPermissions: tokenRecord.allowedPermissions,
      assurance: 'none',
    }, { projectId: 'proj-a' });
    expect(securedEvalLocalPat.permissions).toEqual([]);

    const missingPatEval = await securedPdp.enumerateScopedPermissions({
      kind: 'pat',
      tokenId: 'missing-token-id',
      ownerUserId: 'local-admin',
      tenantId: 'local',
      allowedProjectIds: null,
      allowedPermissions: null,
      assurance: 'none',
    });
    expect(missingPatEval.permissions).toEqual([]);

    // Revoke -> immediate 401
    const revokeRes = await localApp.inject({
      method: 'POST',
      url: `/auth/tokens/${tokenRecord.tokenId}/revoke`,
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020' },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(await apiTokens.findActive(token, { realm: 'local' })).toBeNull();

    const afterRevoke = await localApp.inject({
      method: 'GET',
      url: '/auth/me',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${token}` },
    });
    expect(afterRevoke.statusCode).toBe(401);

    await localApp.close();
  });

  // case: S-103.9
  it('rejects removed heuristic presets (read-only, dev, ci) with HTTP 400', async () => {
    const { localApp } = await buildLocalAndSecuredPair();
    for (const preset of ['read-only', 'dev', 'ci']) {
      const res = await localApp.inject({
        method: 'POST',
        url: '/auth/tokens',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4020' },
        payload: { name: `legacy-${preset}`, profile: preset },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');
    }
    await localApp.close();
  });

  // case: S-362.13
  it('returns 404 for secured-only identity lifecycle routes in local mode', async () => {
    const { localApp } = await buildLocalAndSecuredPair();
    for (const [method, url] of [
      ['GET', '/auth/users'],
      ['GET', '/auth/invites'],
      ['GET', '/auth/sessions'],
      ['POST', '/auth/login'],
      ['GET', '/auth/providers'],
    ] as const) {
      const res = await localApp.inject({
        method,
        url,
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:4020' },
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    await localApp.close();
  });

  // case: S-400.16
  it('excludes reserved local tenant from secured RBAC migration and rejects local principal on secured PDP', async () => {
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const apiTokens = new ApiTokensStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });

    await policyRevisions.initializeForNewTenant('local');
  await roles.ensureBuiltInRoles('local');
    await users.create({
      userId: 'local-admin',
      tenantId: 'local',
      username: 'local-admin',
      displayName: 'Local Admin',
      status: 'active',
      isOwner: true,
      bootstrapManaged: true,
    });
    await roleBindings.addBinding({
      tenantId: 'local',
      scopeType: 'organization',
      userId: 'local-admin',
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'local-system-owner',
      grantedBy: 'system',
    });

    await expect(
      runRbacStartupMigration({
        docs,
        users,
        credentials,
        memberships,
        roles,
        roleBindings,
        policyRevisions,
        tenantIds: ['local'],
      }),
    ).rejects.toThrow(/reserved/);

    const report = await runRbacStartupMigration({
      docs,
      users,
      credentials,
      memberships,
      roles,
      roleBindings,
      policyRevisions,
      tenantIds: ['acme'],
    });
    expect(report.tenants.map((t) => t.tenantId)).toEqual(['acme']);

    const localBindings = await roleBindings.listBindingsForUser('local', 'local-admin', {
      scopeType: 'organization',
    });
    expect(localBindings).toHaveLength(1);
    expect(localBindings[0]?.originRef).toBe('local-system-owner');

    const securedPdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog: rbacPluginCatalog,
      apiTokens,
      sessions,
      legacyMemberships: memberships,
      localMode: false,
    });
    const localInSecured = await securedPdp.enumerateScopedPermissions({
      kind: 'local',
      principalId: 'local-admin',
      userId: 'local-admin',
      tenantId: 'local',
      assurance: 'owner-reauthenticated',
    });
    expect(localInSecured.permissions).toEqual([]);
  });

  // case: S-253.7
  it('enforces project scope and denies privileged surfaces for local PATs', async () => {
    const { localApp, apiTokens } = await buildLocalAndSecuredPair(async (app, { localPdp }) => {
      const swagger = await import('@fastify/swagger');
      await app.register(swagger.default ?? swagger, { openapi: { info: { title: 'test', version: '1.0.0' } } });
      registerExecuteRoutes(app, new NoOpLogger(), {
        authEnabled: false,
        pdp: localPdp,
      });
      registerAggregatedDocsRoutes(
        app,
        { port: 4020, host: '127.0.0.1', upstreams: {} } as Parameters<typeof registerAggregatedDocsRoutes>[1],
        {
          connectionInfo: () => undefined,
          resolveProjectService: async () => undefined,
          call: async () => ({ ok: true, statusCode: 200, payload: { info: {}, paths: {} } }),
          stream: async () => ({ ok: true, statusCode: 200, body: (async function* () {})() }),
        },
        undefined,
        { authEnabled: false },
      );
      registerLLMGatewayRoutes(app, new NoOpLogger(), { authEnabled: false });
      registerInternalRoutes(app, 'internal-test-secret', new HostRegistry(new InMemoryCache()));
    });

    const created = await apiTokens.create({
      userId: 'local-admin',
      tenantId: 'local',
      realm: 'local',
      name: 'scoped-local-pat',
      allowedProjectIds: ['proj-a'],
      allowedPermissions: [PERMISSIONS.PROJECTS_READ],
    });

    const execMissingProject = await localApp.inject({
      method: 'POST',
      url: '/api/v1/execute',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${created.token}` },
      payload: { pluginId: '@kb-labs/demo', handlerRef: 'dist/echo.js', input: {} },
    });
    expect(execMissingProject.statusCode).toBe(400);

    const docsRes = await localApp.inject({
      method: 'GET',
      url: '/openapi-merged.json',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${created.token}` },
    });
    expect(docsRes.statusCode).toBe(403);

    const llmRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020', authorization: `Bearer ${created.token}` },
      payload: { model: 'small', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(llmRes.statusCode).toBe(403);

    const internalRes = await localApp.inject({
      method: 'POST',
      url: '/internal/dispatch',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:4020',
        authorization: `Bearer ${created.token}`,
        'x-internal-secret': 'internal-test-secret',
      },
      payload: { namespaceId: 'local', adapter: 'fs', method: 'read' },
    });
    expect(internalRes.statusCode).toBe(403);

    await localApp.close();
  });

  // case: S-103.11
  it('blocks unrestricted (all) PAT issuance when local operator is simulated with restricted permissions', async () => {
    const { localApp, projectMemberships } = await buildLocalAndSecuredPair();
    await projectMemberships.updateTenantSettings('local', {
      localSimulatePermissions: [PERMISSIONS.ACCOUNT_READ, PERMISSIONS.ACCOUNT_WRITE, PERMISSIONS.PROJECTS_READ],
    });
    const res = await localApp.inject({
      method: 'POST',
      url: '/auth/tokens',
      remoteAddress: '127.0.0.1',
      headers: { host: '127.0.0.1:4020' },
      payload: { name: 'too-broad', profile: 'all' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
    await localApp.close();
  });
});

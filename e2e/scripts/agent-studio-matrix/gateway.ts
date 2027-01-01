/** Ephemeral local gateway using the production authentication hook and project route. */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { vi } from 'vitest';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import {
  CredentialsStore, InvitesStore, PasswordResetStore, RbacPluginCatalogStore, SecurityAuditStore,
  createPasswordPolicy, createUserAuthService,
  ApiTokensStore, BUILTIN_ROLE_IDS, MembershipsStore, PolicyRevisionsStore, ProjectMembershipsStore,
  ProviderRegistry, RoleBindingsStore, RolesStore, SessionsStore, UsersStore, createPolicyPDP, createTenantResolver,
} from '@kb-labs/gateway-auth';
import { registerUserAuthRoutes } from '../../../services/gateway/app/src/auth/user-routes.js';
import { createAuthMiddleware } from '../../../services/gateway/app/src/auth/middleware.js';
import { registerProjectRoutes } from '../../../services/gateway/app/src/project-routing.js';
import { buildBuiltinMcpEndpoint } from '../../../plugins/agents/src/mcp/builtin-endpoint.js';

export async function projectGateway(baseUrl: string, projectId: string, permissions: string[]) {
  const docs = new InMemoryDocumentDatabase();
  const users = new UsersStore(docs);
  const apiTokens = new ApiTokensStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3600000, graceWindowMs: 5000 });
  const policyRevisions = new PolicyRevisionsStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  const legacyMemberships = new MembershipsStore(docs);
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships });
  const tenantId = 'local';
  const userId = 'local-admin';
  await roles.ensureBuiltInRoles(tenantId);
  await users.create({ userId, tenantId, username: userId, displayName: 'Fixture operator',
    status: 'active', isOwner: true, bootstrapManaged: true });
  await roleBindings.addBinding({ tenantId, userId, scopeType: 'organization', roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'system', originRef: 'local-system-owner', grantedBy: 'system' });
  const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const pdp = createPolicyPDP({ users, roles, roleBindings, projectMemberships, policyRevisions,
    apiTokens, sessions, pluginCatalog, legacyMemberships, localMode: true });
  const internalSecret = randomUUID();
  const jwtConfig = { secret: randomUUID() };
  vi.stubEnv('KB_MCP_AUTH_MODE', 'local');
  vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.example.test' });
  const providers = new ProviderRegistry();
  const invites = new InvitesStore(docs);
  const securityAudit = new SecurityAuditStore(docs);
  const auth = { users, sessions, memberships: legacyMemberships, invites, providers, jwtConfig,
    accessTtlSec: 900, refreshTtlSec: 3600, roles, roleBindings, projectMemberships, policyRevisions, securityAudit, pdp };
  const userAuthService = createUserAuthService({
    ...auth, docs, credentials: new CredentialsStore(docs), passwordResets: new PasswordResetStore(docs),
    passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 128, hibpEnabled: false }), bcryptCost: 4,
  });
  const app = Fastify({ logger: false, forceCloseConnections: true });
  try {
    app.addHook('onRequest', createAuthMiddleware(new InMemoryCache(), jwtConfig, {
      authEnabled: false, internalSecret, userAuth: {
        users, sessions, apiTokens, pdp, tenantResolver,
        bootstrapTenantId: tenantId, jwtConfig, providers,
      },
    }));
    await registerUserAuthRoutes(app, {
      ...auth, localMode: true, userAuthService, apiTokens, authAudit: new PlatformAuditStore(docs),
      tenantResolver, bootstrapTenantId: tenantId, cookieOpts: { cookieSecure: false }, inviteTtlMs: 60000,
      rbacPluginCatalog: pluginCatalog, projectExists: async (tenant, id) => tenant === tenantId && id === projectId,
    });
    await registerProjectRoutes(app, [{ serviceId: 'mcp', rewritePrefix: '/', healthCheck: '/health' }],
      { resolveProjectService: async () => ({ baseUrl, headers: {}, release() {} }) },
      15000, { authEnabled: false }, undefined,
      { localMcpAuth: 'required', internalSecret, users, sessions, apiTokens, pdp });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const issued = await fetch(address + '/auth/tokens', {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ephemeral', purpose: 'mcp', allowedProjectIds: [projectId],
        allowedPermissions: permissions, expiresInDays: 1 }),
    });
    if (issued.status !== 201) { throw new Error('Local token issuance failed, status ' + issued.status); }
    const { token, tokenRecord } = await issued.json();
    vi.stubEnv('KB_MCP_MATRIX_AUTH', 'Bearer ' + token);
    const url = buildBuiltinMcpEndpoint(projectId, address)!.url;
    return {
      url, headerRefs: { Authorization: '${KB_MCP_MATRIX_AUTH}' },
      revoke: async () => {
        const revoked = await fetch(address + '/auth/tokens/' + encodeURIComponent(tokenRecord.tokenId) + '/revoke',
          { method: 'POST', redirect: 'error' });
        await revoked.body?.cancel();
        return revoked.ok;
      },
      close: () => app.close(),
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}

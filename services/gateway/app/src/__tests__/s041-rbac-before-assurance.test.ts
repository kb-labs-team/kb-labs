import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import { registerGatewayUxBoundary } from '../ux-boundary.js';
import {
  ApiTokensStore,
  CredentialsStore,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RoleBindingsStore,
  RolesStore,
  SessionsStore,
  UsersStore,
  createPasswordPolicy,
  createPolicyPDP,
  createTenantResolver,
  createUserAuthService,
  loadIdentityProviders,
  signUserAccessToken,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { createUserAuthMiddleware } from '../auth/user-auth-middleware.js';
import { registerUserAuthRoutes } from '../auth/user-routes.js';

const JWT: JwtConfig = { secret: 's041-rbac-before-assurance-test-secret-32c!!' };

describe('S-041.9 RBAC permission check precedes browser-operator assurance', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function setupGateway(options: { withUxBoundary?: boolean; logger?: NoOpLogger } = {}) {
    const docs = new InMemoryDocumentDatabase();
    const tenantId = 'tenant-s041';
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    const apiTokens = new ApiTokensStore(docs);
    const invites = new InvitesStore(docs);
    const passwordResets = new PasswordResetStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
    const authAudit = new PlatformAuditStore(docs);
    await policyRevisions.initializeForNewTenant(tenantId);
    await roles.ensureBuiltInRoles(tenantId);
    const providers = await loadIdentityProviders(undefined, {
      users,
      credentials,
      tenantId,
      bcryptCost: 4,
      logger: new NoOpLogger(),
    });
    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      legacyMemberships: memberships,
      sessions,
    });
    const userAuthService = createUserAuthService({
      users,
      credentials,
      memberships,
      sessions,
      invites,
      passwordResets,
      providers,
      passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
      jwtConfig: JWT,
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      bcryptCost: 4,
      docs,
      pdp,
      roles,
      roleBindings,
      policyRevisions,
    });
    const tenantResolver = createTenantResolver({ pattern: '{tenant}.example.com' });

    const member = await users.create({
      userId: 'user-member',
      tenantId,
      email: 'member@example.test',
      status: 'active',
    });
    await memberships.addMembership({
      userId: member.userId,
      tenantId,
      groupId: 'tenant-member',
    });
    const memberSession = await sessions.createSession({
      userId: member.userId,
      tenantId,
      deviceCtx: {},
    });
    const { token: memberBearer } = await signUserAccessToken(
      { userId: member.userId, tenantId, familyId: memberSession.familyId, ttlSec: 900 },
      JWT,
    );

    const admin = await users.create({
      userId: 'user-admin',
      tenantId,
      email: 'admin@example.test',
      status: 'active',
    });
    await memberships.addMembership({
      userId: admin.userId,
      tenantId,
      groupId: 'tenant-admin',
    });
    const adminSession = await sessions.createSession({
      userId: admin.userId,
      tenantId,
      deviceCtx: {},
    });
    const { token: adminBearer } = await signUserAccessToken(
      { userId: admin.userId, tenantId, familyId: adminSession.familyId, ttlSec: 900 },
      JWT,
    );

    const target = await users.create({
      userId: 'user-target',
      tenantId,
      email: 'target@example.test',
      status: 'active',
    });

    app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    if (options.withUxBoundary) {
      registerGatewayUxBoundary(app, options.logger ?? new NoOpLogger());
    }
    app.addHook(
      'onRequest',
      createUserAuthMiddleware({
        users,
        sessions,
        apiTokens,
        pdp,
        tenantResolver,
        jwtConfig: JWT,
        cookieSecure: false,
      }),
    );
    registerUserAuthRoutes(app, {
      userAuthService,
      users,
      memberships,
      sessions,
      apiTokens,
      invites,
      authAudit,
      providers,
      pdp,
      tenantResolver,
      bootstrapTenantId: tenantId,
      cookieOpts: { cookieSecure: false },
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      inviteTtlMs: 3_600_000,
      jwtConfig: JWT,
    });
    await app.ready();

    return { app, memberBearer, adminBearer, targetUserId: target.userId, host: `${tenantId}.example.com` };
  }

  // case: S-041.9
  it('returns KB_AUTH_FORBIDDEN for users:write before browser-operator assurance when a member lacks the permission', async () => {
    const { app: gateway, memberBearer, adminBearer, targetUserId, host } = await setupGateway();

    const memberRes = await gateway.inject({
      method: 'POST',
      url: `/auth/users/${targetUserId}/password-reset-link`,
      headers: {
        host,
        authorization: `Bearer ${memberBearer}`,
      },
    });
    expect(memberRes.statusCode, memberRes.body).toBe(403);
    expect(memberRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(memberRes.json().error.details?.permission).toBe('users:write');
    expect(memberRes.json().error.message).toContain('users:write');

    // Admin holds users:write but uses a non-browser bearer token, so browser-operator assurance still denies.
    const adminRes = await gateway.inject({
      method: 'POST',
      url: `/auth/users/${targetUserId}/password-reset-link`,
      headers: {
        host,
        authorization: `Bearer ${adminBearer}`,
      },
    });
    expect(adminRes.statusCode, adminRes.body).toBe(403);
    expect(adminRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(adminRes.json().error.details?.permission).toBe('browser-operator');
  });

  it('awaits 403 replies under the Fastify 5 UX boundary without ERR_HTTP_HEADERS_SENT', async () => {
    const logger = new NoOpLogger();
    const errorSpy = vi.spyOn(logger, 'error');
    const { app: gateway, memberBearer, adminBearer, targetUserId, host } = await setupGateway({
      withUxBoundary: true,
      logger,
    });

    const memberRes = await gateway.inject({
      method: 'POST',
      url: `/auth/users/${targetUserId}/password-reset-link`,
      headers: {
        host,
        authorization: `Bearer ${memberBearer}`,
      },
    });
    expect(memberRes.statusCode, memberRes.body).toBe(403);
    expect(memberRes.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'users:write' },
      },
    });

    const adminRes = await gateway.inject({
      method: 'POST',
      url: `/auth/users/${targetUserId}/password-reset-link`,
      headers: {
        host,
        authorization: `Bearer ${adminBearer}`,
      },
    });
    expect(adminRes.statusCode, adminRes.body).toBe(403);
    expect(adminRes.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'browser-operator' },
      },
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

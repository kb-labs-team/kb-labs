import { describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  type IComposableAuthAdapter,
} from '@kb-labs/core-contracts';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import {
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import {
  AccountResolver,
  ApiTokensStore,
  AuthProviderInstancesStore,
  AuthTransactionStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  IdpGroupMappingsStore,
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
  UserIdentitiesStore,
  UsersStore,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createTenantResolver,
  createUserAuthService,
  signUserAccessToken,
  signUserRefreshToken,
} from '@kb-labs/gateway-auth';
import { createUserAuthMiddleware } from '../user-auth-middleware.js';
import { createAuthMiddleware } from '../middleware.js';
import { createStudioUrlRewriter } from '../../studio/static.js';
import { createUserRefreshFn, registerUserAuthRoutes } from '../user-routes.js';
import { COOKIE_ACCESS, COOKIE_CSRF, COOKIE_REFRESH } from '../user-cookies.js';

const JWT_SECRET = 'wave-r52-auth-secret-at-least-32-chars-long!';
const TENANT_ID = 'default';
const HOST = `${TENANT_ID}.kblabs.ru`;

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string'
      ? [setCookieHeader]
      : [];
  const out: Record<string, string> = {};
  for (const header of list) {
    const first = header.split(';', 1)[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      out[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return out;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function createStack(opts: { extraAdapters?: IComposableAuthAdapter[] } = {}) {
  const docs = createInMemoryDocumentDatabase();
  const kv = createInMemoryKVStore();
  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const roles = new RolesStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs);
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
  const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const authProviderInstances = new AuthProviderInstancesStore(docs);
  const userIdentities = new UserIdentitiesStore(docs);
  const securityAudit = new SecurityAuditStore(docs);
  const authTransactions = new AuthTransactionStore(kv);

  await policyRevisions.initializeForNewTenant(TENANT_ID);
  await roles.ensureBuiltInRoles(TENANT_ID);
  const passwordPolicy = createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false });
  const emailProvider = createEmailPasswordProvider({ users, credentials, tenantId: TENANT_ID, bcryptCost: 4 });
  const providers = new ProviderRegistry();
  providers.register(emailProvider);
  for (const extra of opts.extraAdapters ?? []) {
    providers.register(extra);
  }
  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    authProviderInstances,
    pluginCatalog: rbacPluginCatalog,
    userIdentities,
    apiTokens,
    sessions,
    legacyMemberships: memberships,
  });
  const accountResolver = new AccountResolver({
    docs,
    users,
    userIdentities,
    authProviderInstances,
    invites,
    roles,
    roleBindings,
    projectMemberships,
    idpGroupMappings,
    policyRevisions,
    pdp,
    audit: securityAudit,
  });
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });
  const jwtConfig = { secret: JWT_SECRET };
  const userAuthService = createUserAuthService({
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    providers,
    passwordPolicy,
    jwtConfig,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
    docs,
    pdp,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    securityAudit,
  });

  const owner = await users.create({
    userId: 'usr-owner-r52',
    tenantId: TENANT_ID,
    email: 'owner@r52.test',
    status: 'active',
    isOwner: true,
  });
  const setPassword = async (userId: string, password: string) => {
    await credentials.setCredential({
      userId,
      providerId: 'email-password',
      hash: await bcrypt.hash(password, 4),
    });
  };
  await setPassword(owner.userId, 'OwnerPass123!');
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: owner.userId,
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'system',
    originRef: 'system:owner',
    grantedBy: 'system',
  });

  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const middleware = createUserAuthMiddleware({
    users,
    sessions,
    apiTokens,
    pdp,
    tenantResolver,
    bootstrapTenantId: TENANT_ID,
    jwtConfig,
    kv,
    getProviders: () => providers,
    accountResolver,
    authProviderInstances,
    cookieSecure: false,
  });
  app.addHook('onRequest', middleware);
  registerUserAuthRoutes(app, {
    userAuthService,
    users,
    memberships,
    sessions,
    apiTokens,
    invites,
    authAudit: new PlatformAuditStore(docs),
    providers,
    getProviders: () => providers,
    pdp,
    tenantResolver,
    bootstrapTenantId: TENANT_ID,
    cookieOpts: { cookieSecure: false },
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    inviteTtlMs: 3_600_000,
    jwtConfig,
    rateLimiter: createRateLimiter(kv),
    docs,
    kv,
    authTransactions,
    accountResolver,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    rbacPluginCatalog,
    authProviderInstances,
    userIdentities,
    securityAudit,
  });
  const refreshFn = createUserRefreshFn({
    userAuthService,
    cookieOpts: { cookieSecure: false },
    sessions,
    jwtConfig,
    accessTtlSec: 900,
  });
  app.post('/auth/refresh', async (request, reply) => {
    const handled = await refreshFn(request, reply);
    if (!handled) {
      return reply.code(401).send({ ok: false });
    }
  });
  app.get('/__inspect_auth', async (request) => ({
    source: request.authContext?.source ?? null,
    assurance: request.authContext?.assurance ?? null,
    principalAssurance: request.principal && 'assurance' in request.principal ? request.principal.assurance : null,
  }));
  await app.ready();

  async function loginBrowser(email: string, password: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { host: HOST },
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    const cookies = parseCookies(res.headers['set-cookie']);
    return {
      cookies,
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        cookie: cookieHeader(cookies),
        'x-csrf-token': cookies[COOKIE_CSRF] ?? '',
      },
    };
  }

  return {
    app,
    docs,
    kv,
    users,
    credentials,
    setPassword,
    memberships,
    sessions,
    invites,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    userIdentities,
    securityAudit,
    pdp,
    owner,
    jwtConfig,
    loginBrowser,
  };
}

describe('Wave R5-2 Gateway Auth Remediation (R2-C1, R2-C2, R2-C3, R2-H1, R2-H2, R2-H3, R2-M3)', () => {
  it('R2-C1: rejects cross-user identity unlink and returns 409 KB_AUTH_OWNER_PROTECTED for Owner identity', async () => {
    const stack = await createStack();
    try {
      const admin = await stack.users.create({ userId: `usr-admin-${Math.random().toString(36).slice(2, 8)}`, tenantId: TENANT_ID, email: 'admin@r52.test', status: 'active' });
      await stack.setPassword(admin.userId, 'AdminPass123!');
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: admin.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
        originType: 'manual',
        grantedBy: stack.owner.userId,
      });
      const member = await stack.users.create({ userId: `usr-member-${Math.random().toString(36).slice(2, 8)}`, tenantId: TENANT_ID, email: 'member@r52.test', status: 'active' });
      const ownerIdent = await stack.userIdentities.create({
        tenantId: TENANT_ID,
        userId: stack.owner.userId,
        providerNamespaceId: `${TENANT_ID}:sso`,
        providerId: 'sso',
        externalId: 'owner-sub',
      });
      const memberIdent = await stack.userIdentities.create({
        tenantId: TENANT_ID,
        userId: member.userId,
        providerNamespaceId: `${TENANT_ID}:sso`,
        providerId: 'sso',
        externalId: 'member-sub',
      });

      const adminLogin = await stack.loginBrowser('admin@r52.test', 'AdminPass123!');

      // Cross-user unlink of Owner's identity via member's URL -> 409 KB_AUTH_OWNER_PROTECTED
      const ownerCrossRes = await stack.app.inject({
        method: 'DELETE',
        url: `/auth/users/${member.userId}/identities/${ownerIdent.identityId}`,
        headers: adminLogin.headers,
      });
      expect(ownerCrossRes.statusCode).toBe(409);
      expect(ownerCrossRes.json().error.code).toBe('KB_AUTH_OWNER_PROTECTED');
      expect(await stack.userIdentities.findById(TENANT_ID, ownerIdent.identityId)).not.toBeNull();

      // Cross-user unlink of member's identity via admin's URL -> 404 (never deletes!)
      const nonOwnerCrossRes = await stack.app.inject({
        method: 'DELETE',
        url: `/auth/users/${admin.userId}/identities/${memberIdent.identityId}`,
        headers: adminLogin.headers,
      });
      expect(nonOwnerCrossRes.statusCode).toBe(404);
      expect(await stack.userIdentities.findById(TENANT_ID, memberIdent.identityId)).not.toBeNull();

      // Proper owner-matching unlink succeeds
      const okRes = await stack.app.inject({
        method: 'DELETE',
        url: `/auth/users/${member.userId}/identities/${memberIdent.identityId}`,
        headers: adminLogin.headers,
      });
      expect(okRes.statusCode).toBe(200);
      expect(await stack.userIdentities.findById(TENANT_ID, memberIdent.identityId)).toBeNull();
    } finally {
      await stack.app.close();
    }
  });

  it('R2-C3 + R2-H2: rejects raw link fields & delegated link, enforces fresh auth, consumes single-use linkProofToken once', async () => {
    let nextAuthResult = {
      ok: true as const,
      identity: {
        externalId: 'new-sso-sub',
        email: 'member@r52.test',
        emailVerified: true,
        authenticatedAt: Date.now(),
        reauthenticated: true,
      },
    };
    const ssoAdapter: IComposableAuthAdapter = {
      id: 'corp-sso',
      label: 'Corp SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async (ctx: { state: string }) => ({
            redirectUrl: `https://idp.test/auth?state=${encodeURIComponent(ctx.state)}`,
          }),
          authenticateCallback: async () => nextAuthResult,
        },
      },
    };
    const unsupportedAdapter: IComposableAuthAdapter = {
      id: 'legacy-sso',
      label: 'Legacy SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          supportsFreshReauth: false,
          expectedCallbackMethod: 'GET',
          startAuthorization: async (ctx: { state: string }) => ({
            redirectUrl: `https://legacy.test/auth?state=${encodeURIComponent(ctx.state)}`,
          }),
          authenticateCallback: async () => nextAuthResult,
        } as unknown as NonNullable<IComposableAuthAdapter['flows']['redirect']>,
      },
    };

    const stack = await createStack({ extraAdapters: [ssoAdapter, unsupportedAdapter] });
    try {
      const admin = await stack.users.create({ userId: `usr-admin-${Math.random().toString(36).slice(2, 8)}`, tenantId: TENANT_ID, email: 'admin@r52.test', status: 'active' });
      await stack.setPassword(admin.userId, 'AdminPass123!');
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: admin.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
        originType: 'manual',
        grantedBy: stack.owner.userId,
      });
      const member = await stack.users.create({ userId: `usr-member-${Math.random().toString(36).slice(2, 8)}`, tenantId: TENANT_ID, email: 'member@r52.test', status: 'active' });
      await stack.setPassword(member.userId, 'MemberPass123!');

      const adminLogin = await stack.loginBrowser('admin@r52.test', 'AdminPass123!');
      const memberLogin = await stack.loginBrowser('member@r52.test', 'MemberPass123!');

      // Delegated USERS_WRITE admin linking identity onto another user -> 403
      const delegatedRes = await stack.app.inject({
        method: 'POST',
        url: `/auth/users/${member.userId}/identities`,
        headers: adminLogin.headers,
        payload: { linkProofToken: 'fake' },
      });
      expect(delegatedRes.statusCode).toBe(403);
      expect(delegatedRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

      // Raw unverified fields on self -> 400
      const rawRes = await stack.app.inject({
        method: 'POST',
        url: `/auth/users/${member.userId}/identities`,
        headers: memberLogin.headers,
        payload: { providerId: 'corp-sso', externalId: 'spoofed' },
      });
      expect(rawRes.statusCode).toBe(400);
      expect(rawRes.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

      // R2-H2: supportsFreshReauth: false rejected 422 on link=1
      const unsupportedRes = await stack.app.inject({
        method: 'GET',
        url: '/auth/oauth/legacy-sso/start?link=1',
        headers: memberLogin.headers,
      });
      expect(unsupportedRes.statusCode).toBe(422);

      // R2-H2: stale authenticatedAt rejected on callback
      const startStale = await stack.app.inject({
        method: 'GET',
        url: '/auth/oauth/corp-sso/start?link=1&returnTo=/account',
        headers: memberLogin.headers,
      });
      expect(startStale.statusCode).toBe(302);
      const staleCookies = parseCookies(startStale.headers['set-cookie']);
      const staleState = new URL(String(startStale.headers.location)).searchParams.get('state')!;
      nextAuthResult = {
        ok: true,
        identity: {
          externalId: 'new-sso-sub',
          email: 'member@r52.test',
          emailVerified: true,
          authenticatedAt: Date.now() - 60_000,
          reauthenticated: false,
        },
      };
      const cbStale = await stack.app.inject({
        method: 'GET',
        url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(staleState)}&code=stale`,
        headers: { host: HOST, cookie: cookieHeader({ ...memberLogin.cookies, ...staleCookies }) },
      });
      expect(cbStale.statusCode).toBe(302);
      expect(String(cbStale.headers.location)).toContain('error=oauth');

      // Valid fresh link flow issues single-use linkProofToken in fragment
      const startOk = await stack.app.inject({
        method: 'GET',
        url: '/auth/oauth/corp-sso/start?link=1&returnTo=/account',
        headers: memberLogin.headers,
      });
      expect(startOk.statusCode).toBe(302);
      const okCookies = parseCookies(startOk.headers['set-cookie']);
      const okState = new URL(String(startOk.headers.location)).searchParams.get('state')!;
      nextAuthResult = {
        ok: true,
        identity: {
          externalId: 'new-sso-sub',
          email: 'member@r52.test',
          emailVerified: true,
          authenticatedAt: Date.now(),
          reauthenticated: true,
        },
      };
      const cbOk = await stack.app.inject({
        method: 'GET',
        url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(okState)}&code=ok`,
        headers: { host: HOST, cookie: cookieHeader({ ...memberLogin.cookies, ...okCookies }) },
      });
      expect(cbOk.statusCode).toBe(302);
      const loc = String(cbOk.headers.location);
      expect(loc).toContain('/account#linkProof=');
      const linkProofToken = decodeURIComponent(loc.split('#linkProof=')[1]!);

      // Consume once succeeds (201)
      const linkOk = await stack.app.inject({
        method: 'POST',
        url: `/auth/users/${member.userId}/identities`,
        headers: memberLogin.headers,
        payload: { linkProofToken },
      });
      expect(linkOk.statusCode).toBe(201);
      expect(linkOk.json().identity.externalId).toBe('new-sso-sub');

      // Replay rejected (401)
      const replayRes = await stack.app.inject({
        method: 'POST',
        url: `/auth/users/${member.userId}/identities`,
        headers: memberLogin.headers,
        payload: { linkProofToken },
      });
      expect(replayRes.statusCode).toBe(401);
    } finally {
      await stack.app.close();
    }
  });

  it('R2-C2: simple admin invite captures snapshot & rejects invalid authMode; POST /auth/activate fails closed after issuer demotion', async () => {
    const stack = await createStack();
    try {
      const admin = await stack.users.create({ userId: `usr-admin-${Math.random().toString(36).slice(2, 8)}`, tenantId: TENANT_ID, email: 'admin@r52.test', status: 'active' });
      await stack.setPassword(admin.userId, 'AdminPass123!');
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: admin.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
        originType: 'manual',
        grantedBy: stack.owner.userId,
      });
      const adminLogin = await stack.loginBrowser('admin@r52.test', 'AdminPass123!');

      // Invalid authMode rejected 400
      const badMode = await stack.app.inject({
        method: 'POST',
        url: '/auth/invites',
        headers: adminLogin.headers,
        payload: { email: 'new@r52.test', role: 'member', authMode: 'sso' },
      });
      expect(badMode.statusCode).toBe(400);
      expect(badMode.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

      // Simple admin invite stores approvedPermissionsSnapshot and normalized orgRoleIds
      const inviteRes = await stack.app.inject({
        method: 'POST',
        url: '/auth/invites',
        headers: adminLogin.headers,
        payload: { email: 'invitee@r52.test', role: 'admin', authMode: 'password' },
      });
      expect(inviteRes.statusCode).toBe(201);
      const { inviteId, activationUrl } = inviteRes.json() as { inviteId: string; activationUrl: string };
      const activationToken = decodeURIComponent(activationUrl.split('/activate/')[1]!);
      const storedInvite = await stack.invites.findById(inviteId);
      expect(storedInvite?.orgRoleIds).toEqual([BUILTIN_ROLE_IDS.ORG_ADMIN]);
      expect(
        storedInvite?.approvedPermissionsSnapshot?.[`org:${BUILTIN_ROLE_IDS.ORG_ADMIN}`]?.length,
      ).toBeGreaterThan(0);

      // Demote issuer before invitee activates -> POST /auth/activate must fail closed without burning invite!
      await stack.roleBindings.setManualRolesForScope({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: admin.userId,
        roleIds: [BUILTIN_ROLE_IDS.ORG_MEMBER],
        grantedBy: stack.owner.userId,
      });
      stack.pdp.clearCaches();

      const actRes = await stack.app.inject({
        method: 'POST',
        url: '/auth/activate',
        headers: { host: HOST },
        payload: { token: activationToken, password: 'InviteePass123!' },
      });
      expect(actRes.statusCode).toBeGreaterThanOrEqual(400);
      const afterInvite = await stack.invites.findById(inviteId);
      expect(afterInvite?.status).toBe('active');
    } finally {
      await stack.app.close();
    }
  });

  it('R2-H1: PUT /auth/users/:id/roles demotes migrated admin and clears legacy membership row', async () => {
    const stack = await createStack();
    try {
      const migrated = await stack.users.create({ userId: 'usr-migrated-h1', tenantId: TENANT_ID, email: 'migrated@r52.test', status: 'active' });
      await stack.memberships.addMembership({
        userId: migrated.userId,
        tenantId: TENANT_ID,
        groupId: 'tenant-admin',
      });
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: migrated.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
        originType: 'system',
        originRef: 'migration:adr-0063',
        grantedBy: 'system',
      });

      const ownerLogin = await stack.loginBrowser('owner@r52.test', 'OwnerPass123!');
      const demoteRes = await stack.app.inject({
        method: 'PUT',
        url: `/auth/users/${migrated.userId}/roles`,
        headers: ownerLogin.headers,
        payload: { roleIds: [BUILTIN_ROLE_IDS.ORG_MEMBER] },
      });
      expect(demoteRes.statusCode).toBe(200);

      const remainingMemberships = await stack.memberships.listByUser(migrated.userId);
      expect(remainingMemberships).toHaveLength(0);
      const remainingBindings = await stack.roleBindings.listBindingsForUser(TENANT_ID, migrated.userId, {
        scopeType: 'organization',
      });
      expect(remainingBindings.map((b) => b.roleId)).toEqual([BUILTIN_ROLE_IDS.ORG_MEMBER]);
      const decision = await stack.pdp.check(
        { type: 'user', tenantId: TENANT_ID, userId: migrated.userId },
        PERMISSIONS.USERS_WRITE,
      );
      expect(decision.allow).toBe(false);
    } finally {
      await stack.app.close();
    }
  });

  it('R2-H3 + R2-M3: rejects expired absoluteExpiresAt on middleware & refresh; recovery cookie without step-up never gets owner-reauthenticated; unclassified family stays human-session and cannot cookie-refresh', async () => {
    const stack = await createStack();
    try {
      // 1. Expired absoluteExpiresAt on middleware & cookie refresh
      const expiredSess = await stack.sessions.createSession({
        userId: stack.owner.userId,
        tenantId: TENANT_ID,
        surface: 'browser',
        deviceCtx: {},
        absoluteExpiresAt: Date.now() + 60_000,
      });
      await stack.docs.updateOne(
        'session_families',
        { familyId: { $eq: expiredSess.familyId } } as never,
        { $set: { absoluteExpiresAt: Date.now() - 10_000 } } as never,
      );
      const expiredAccess = await signUserAccessToken(
        {
          userId: stack.owner.userId,
          tenantId: TENANT_ID,
          familyId: expiredSess.familyId,
          ttlSec: 900,
          surface: 'browser',
        },
        stack.jwtConfig,
      );
      const expiredRefresh = await signUserRefreshToken(
        {
          userId: stack.owner.userId,
          tenantId: TENANT_ID,
          familyId: expiredSess.familyId,
          ttlSec: 3600,
          jti: expiredSess.refreshJti,
        },
        stack.jwtConfig,
      );
      const mwExpired = await stack.app.inject({
        method: 'GET',
        url: '/__inspect_auth',
        headers: { host: HOST, cookie: `${COOKIE_ACCESS}=${expiredAccess.token}` },
      });
      expect(mwExpired.statusCode).toBe(401);
      const refExpired = await stack.app.inject({
        method: 'POST',
        url: '/auth/refresh',
        headers: { host: HOST, cookie: `${COOKIE_REFRESH}=${expiredRefresh}` },
      });
      expect(refExpired.statusCode).toBe(401);

      // 2. Recovery cookie without active step-up deadline never gets owner-reauthenticated
      const recoverySess = await stack.sessions.createSession({
        userId: stack.owner.userId,
        tenantId: TENANT_ID,
        surface: 'recovery',
        deviceCtx: {},
        absoluteExpiresAt: Date.now() + 600_000,
      });
      const recoveryAccess = await signUserAccessToken(
        {
          userId: stack.owner.userId,
          tenantId: TENANT_ID,
          familyId: recoverySess.familyId,
          ttlSec: 900,
          surface: 'recovery',
        },
        stack.jwtConfig,
      );
      const recoveryRes = await stack.app.inject({
        method: 'GET',
        url: '/__inspect_auth',
        headers: { host: HOST, cookie: `${COOKIE_ACCESS}=${recoveryAccess.token}` },
      });
      expect(recoveryRes.statusCode).toBe(200);
      expect(recoveryRes.json()).toEqual({
        source: 'recovery-session',
        assurance: 'none',
        principalAssurance: 'none',
      });

      // 3. Unclassified legacy family gets conservative human-session and cannot cookie-refresh
      const legacySess = await stack.sessions.createSession({
        userId: stack.owner.userId,
        tenantId: TENANT_ID,
        deviceCtx: {},
      });
      const legacyAccess = await signUserAccessToken(
        {
          userId: stack.owner.userId,
          tenantId: TENANT_ID,
          familyId: legacySess.familyId,
          ttlSec: 900,
        },
        stack.jwtConfig,
      );
      const legacyRefresh = await signUserRefreshToken(
        {
          userId: stack.owner.userId,
          tenantId: TENANT_ID,
          familyId: legacySess.familyId,
          ttlSec: 3600,
          jti: legacySess.refreshJti,
        },
        stack.jwtConfig,
      );
      const legacyMw = await stack.app.inject({
        method: 'GET',
        url: '/__inspect_auth',
        headers: { host: HOST, cookie: `${COOKIE_ACCESS}=${legacyAccess.token}` },
      });
      expect(legacyMw.statusCode).toBe(200);
      expect(legacyMw.json().assurance).toBe('human-session');
      expect(legacyMw.json().source).toBeNull();

      const legacyRef = await stack.app.inject({
        method: 'POST',
        url: '/auth/refresh',
        headers: { host: HOST, cookie: `${COOKIE_REFRESH}=${legacyRefresh}` },
      });
      expect(legacyRef.statusCode).toBe(401);
    } finally {
      await stack.app.close();
    }
  });

  it('R3-H1: production createAuthMiddleware + /api URL rewrite authenticates GET /api/auth/oauth/:id/start?link=1 -> callback -> POST /auth/users/:id/identities', async () => {
    const adapter: IComposableAuthAdapter = {
      id: 'corp-sso',
      label: 'Corp SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async (ctx: { state: string }) => ({
            redirectUrl: `https://idp.example/auth?state=${encodeURIComponent(ctx.state)}`,
          }),
          authenticateCallback: async () => ({
            ok: true as const,
            identity: {
              externalId: 'r3h1-sub-1',
              email: 'member@r3h1.test',
              emailVerified: true,
              authenticatedAt: Date.now(),
              reauthenticated: true,
            },
          }),
        },
      },
    };

    const docs = createInMemoryDocumentDatabase();
    const kv = createInMemoryKVStore();
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    const apiTokens = new ApiTokensStore(docs);
    const invites = new InvitesStore(docs);
    const passwordResets = new PasswordResetStore(docs);
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const authProviderInstances = new AuthProviderInstancesStore(docs);
    const userIdentities = new UserIdentitiesStore(docs);
    const securityAudit = new SecurityAuditStore(docs);
    const authTransactions = new AuthTransactionStore(kv);

    await policyRevisions.initializeForNewTenant(TENANT_ID);
    await roles.ensureBuiltInRoles(TENANT_ID);
    const passwordPolicy = createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false });
    const emailProvider = createEmailPasswordProvider({ users, credentials, tenantId: TENANT_ID, bcryptCost: 4 });
    const providers = new ProviderRegistry();
    providers.register(emailProvider);
    providers.register(adapter);
    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      authProviderInstances,
      pluginCatalog: rbacPluginCatalog,
      userIdentities,
      apiTokens,
      sessions,
      legacyMemberships: memberships,
    });
    const accountResolver = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit: securityAudit,
    });
    const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });
    const jwtConfig = { secret: JWT_SECRET };
    const userAuthService = createUserAuthService({
      users,
      credentials,
      memberships,
      sessions,
      invites,
      passwordResets,
      providers,
      passwordPolicy,
      jwtConfig,
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      bcryptCost: 4,
      docs,
      pdp,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      securityAudit,
    });

    const member = await users.create({
      userId: 'usr-member-r3h1',
      tenantId: TENANT_ID,
      email: 'member@r3h1.test',
      status: 'active',
    });
    await credentials.setCredential({
      userId: member.userId,
      providerId: 'email-password',
      hash: await bcrypt.hash('MemberPass123!', 4),
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: member.userId,
      roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
      originType: 'manual',
      grantedBy: 'system',
    });

    const { InMemoryCache } = await import('@kb-labs/core-platform/inmemory');
    const rewriter = createStudioUrlRewriter({
      port: 4000,
      staticTokens: {},
      upstreams: {
        rest: { serviceId: 'rest', prefix: '/api/v1' },
      },
    });
    const app = Fastify({
      logger: false,
      rewriteUrl: (req) => rewriter(req.url ?? '/'),
    });
    await app.register(fastifyCookie);
    app.addHook(
      'preHandler',
      createAuthMiddleware(new InMemoryCache(), jwtConfig, {
        authEnabled: true,
        internalSecret: ['r3h1', 'test', 'secret'].join('-'),
        userAuth: {
          users,
          sessions,
          apiTokens,
          pdp,
          tenantResolver,
          bootstrapTenantId: TENANT_ID,
          jwtConfig,
          kv,
          getProviders: () => providers,
          accountResolver,
          authProviderInstances,
          cookieSecure: false,
        },
      }),
    );
    registerUserAuthRoutes(app, {
      userAuthService,
      users,
      memberships,
      sessions,
      apiTokens,
      invites,
      authAudit: new PlatformAuditStore(docs),
      providers,
      getProviders: () => providers,
      pdp,
      tenantResolver,
      bootstrapTenantId: TENANT_ID,
      cookieOpts: { cookieSecure: false },
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      inviteTtlMs: 3_600_000,
      jwtConfig,
      rateLimiter: createRateLimiter(kv),
      docs,
      kv,
      authTransactions,
      accountResolver,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      rbacPluginCatalog,
      authProviderInstances,
      userIdentities,
      securityAudit,
    });
    await app.ready();

    try {
      // Unauthenticated ?link=1 is blocked at the global auth middleware (401)
      const unauth = await app.inject({
        method: 'GET',
        url: '/api/auth/oauth/corp-sso/start?link=1&returnTo=/account',
        headers: { host: HOST },
      });
      expect(unauth.statusCode).toBe(401);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { host: HOST },
        payload: { email: 'member@r3h1.test', password: 'MemberPass123!' },
      });
      expect(loginRes.statusCode).toBe(200);
      const loginCookies = parseCookies(loginRes.headers['set-cookie']);
      const authHeaders = {
        host: HOST,
        origin: `http://${HOST}`,
        cookie: cookieHeader(loginCookies),
        'x-csrf-token': loginCookies[COOKIE_CSRF] ?? '',
      };

      // Authenticated /api/auth/oauth/corp-sso/start?link=1 runs userAuth and redirects (302)
      const startRes = await app.inject({
        method: 'GET',
        url: '/api/auth/oauth/corp-sso/start?link=1&returnTo=/account',
        headers: authHeaders,
      });
      expect(startRes.statusCode).toBe(302);
      const txCookies = parseCookies(startRes.headers['set-cookie']);
      const state = new URL(String(startRes.headers.location)).searchParams.get('state')!;

      const cbRes = await app.inject({
        method: 'GET',
        url: `/api/auth/oauth/corp-sso/callback?state=${encodeURIComponent(state)}&code=ok`,
        headers: { host: HOST, cookie: cookieHeader({ ...loginCookies, ...txCookies }) },
      });
      expect(cbRes.statusCode).toBe(302);
      const loc = String(cbRes.headers.location);
      expect(loc).toContain('/account#linkProof=');
      const linkProofToken = decodeURIComponent(loc.split('#linkProof=')[1]!);

      const linkRes = await app.inject({
        method: 'POST',
        url: `/auth/users/${member.userId}/identities`,
        headers: authHeaders,
        payload: { linkProofToken },
      });
      expect(linkRes.statusCode).toBe(201);
      expect(linkRes.json().identity.externalId).toBe('r3h1-sub-1');
    } finally {
      await app.close();
    }
  });

  it('R3-M1: rejects reauthenticated:true when authenticatedAt is stale on both stepUp and link callbacks', async () => {
    let nextAuthAt: number | undefined;
    const adapter: IComposableAuthAdapter = {
      id: 'corp-sso',
      label: 'Corp SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async (ctx: { state: string }) => ({
            redirectUrl: `https://idp.example/auth?state=${encodeURIComponent(ctx.state)}`,
          }),
          authenticateCallback: async () => ({
            ok: true as const,
            identity: {
              externalId: 'owner-sub-m1',
              email: 'owner@r52.test',
              emailVerified: true,
              authenticatedAt: nextAuthAt,
              reauthenticated: true,
            },
          }),
        },
      },
    };

    const stack = await createStack({ extraAdapters: [adapter] });
    try {
      await stack.userIdentities.create({
        tenantId: TENANT_ID,
        userId: stack.owner.userId,
        providerNamespaceId: `${TENANT_ID}:corp-sso`,
        providerId: 'corp-sso',
        externalId: 'owner-sub-m1',
      });
      const ownerLogin = await stack.loginBrowser('owner@r52.test', 'OwnerPass123!');

      // stepUp callback with reauthenticated: true AND stale authenticatedAt -> denied (stale_upstream_auth)
      const startStepUp = await stack.app.inject({
        method: 'GET',
        url: '/auth/oauth/corp-sso/start?stepUp=1&returnTo=/settings',
        headers: ownerLogin.headers,
      });
      expect(startStepUp.statusCode).toBe(302);
      const stepUpCookies = parseCookies(startStepUp.headers['set-cookie']);
      const stepUpState = new URL(String(startStepUp.headers.location)).searchParams.get('state')!;
      nextAuthAt = Date.now() - 30_000;
      const cbStepUp = await stack.app.inject({
        method: 'GET',
        url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(stepUpState)}&code=stale`,
        headers: { host: HOST, cookie: cookieHeader({ ...ownerLogin.cookies, ...stepUpCookies }) },
      });
      expect(cbStepUp.statusCode).toBe(302);
      expect(String(cbStepUp.headers.location)).toContain('error=oauth');

      // link callback with reauthenticated: true AND stale authenticatedAt -> denied (stale_upstream_auth)
      // Use a regular member (browser-operator) so the link flow initiates cleanly.
      const member = await stack.users.create({
        userId: 'usr-member-m1',
        tenantId: TENANT_ID,
        email: 'member-m1@r52.test',
        status: 'active',
      });
      await stack.setPassword(member.userId, 'MemberPass123!');
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: member.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
        originType: 'manual',
        grantedBy: stack.owner.userId,
      });
      const memberLogin = await stack.loginBrowser('member-m1@r52.test', 'MemberPass123!');

      const startLink = await stack.app.inject({
        method: 'GET',
        url: '/auth/oauth/corp-sso/start?link=1&returnTo=/account',
        headers: memberLogin.headers,
      });
      expect(startLink.statusCode).toBe(302);
      const linkCookies = parseCookies(startLink.headers['set-cookie']);
      const linkState = new URL(String(startLink.headers.location)).searchParams.get('state')!;
      nextAuthAt = Date.now() - 30_000;
      const cbLink = await stack.app.inject({
        method: 'GET',
        url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(linkState)}&code=stale`,
        headers: { host: HOST, cookie: cookieHeader({ ...memberLogin.cookies, ...linkCookies }) },
      });
      expect(cbLink.statusCode).toBe(302);
      expect(String(cbLink.headers.location)).toContain('error=oauth');

      const events = await stack.securityAudit.listByTenant(TENANT_ID, {
        action: 'auth.session.reauthenticate_denied',
      });
      expect(events.filter((e) => e.details?.reason === 'stale_upstream_auth').length).toBeGreaterThanOrEqual(2);
    } finally {
      await stack.app.close();
    }
  });

  it('R3-H6 + R3-H7 + R3-M2: GET /auth/users exposes roleBindings/manualRoleIds and POST /auth/invites rejects unknown projects atomically with 404', async () => {
    const stack = await createStack();
    try {
      const customRole = await stack.roles.createRole({
        tenantId: TENANT_ID,
        slug: 'auditor-r3',
        title: 'Auditor R3',
        scope: 'organization',
        permissions: [PERMISSIONS.USERS_READ],
      });
      const member = await stack.users.create({
        userId: 'usr-r3h6-member',
        tenantId: TENANT_ID,
        email: 'r3h6@r52.test',
        status: 'active',
      });
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: member.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
        originType: 'manual',
        grantedBy: stack.owner.userId,
      });
      await stack.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: member.userId,
        roleId: customRole.roleId,
        originType: 'idp-sync',
        originRef: 'grp-auditors',
        grantedBy: 'idp',
      });

      const ownerLogin = await stack.loginBrowser('owner@r52.test', 'OwnerPass123!');

      // GET /auth/users exposes backward-compatible roles + roleBindings + manualRoleIds
      const listRes = await stack.app.inject({
        method: 'GET',
        url: '/auth/users',
        headers: ownerLogin.headers,
      });
      expect(listRes.statusCode).toBe(200);
      const found = listRes.json().users.find((u: { userId: string }) => u.userId === member.userId);
      expect(found.roles).toEqual(expect.arrayContaining([BUILTIN_ROLE_IDS.ORG_MEMBER, customRole.roleId]));
      expect(found.manualRoleIds).toEqual([BUILTIN_ROLE_IDS.ORG_MEMBER]);
      expect(found.roleBindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ roleId: BUILTIN_ROLE_IDS.ORG_MEMBER, originType: 'manual' }),
          expect.objectContaining({
            roleId: customRole.roleId,
            originType: 'idp-sync',
            originRef: 'grp-auditors',
          }),
        ]),
      );

      // Register a second Fastify app with projectExists returning false for unknown projects
      const appWithProjectCheck = Fastify({ logger: false });
      await appWithProjectCheck.register(fastifyCookie);
      appWithProjectCheck.addHook(
        'onRequest',
        createUserAuthMiddleware({
          users: stack.users,
          sessions: stack.sessions,
          apiTokens: new ApiTokensStore(stack.docs),
          pdp: stack.pdp,
          tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
          bootstrapTenantId: TENANT_ID,
          jwtConfig: stack.jwtConfig,
          kv: stack.kv,
          cookieSecure: false,
        }),
      );
      const createInviteSpy = vi.spyOn(stack.invites, 'createInvite');
      registerUserAuthRoutes(appWithProjectCheck, {
        userAuthService: {
          login: async () => { throw new Error('unused'); },
          refresh: async () => { throw new Error('unused'); },
          logout: async () => undefined,
          changePassword: async () => undefined,
          activate: async () => { throw new Error('unused'); },
          issuePasswordReset: async () => { throw new Error('unused'); },
          completePasswordReset: async () => undefined,
        },
        users: stack.users,
        memberships: stack.memberships,
        sessions: stack.sessions,
        apiTokens: new ApiTokensStore(stack.docs),
        invites: stack.invites,
        authAudit: new PlatformAuditStore(stack.docs),
        providers: new ProviderRegistry(),
        pdp: stack.pdp,
        tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
        bootstrapTenantId: TENANT_ID,
        cookieOpts: { cookieSecure: false },
        accessTtlSec: 900,
        refreshTtlSec: 3600,
        inviteTtlMs: 3_600_000,
        jwtConfig: stack.jwtConfig,
        docs: stack.docs,
        kv: stack.kv,
        roles: stack.roles,
        roleBindings: stack.roleBindings,
        projectMemberships: stack.projectMemberships,
        policyRevisions: stack.policyRevisions,
        securityAudit: stack.securityAudit,
        projectExists: async (_tenantId, projectId) => projectId === 'proj-existing',
      });
      await appWithProjectCheck.ready();

      try {
        const missingProjRes = await appWithProjectCheck.inject({
          method: 'POST',
          url: '/auth/invites',
          headers: ownerLogin.headers,
          payload: {
            email: 'ghost@r52.test',
            role: 'member',
            authMode: 'password',
            projectPolicies: [{ projectId: 'proj-nonexistent', roleIds: ['viewer'] }],
          },
        });
        expect(missingProjRes.statusCode).toBe(404);
        expect(missingProjRes.json().error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');
        expect(createInviteSpy).not.toHaveBeenCalled();

        const okProjRes = await appWithProjectCheck.inject({
          method: 'POST',
          url: '/auth/invites',
          headers: ownerLogin.headers,
          payload: {
            email: 'valid@r52.test',
            role: 'member',
            authMode: 'password',
            projectPolicies: [{ projectId: 'proj-existing', roleIds: ['viewer'] }],
          },
        });
        expect(okProjRes.statusCode).toBe(201);
        expect(createInviteSpy).toHaveBeenCalledTimes(1);
        // R3-M2: invite creation ran strictly inside the atomic transaction (`{ tx }`)
        expect(createInviteSpy.mock.calls[0]?.[1]).toEqual(
          expect.objectContaining({ tx: expect.anything() }),
        );
      } finally {
        createInviteSpy.mockRestore();
        await appWithProjectCheck.close();
      }
    } finally {
      await stack.app.close();
    }
  });
});

void WILDCARD_PERMISSION;
void vi;

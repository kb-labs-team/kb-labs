import { createServer as createHttpServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  type IComposableAuthAdapter,
} from '@kb-labs/core-contracts';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import {
  InMemoryCache,
  InMemoryEventBus,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { readForwardedIdentity } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry, ManifestV3 } from '@kb-labs/plugin-contracts';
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
  RBAC_UPDATED_TOPIC,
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
} from '@kb-labs/gateway-auth';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { createServer, type UserAuthServerDeps } from '../server.js';
import { registerExecuteRoutes } from '../execute/routes.js';
import { registerProjectRoutes, registerProjectWsRejectionCleanup } from '../project-routing.js';
import { createAuthMiddleware } from '../auth/middleware.js';
import { COOKIE_ACCESS } from '../auth/user-cookies.js';

const JWT_SECRET = 'wave-r2-gateway-jwt-secret-at-least-32-chars!';
const INTERNAL_SECRET = 'wave-r2-gateway-internal-secret-value';
const TENANT_ID = 'default';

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

const releaseProManifest: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@acme/release-pro',
  version: '2.1.0',
  display: { name: 'Release Pro' },
  rbac: {
    permissions: [
      { id: 'force-push', title: 'Force Push', defaultGrant: 'none' },
      { id: 'inspect', title: 'Inspect', defaultGrant: 'developer' },
    ],
  },
  cli: {
    commands: [
      {
        path: 'release inspect',
        describe: 'Inspect release',
        handler: './dist/commands/inspect.js',
        requiredPermissions: ['inspect'],
      },
    ],
  },
  ws: {
    basePath: '/v1/ws/plugins/@acme/release-pro',
    channels: [
      {
        path: '/force-stream',
        handler: './dist/ws/force-stream.js',
        requiredPermissions: ['force-push'],
      },
    ],
  },
};

function makeCatalog(manifests: readonly { pluginId: string; manifest: ManifestV3 }[]): IEntityRegistry {
  return {
    snapshot: () => ({ manifests, diagnostics: [] }) as unknown as ReturnType<IEntityRegistry['snapshot']>,
    listPlugins: async () => manifests.map((m) => ({ id: m.pluginId, version: m.manifest.version })),
    refresh: async () => undefined,
    onChange: () => () => undefined,
    discoveryObservationFingerprinter: () => () => 'fp-1',
  } as unknown as IEntityRegistry;
}

async function createWaveR2Stack(options: {
  extraAdapters?: IComposableAuthAdapter[];
  manifests?: readonly { pluginId: string; manifest: ManifestV3 }[];
} = {}) {
  const docs = createInMemoryDocumentDatabase();
  const kv = createInMemoryKVStore();
  const cache = new InMemoryCache();
  const eventBus = new InMemoryEventBus();

  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const securityAudit = new SecurityAuditStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs, { eventBus });
  const roles = new RolesStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const authProviderInstances = new AuthProviderInstancesStore(docs);
  const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
  const userIdentities = new UserIdentitiesStore(docs);
  const authTransactions = new AuthTransactionStore(kv);

  await policyRevisions.initializeForNewTenant(TENANT_ID);
  await roles.ensureBuiltInRoles(TENANT_ID);

  const providers = new ProviderRegistry();
  providers.register(createEmailPasswordProvider({ users, credentials, tenantId: TENANT_ID, bcryptCost: 4 }));
  for (const adapter of options.extraAdapters ?? []) {
    providers.register(adapter);
  }

  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    pluginCatalog: rbacPluginCatalog,
    apiTokens,
    userIdentities,
  });

  const accountResolver = new AccountResolver({
    docs,
    users,
    userIdentities,
    authProviderInstances,
    idpGroupMappings,
    roles,
    roleBindings,
    projectMemberships,
    invites,
    policyRevisions,
    audit: securityAudit,
    pdp,
  });

  const passwordPolicy = createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false });
  const userAuthService = createUserAuthService({
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    providers,
    passwordPolicy,
    jwtConfig: { secret: JWT_SECRET },
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
  });

  const manifests = options.manifests ?? [{ pluginId: '@acme/release-pro', manifest: releaseProManifest }];
  const catalog = makeCatalog(manifests);
  await rbacPluginCatalog.syncInstalledPlugins(
    TENANT_ID,
    manifests.map((m) => ({
      pluginId: m.pluginId,
      rbacPermissions: (m.manifest.rbac?.permissions ?? []).map((p) => ({
        id: p.id,
        title: p.title,
        defaultGrant: p.defaultGrant,
      })),
    })),
  );

  const owner = await users.create({
    userId: 'usr-owner',
    tenantId: TENANT_ID,
    email: 'owner@corp.test',
    status: 'active',
    isOwner: true,
  });
  await memberships.addMembership({ userId: owner.userId, tenantId: TENANT_ID, groupId: 'tenant-admin' });
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: owner.userId,
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'system',
    grantedBy: 'bootstrap',
  });
  const bcrypt = await import('bcryptjs');
  await credentials.setCredential({
    userId: owner.userId,
    providerId: 'email-password',
    hash: await bcrypt.hash('OwnerPass123!', 4),
  });

  const userAuth: UserAuthServerDeps = {
    userAuthService,
    users,
    memberships,
    sessions,
    apiTokens,
    invites,
    authAudit,
    providers,
    getProviders: () => providers,
    pdp,
    tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
    bootstrapTenantId: TENANT_ID,
    cookieSecure: false,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    inviteTtlMs: 3600_000,
    rateLimiter: createRateLimiter(kv),
    docs,
    kv,
    eventBus,
    authTransactions,
    accountResolver,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    rbacPluginCatalog,
    authProviderInstances,
    userIdentities,
    securityAudit,
    catalog,
  };

  process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
  const app = await createServer(
    { port: 0, access: { mode: 'secured' }, upstreams: {}, staticTokens: {} },
    cache,
    new NoOpLogger(),
    { secret: JWT_SECRET },
    undefined,
    mockServiceTransport(),
    userAuth,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    [
      { serviceId: 'rest', rewritePrefix: '/', healthCheck: '/health' },
      { serviceId: 'workflow', rewritePrefix: '/', healthCheck: '/health' },
    ],
    {
      resolveProjectService: async () => ({
        baseUrl: 'http://127.0.0.1:65535',
        headers: {},
      }),
    },
  );
  await app.ready();

  return {
    app,
    docs,
    kv,
    eventBus,
    users,
    credentials,
    memberships,
    sessions,
    apiTokens,
    invites,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    authProviderInstances,
    userIdentities,
    pdp,
    owner,
    providers,
  };
}

describe('Wave R2 remediation integration tests', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    vi.restoreAllMocks();
  });

  // C1: Owner reauthentication negative tests & redirect SSO step-up
  it('C1: rejects Owner reauth on missing/unsupported adapter, absent identity email, and mismatched subject; supports verified redirect step-up', async () => {
    let nextCredResult: { ok: true; identity: { externalId: string; email?: string } } = {
      ok: true,
      identity: { externalId: 'wrong-subject' },
    };
    const extCredAdapter: IComposableAuthAdapter = {
      id: 'corp-cred',
      label: 'Corp Cred',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        credentials: {
          fields: [{ name: 'username', label: 'Username', type: 'text', required: false, secret: false }],
          authenticate: async () => nextCredResult,
        },
      },
    };

    let nextRedirectSubject = 'other-user-sub';
    const ssoAdapter: IComposableAuthAdapter = {
      id: 'corp-sso',
      label: 'Corp SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async (ctx) => ({
            redirectUrl: `https://idp.test/auth?state=${encodeURIComponent(ctx.state)}`,
          }),
          authenticateCallback: async () => ({
            ok: true,
            identity: {
              externalId: nextRedirectSubject,
              email: 'owner@corp.test',
              emailVerified: true,
              reauthenticated: true,
              authenticatedAt: Date.now(),
            } as { externalId: string; email: string; emailVerified: boolean },
          }),
        },
      },
    };

    const stack = await createWaveR2Stack({ extraAdapters: [extCredAdapter, ssoAdapter] });
    cleanups.push(() => stack.app.close().then(() => undefined));

    await stack.userIdentities.create({
      tenantId: TENANT_ID,
      userId: stack.owner.userId,
      providerNamespaceId: `${TENANT_ID}:corp-sso`,
      providerId: 'corp-sso',
      externalId: 'owner-immutable-sub',
      externalEmail: 'owner@corp.test',
    });

    const loginRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { host: 'default.kblabs.ru' },
      payload: { email: 'owner@corp.test', password: 'OwnerPass123!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const cookies = parseCookies(loginRes.headers['set-cookie']);
    const csrf = cookies.kb_csrf!;
    const browserHeaders = {
      host: 'default.kblabs.ru',
      origin: 'http://default.kblabs.ru',
      cookie: cookieHeader(cookies),
      'x-csrf-token': csrf,
    };

    // 1. Missing adapter -> 403 (never elevates Owner)
    const missingRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/reauthenticate',
      headers: browserHeaders,
      payload: { providerId: 'does-not-exist' },
    });
    expect(missingRes.statusCode).toBe(403);

    // 2. Non-credentials redirect adapter -> 403 (never elevates Owner)
    const unsupportedRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/reauthenticate',
      headers: browserHeaders,
      payload: { providerId: 'corp-sso' },
    });
    expect(unsupportedRes.statusCode).toBe(403);

    // 3. External credentials adapter with absent email and unlinked subject -> 401
    nextCredResult = { ok: true, identity: { externalId: 'unlinked-sub' } };
    const noEmailRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/reauthenticate',
      headers: browserHeaders,
      payload: { providerId: 'corp-cred', credentials: {} },
    });
    expect(noEmailRes.statusCode).toBe(401);

    // 4. External credentials adapter with Owner's email but DIFFERENT external subject -> 401
    nextCredResult = { ok: true, identity: { externalId: 'attacker-sub', email: 'owner@corp.test' } };
    const wrongSubRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/reauthenticate',
      headers: browserHeaders,
      payload: { providerId: 'corp-cred', credentials: {} },
    });
    expect(wrongSubRes.statusCode).toBe(401);

    // 5. Redirect SSO step-up with mismatched external subject -> does NOT elevate!
    const start1 = await stack.app.inject({
      method: 'GET',
      url: '/auth/oauth/corp-sso/start?stepUp=1',
      headers: { host: 'default.kblabs.ru', cookie: cookieHeader(cookies) },
    });
    expect(start1.statusCode).toBe(302);
    const txCookies1 = parseCookies(start1.headers['set-cookie']);
    const state1 = new URL(String(start1.headers.location)).searchParams.get('state')!;
    nextRedirectSubject = 'attacker-sub';
    const cb1 = await stack.app.inject({
      method: 'GET',
      url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(state1)}&code=x`,
      headers: { host: 'default.kblabs.ru', cookie: cookieHeader({ ...cookies, ...txCookies1 }) },
    });
    expect(cb1.statusCode).toBe(302);
    expect(String(cb1.headers.location)).toContain('error=oauth');
    const familiesAfterFail = await stack.sessions.listFamiliesByUser(stack.owner.userId);
    expect(familiesAfterFail[0]?.ownerStepUpUntil).toBeUndefined();

    // 6. Redirect SSO step-up with EXACT matching immutable subject -> elevates `ownerStepUpUntil`!
    const start2 = await stack.app.inject({
      method: 'GET',
      url: '/auth/oauth/corp-sso/start?stepUp=1',
      headers: { host: 'default.kblabs.ru', cookie: cookieHeader(cookies) },
    });
    expect(start2.statusCode).toBe(302);
    const txCookies2 = parseCookies(start2.headers['set-cookie']);
    const state2 = new URL(String(start2.headers.location)).searchParams.get('state')!;
    nextRedirectSubject = 'owner-immutable-sub';
    const cb2 = await stack.app.inject({
      method: 'GET',
      url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(state2)}&code=y`,
      headers: { host: 'default.kblabs.ru', cookie: cookieHeader({ ...cookies, ...txCookies2 }) },
    });
    expect(cb2.statusCode).toBe(302);
    expect(String(cb2.headers.location)).not.toContain('error=');
    const familiesAfterOk = await stack.sessions.listFamiliesByUser(stack.owner.userId);
    expect(typeof familiesAfterOk[0]?.ownerStepUpUntil).toBe('number');
    expect(familiesAfterOk[0]!.ownerStepUpUntil!).toBeGreaterThan(Date.now());
  });

  // C3: HTTP invite -> role expansion -> SSO activation fails closed with KB_AUTH_PRIVILEGE_ESCALATION
  it('C3: fails closed on SSO invite activation when assigned role is expanded after HTTP issuance', async () => {
    const ssoAdapter: IComposableAuthAdapter = {
      id: 'corp-sso',
      label: 'Corp SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async (ctx) => ({
            redirectUrl: `https://idp.test/auth?state=${encodeURIComponent(ctx.state)}`,
          }),
          authenticateCallback: async () => ({
            ok: true,
            identity: { externalId: 'invitee-sub', email: 'invitee@corp.test', emailVerified: true },
          }),
        },
      },
    };

    const stack = await createWaveR2Stack({ extraAdapters: [ssoAdapter] });
    cleanups.push(() => stack.app.close().then(() => undefined));

    await stack.authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-corp-sso-c3',
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      adapterPackageId: '@acme/corp-sso',
      issuerOrDirectoryId: 'https://idp.test',
    });

    const customRole = await stack.roles.createRole({
      tenantId: TENANT_ID,
      slug: 'support-lite',
      title: 'Support Lite',
      scope: 'organization',
      permissions: [PERMISSIONS.PROJECTS_READ],
    });

    const loginRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { host: 'default.kblabs.ru' },
      payload: { email: 'owner@corp.test', password: 'OwnerPass123!' },
    });
    const cookies = parseCookies(loginRes.headers['set-cookie']);

    // Issue invite via HTTP
    const inviteRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/invites',
      headers: {
        host: 'default.kblabs.ru',
        origin: 'http://default.kblabs.ru',
        cookie: cookieHeader(cookies),
        'x-csrf-token': cookies.kb_csrf!,
      },
      payload: {
        email: 'invitee@corp.test',
        authMode: 'sso-only',
        orgRoleIds: [customRole.roleId],
      },
    });
    expect(inviteRes.statusCode).toBe(201);
    const inviteBody = inviteRes.json() as { activationUrl?: string; data?: { activationUrl?: string } };
    const activationUrl = String(inviteBody.data?.activationUrl ?? inviteBody.activationUrl);
    const inviteToken = decodeURIComponent(activationUrl.split('/activate/')[1]!);

    // Expand role AFTER invite issuance
    await stack.roles.updateRole(TENANT_ID, customRole.roleId, {
      permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    });

    // Attempt SSO activation via POST /auth/invites/start-sso (kb_invite_tx cookie) + callback -> fails closed!
    const initSsoRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/invites/start-sso',
      headers: { host: 'default.kblabs.ru' },
      payload: { token: inviteToken, providerId: 'corp-sso' },
    });
    expect(initSsoRes.statusCode).toBe(200);
    const inviteTxCookies = parseCookies(initSsoRes.headers['set-cookie']);
    const startRes = await stack.app.inject({
      method: 'GET',
      url: '/auth/oauth/corp-sso/start',
      headers: { host: 'default.kblabs.ru', cookie: cookieHeader(inviteTxCookies) },
    });
    expect(startRes.statusCode).toBe(302);
    const txCookies = parseCookies(startRes.headers['set-cookie']);
    const state = new URL(String(startRes.headers.location)).searchParams.get('state')!;
    const cbRes = await stack.app.inject({
      method: 'GET',
      url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(state)}&code=ok`,
      headers: { host: 'default.kblabs.ru', cookie: cookieHeader(txCookies) },
    });
    expect(cbRes.statusCode).toBe(302);
    expect(String(cbRes.headers.location)).toContain('error=oauth');
    expect(await stack.users.findByEmailTenant('invitee@corp.test', TENANT_ID)).toBeNull();
  });

  // H1 & M4: CLI JWT presented as cookie NEVER gains browser-operator; absent Origin & Sec-Fetch-Site rejected
  it('H1: refuses browser-operator assurance for CLI-issued JWT presented as cookie and for unsafe cookie POST without Origin/Sec-Fetch-Site', async () => {
    const stack = await createWaveR2Stack();
    cleanups.push(() => stack.app.close().then(() => undefined));

    const cliLogin = await stack.app.inject({
      method: 'POST',
      url: '/auth/login/cli',
      headers: { host: 'default.kblabs.ru' },
      payload: { email: 'owner@corp.test', password: 'OwnerPass123!' },
    });
    expect(cliLogin.statusCode).toBe(200);
    const cliBody = cliLogin.json() as { accessToken?: string; data?: { accessToken?: string } };
    const cliAccess = String(cliBody.data?.accessToken ?? cliBody.accessToken);

    // Present CLI JWT as cookie + CSRF + same-origin on browser-only mutation -> MUST be rejected (403)!
    const spoofedRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/roles',
      headers: {
        host: 'default.kblabs.ru',
        origin: 'http://default.kblabs.ru',
        'sec-fetch-site': 'same-origin',
        cookie: `${COOKIE_ACCESS}=${cliAccess}; kb_csrf=tok123`,
        'x-csrf-token': 'tok123',
      },
      payload: { slug: 'should-fail', title: 'Should Fail', scope: 'organization', permissions: ['projects:read'] },
    });
    expect(spoofedRes.statusCode).toBe(403);

    // Real browser session, unsafe POST WITHOUT Origin AND WITHOUT Sec-Fetch-Site -> MUST be rejected (403)!
    const browserLogin = await stack.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { host: 'default.kblabs.ru' },
      payload: { email: 'owner@corp.test', password: 'OwnerPass123!' },
    });
    const cookies = parseCookies(browserLogin.headers['set-cookie']);
    const missingOriginRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/roles',
      headers: {
        host: 'default.kblabs.ru',
        cookie: cookieHeader(cookies),
        'x-csrf-token': cookies.kb_csrf!,
      },
      payload: { slug: 'missing-origin', title: 'Missing Origin', scope: 'organization', permissions: ['projects:read'] },
    });
    expect(missingOriginRes.statusCode).toBe(403);
  });

  // H4: Atomic disable emits rbac.updated post-commit
  it('H4: disables user atomically with policyRevision bump and post-commit event', async () => {
    const stack = await createWaveR2Stack();
    cleanups.push(() => stack.app.close().then(() => undefined));

    await stack.users.create({
      userId: 'usr-target',
      tenantId: TENANT_ID,
      email: 'target@corp.test',
      status: 'active',
    });
    await stack.memberships.addMembership({
      userId: 'usr-target',
      tenantId: TENANT_ID,
      groupId: 'tenant-member',
    });
    const events: number[] = [];
    stack.eventBus.subscribe<{ policyRevision?: number }>(RBAC_UPDATED_TOPIC, async (evt) => {
      if (typeof evt.policyRevision === 'number') {
        events.push(evt.policyRevision);
      }
    });

    const revBefore = await stack.policyRevisions.getRevision(TENANT_ID);
    const loginRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { host: 'default.kblabs.ru' },
      payload: { email: 'owner@corp.test', password: 'OwnerPass123!' },
    });
    const cookies = parseCookies(loginRes.headers['set-cookie']);

    const disableRes = await stack.app.inject({
      method: 'POST',
      url: '/auth/users/usr-target/disable',
      headers: {
        host: 'default.kblabs.ru',
        origin: 'http://default.kblabs.ru',
        cookie: cookieHeader(cookies),
        'x-csrf-token': cookies.kb_csrf!,
      },
    });
    expect(disableRes.statusCode).toBe(200);
    expect((await stack.users.getById('usr-target'))?.status).toBe('disabled');
    expect(await stack.policyRevisions.getRevision(TENANT_ID)).toBeGreaterThan(revBefore);
    expect(events.length).toBeGreaterThan(0);
  });

  // H5: Constrained Owner PAT holding ONLY workflows:read passes project-routing
  it('H5: allows constrained Owner PAT with only workflows:read on allowed project while blocking out-of-scope projects', async () => {
    const stack = await createWaveR2Stack();
    cleanups.push(() => stack.app.close().then(() => undefined));

    const pat = await stack.apiTokens.create({
      userId: stack.owner.userId,
      tenantId: TENANT_ID,
      name: 'wf-read-only',
      allowedProjectIds: ['project-open-a'],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
    });

    // Allowed project passes project-routing (reaches transport 502 instead of router 403!)
    const okRes = await stack.app.inject({
      method: 'GET',
      url: '/api/v1/projects/project-open-a/workflow/api/v1/runs',
      headers: { authorization: `Bearer ${pat.token}` },
    });
    expect(okRes.statusCode).not.toBe(403);

    // Out-of-scope project blocked with 403
    const deniedRes = await stack.app.inject({
      method: 'GET',
      url: '/api/v1/projects/project-open-b/workflow/api/v1/runs',
      headers: { authorization: `Bearer ${pat.token}` },
    });
    expect(deniedRes.statusCode).toBe(403);
    expect(deniedRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
  });

  // H7: Active plugin WS enforces Tier-2 capability before upgrade AND closes <= 1s on Tier-2 revocation
  it('H7: enforces Tier-2 capability before WS upgrade and revokes live WS within 1s when Tier-2 capability is removed', async () => {
    const docs = createInMemoryDocumentDatabase();
    const eventBus = new InMemoryEventBus();
    const users = new UsersStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5_000 });
    const policyRevisions = new PolicyRevisionsStore(docs, { eventBus });
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    await policyRevisions.initializeForNewTenant(TENANT_ID);
  await roles.ensureBuiltInRoles(TENANT_ID);
    await rbacPluginCatalog.syncInstalledPlugins(TENANT_ID, [
      {
        pluginId: '@acme/release-pro',
        rbacPermissions: [
          { id: 'force-push', title: 'Force Push', defaultGrant: 'none' },
          { id: 'inspect', title: 'Inspect', defaultGrant: 'developer' },
        ],
      },
    ]);

    const user = await users.create({ userId: 'ws-u1', tenantId: TENANT_ID, email: 'ws@corp.test', status: 'active' });
    const customRole = await roles.createRole({
      tenantId: TENANT_ID,
      slug: 'ws-force',
      title: 'WS Force',
      scope: 'project',
      permissions: [PERMISSIONS.PROJECTS_READ, 'plugin:@acme/release-pro:access', 'plugin:@acme/release-pro:force-push'],
    });
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: 'proj-1',
      userId: user.userId,
      mode: 'explicit',
      updatedBy: 'usr-owner',
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: 'proj-1',
      userId: user.userId,
      roleId: customRole.roleId,
      originType: 'manual',
      grantedBy: 'usr-owner',
    });
    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog: rbacPluginCatalog,
    });

    // Spin up fake upstream WS server
    const upstreamHttp = createHttpServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => sock.send('hello'));
    await new Promise<void>((resolve) => { upstreamHttp.listen(0, '127.0.0.1', resolve); });
    const upstreamAddr = upstreamHttp.address() as { port: number };
    cleanups.push(async () => {
      upstreamWss.close();
      await new Promise<void>((resolve) => { upstreamHttp.close(() => { resolve(); }); });
    });

    const gatewayHttp = createHttpServer();
    const app = Fastify({ logger: false, serverFactory: (handler) => { gatewayHttp.on('request', handler); return gatewayHttp; } });
    const sess = await sessions.createSession({ userId: user.userId, tenantId: TENANT_ID, surface: 'cli', deviceCtx: {} });
    const { token } = await signUserAccessToken({ userId: user.userId, tenantId: TENANT_ID, familyId: sess.familyId, ttlSec: 900, surface: 'cli' }, { secret: JWT_SECRET });
    registerProjectWsRejectionCleanup(app);
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'user',
        source: 'cli-session',
        assurance: 'human-session',
        userId: user.userId,
        namespaceId: TENANT_ID,
        tier: 'free',
        permissions: [PERMISSIONS.PROJECTS_READ, 'plugin:@acme/release-pro:access', 'plugin:@acme/release-pro:force-push'],
      };
      request.userAuthContext = {
        type: 'user',
        source: 'bearer',
        userId: user.userId,
        tenantId: TENANT_ID,
        familyId: sess.familyId,
      };
      request.principal = {
        kind: 'human',
        userId: user.userId,
        tenantId: TENANT_ID,
        sessionFamilyId: sess.familyId,
        source: 'cli-session',
        assurance: 'human-session',
        isOwner: false,
      };
    });
    await registerProjectRoutes(
      app,
      [{ serviceId: 'rest', rewritePrefix: '/', healthCheck: '/health' }],
      { resolveProjectService: async () => ({ baseUrl: `http://127.0.0.1:${upstreamAddr.port}`, headers: {} }) },
      10_000,
      { authEnabled: true },
      gatewayHttp as Server,
      { pdp, internalSecret: INTERNAL_SECRET, eventBus, users, sessions, catalog: makeCatalog([{ pluginId: '@acme/release-pro', manifest: releaseProManifest }]) },
    );
    await app.ready();
    await new Promise<void>((resolve) => { gatewayHttp.listen(0, '127.0.0.1', resolve); });
    const gatewayAddr = gatewayHttp.address() as { port: number };
    cleanups.push(async () => {
      await app.close();
      await new Promise<void>((resolve) => { gatewayHttp.close(() => { resolve(); }); });
    });

    const wsUrl = `ws://127.0.0.1:${gatewayAddr.port}/api/v1/projects/proj-1/rest/ws/plugins/@acme/release-pro/force-stream`;
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
    await new Promise<void>((resolve, reject) => {
      ws.once('message', () => resolve());
      ws.once('error', reject);
    });

    // Revoke ONLY Tier-2 capability `force-push`, keeping Tier-1 plugin access!
    const revokeStart = Date.now();
    const closed = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
    });
    await roles.updateRole(TENANT_ID, customRole.roleId, {
      permissions: [PERMISSIONS.PROJECTS_READ, 'plugin:@acme/release-pro:access'],
    });
    pdp.clearCaches();
    await policyRevisions.bumpRevision(TENANT_ID);

    const closeCode = await Promise.race([
      closed,
      new Promise<number>((_, reject) => { setTimeout(() => reject(new Error('WS was not closed within 1s')), 1000); }),
    ]);
    expect(closeCode).toBe(1008);
    expect(Date.now() - revokeStart).toBeLessThanOrEqual(1000);

    // Subsequent upgrade attempt without Tier-2 capability gets HTTP 403 before upgrade!
    const deniedStatus = await new Promise<number>((resolve, reject) => {
      const ws2 = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
      ws2.once('unexpected-response', (_req, res) => {
        res.destroy();
        resolve(res.statusCode ?? 0);
      });
      ws2.once('open', () => reject(new Error('Expected 403 handshake denial')));
      ws2.once('error', () => undefined);
    });
    expect(deniedStatus).toBe(403);
  });

  // H8, T11, H9: execute fails closed on catalog error / unregistered handlerRef, and passes descriptor.caller
  it('H8/T11/H9: fails closed on missing manifest catalog or unregistered handlerRef and forwards descriptor.caller', async () => {
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    await policyRevisions.initializeForNewTenant(TENANT_ID);
  await roles.ensureBuiltInRoles(TENANT_ID);
    const owner = await users.create({ userId: 'u-exec', tenantId: TENANT_ID, email: 'exec@corp.test', status: 'active', isOwner: true });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      grantedBy: 'bootstrap',
    });
    const pdp = createPolicyPDP({ users, roles, roleBindings, projectMemberships, policyRevisions, pluginCatalog: rbacPluginCatalog });

    let throwCatalog = true;
    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'user',
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        userId: owner.userId,
        namespaceId: TENANT_ID,
        tier: 'enterprise',
        permissions: [WILDCARD_PERMISSION],
      };
      request.principal = {
        kind: 'human',
        userId: owner.userId,
        tenantId: TENANT_ID,
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        isOwner: true,
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: true,
      pdp,
      getManifests: () => {
        if (throwCatalog) {
          throw new Error('catalog offline');
        }
        return [{ pluginId: '@acme/release-pro', manifest: releaseProManifest }];
      },
    });
    await app.ready();
    cleanups.push(() => app.close().then(() => undefined));

    // H8: catalog throws -> 403 KB_AUTH_FORBIDDEN (never empty requiredPermissions!)
    const offlineRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: { pluginId: '@acme/release-pro', handlerRef: './dist/commands/inspect.js', projectId: 'proj-1', input: {} },
    });
    expect(offlineRes.statusCode).toBe(403);
    expect(offlineRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // T11: unregistered handlerRef -> 403 KB_AUTH_FORBIDDEN
    throwCatalog = false;
    const unregRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: { pluginId: '@acme/release-pro', handlerRef: './dist/commands/evil.js', projectId: 'proj-1', input: {} },
    });
    expect(unregRes.statusCode).toBe(403);
    expect(unregRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // H9: valid call dispatches descriptor containing caller & projectId
    const callSpy = vi.spyOn(globalDispatcher, 'call').mockResolvedValue({ ok: true });
    vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({ ok: true, hostId: 'host-1' });
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: { pluginId: '@acme/release-pro', handlerRef: './dist/commands/inspect.js', projectId: 'proj-1', input: {} },
    });
    expect(okRes.statusCode).toBe(200);
    const dispatched = callSpy.mock.calls[0]?.[4]?.[0] as { descriptor?: { projectId?: string; caller?: { userId?: string; projectId?: string } } };
    expect(dispatched.descriptor?.projectId).toBe('proj-1');
    expect(dispatched.descriptor?.caller?.userId).toBe(owner.userId);
    expect(dispatched.descriptor?.caller?.projectId).toBe('proj-1');
  });

  // H12: localSimulatePermissions: [] flows through middleware and forwarded headers as []
  it('H12: preserves explicit empty localSimulatePermissions [] through middleware and forwardedIdentityHeaders', async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    app.addHook(
      'onRequest',
      createAuthMiddleware(new InMemoryCache(), { secret: JWT_SECRET }, {
        authEnabled: false,
        internalSecret: INTERNAL_SECRET,
        localSimulatePermissions: [],
      }),
    );
    app.get('/api/v1/check', async (request) => {
      const forwarded = readForwardedIdentity(request.headers, INTERNAL_SECRET);
      return {
        authPerms: request.authContext?.permissions,
        forwardedPerms: forwarded.kind === 'identity' ? forwarded.auth.permissions : null,
      };
    });
    await app.ready();
    cleanups.push(() => app.close().then(() => undefined));

    const res = await app.inject({ method: 'GET', url: '/api/v1/check' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ authPerms: [], forwardedPerms: [] });
  });
});

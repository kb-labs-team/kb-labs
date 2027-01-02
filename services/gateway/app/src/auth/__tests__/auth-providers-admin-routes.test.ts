/**
 * Milestone 3 route & boundary tests (`S-506`):
 * - `GET/POST/PUT/DELETE /api/v1/admin/auth/providers` + `POST /test` + `GET/PUT /provisioning`
 * - Legacy bulk `PUT /api/v1/admin/auth/providers` removed (404)
 * - `POST /auth/invites/inspect` + `POST /auth/invites/start-sso` + ignored `?inviteToken=`
 * - `GET /auth/me` capabilities/owner/hasPassword/accountWarnings
 * - `GET /auth/providers` operationalState + autoRedirectProviderId
 * - `Referrer-Policy: no-referrer` on `/activate/*` vs `strict-origin-when-cross-origin` on `/`
 * - Fail-closed HTTP `503 KB_AUTH_CONFIG_SYNC_FAILED` and WS `503 Service Unavailable`
 */

import { generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import WebSocket from 'ws';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import {
  InMemoryCache,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  AccountResolver,
  ApiTokensStore,
  AUTH_TX_COOKIE_PATH,
  AuthConfigurationService,
  AuthProviderConfigsStore,
  AuthProviderInstancesStore,
  AuthSettingsStore,
  AuthTransactionStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  GatewayAuthError,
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
  RuntimeAuthConfigManager,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  createAuthSecretCipher,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createTenantResolver,
  createUserAuthService,
  signUserAccessToken,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import type { GatewayConfig } from '@kb-labs/gateway-contracts';
import { createAuthMiddleware } from '../middleware.js';
import { INVITE_TX_COOKIE_NAME } from '../oauth-routes.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from '../user-cookies.js';
import { createUserAuthMiddleware } from '../user-auth-middleware.js';
import { registerUserAuthRoutes } from '../user-routes.js';
import { createStudioStatic } from '../../studio/static.js';
import { attachGatewayWs } from '../../ws/gateway-ws.js';

const TENANT_ID = 'acme';
const HOST = `${TENANT_ID}.kblabs.ru`;
const JWT: JwtConfig = { secret: 'milestone3-route-test-jwt-secret-32-chars!!' };
const PUBLIC_ISSUER = 'https://idp.example.test/realms/acme';
const CALLBACK_BASE_URL = 'https://studio.example.test';
const VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');

function parseCookies(raw: string | string[] | undefined): Record<string, string> {
  const arr = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const map: Record<string, string> = {};
  for (const line of arr) {
    const first = line.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return map;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function startLocalOidcServer(): Promise<{
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const jwks = {
    keys: [{ ...jwk, kid: 'test-key-1', use: 'sig', alg: 'RS256' }],
  };
  const discovery = {
    issuer: PUBLIC_ISSUER,
    authorization_endpoint: `${PUBLIC_ISSUER}/protocol/openid-connect/auth`,
    token_endpoint: `${PUBLIC_ISSUER}/protocol/openid-connect/token`,
    jwks_uri: `${PUBLIC_ISSUER}/protocol/openid-connect/certs`,
    userinfo_endpoint: `${PUBLIC_ISSUER}/protocol/openid-connect/userinfo`,
  };
  const server = createHttpServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    res.setHeader('content-type', 'application/json');
    if (url?.endsWith('/.well-known/openid-configuration')) {
      res.writeHead(200);
      res.end(JSON.stringify(discovery));
      return;
    }
    if (url?.endsWith('/certs')) {
      res.writeHead(200);
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      resolve({
        server,
        baseUrl,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
});

async function buildStack(opts?: {
  autoRedirectSso?: boolean;
  ensureAuthConfigFresh?: (tenantId: string) => Promise<void>;
}) {
  const oidcServer = await startLocalOidcServer();
  cleanupFns.push(oidcServer.close);

  // Rewrite `https://idp.example.test/...` to the real local HTTP OIDC server so SSRF rules
  // validate the public HTTPS URL while the probe still hits real HTTP responses.
  const localOidcFetch: typeof globalThis.fetch = async (input, init) => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rewritten = raw.replace('https://idp.example.test', oidcServer.baseUrl);
    return globalThis.fetch(rewritten, init);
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
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
  const providerConfigs = new AuthProviderConfigsStore(docs);
  const providerInstances = new AuthProviderInstancesStore(docs);
  const settings = new AuthSettingsStore(docs);
  const userIdentities = new UserIdentitiesStore(docs);
  const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const securityAudit = new SecurityAuditStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const authTransactions = new AuthTransactionStore(kv);
  const rateLimiter = createRateLimiter(kv);
  const secretCipher = createAuthSecretCipher({ primaryKey: VAULT_KEY });

  await policyRevisions.initializeForNewTenant(TENANT_ID);
  await roles.ensureBuiltInRoles(TENANT_ID);

  if (opts?.autoRedirectSso) {
    await settings.upsert({
      tenantId: TENANT_ID,
      provisioning: { mode: 'invite-only' },
      autoRedirectSso: true,
      updatedBy: 'system',
    });
  }

  const declarativeProviders = {};

  const buildProviderDeps = (tenantId: string) => ({
    users,
    credentials,
    tenantId,
    bcryptCost: 4,
    callbackBaseUrl: CALLBACK_BASE_URL,
    fetch: localOidcFetch,
  });

  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    authProviderInstances: providerInstances,
    userIdentities,
    pluginCatalog,
    apiTokens,
    sessions,
  });

  const runtimeManager = new RuntimeAuthConfigManager({
    docs,
    providerConfigs,
    providerInstances,
    settings,
    policyRevisions,
    secretCipher,
    declarativeProviders,
    buildProviderDeps,
    pdp,
    audit: securityAudit,
  });

  const authConfigurationService = new AuthConfigurationService({
    docs,
    providerConfigs,
    providerInstances,
    settings,
    idpGroupMappings,
    users,
    credentials,
    userIdentities,
    policyRevisions,
    secretCipher,
    runtimeManager,
    declarativeProviders,
    buildProviderDeps,
    pdp,
    audit: securityAudit,
    testFetch: localOidcFetch,
  });

  await runtimeManager.ensureFresh(TENANT_ID);

  const getProviders = () =>
    runtimeManager.getSnapshot(TENANT_ID)?.registry ?? new ProviderRegistry();
  const getProvisioning = () => runtimeManager.getProvisioning(TENANT_ID);

  const passwordPolicy = createPasswordPolicy({
    minLength: 8,
    maxLength: 256,
    hibpEnabled: false,
  });

  const accountResolver = new AccountResolver({
    docs,
    users,
    userIdentities,
    authProviderInstances: providerInstances,
    roles,
    roleBindings,
    projectMemberships,
    idpGroupMappings,
    policyRevisions,
    invites,
    provisioning: getProvisioning(),
    getProvisioning,
    audit: securityAudit,
  });

  const userAuthService = createUserAuthService({
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    providers: getProviders(),
    getProviders,
    passwordPolicy,
    jwtConfig: JWT,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
    accountResolver,
  });

  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });

  const owner = await users.create({
    userId: 'u-owner',
    tenantId: TENANT_ID,
    email: 'owner@acme.test',
    status: 'active',
    isOwner: true,
  });
  await credentials.setCredential({
    userId: owner.userId,
    providerId: 'email-password',
    hash: 'fake-hash',
  });
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: owner.userId,
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'system',
    originRef: 'system:owner',
    grantedBy: 'system',
  });

  const orgAdmin = await users.create({
    userId: 'u-admin',
    tenantId: TENANT_ID,
    email: 'admin@acme.test',
    status: 'active',
  });
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: orgAdmin.userId,
    roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
    originType: 'manual',
    grantedBy: owner.userId,
  });

  const member = await users.create({
    userId: 'u-member',
    tenantId: TENANT_ID,
    email: 'member@acme.test',
    status: 'active',
  });
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: member.userId,
    roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    originType: 'manual',
    grantedBy: owner.userId,
  });

  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const ensureFreshFn =
    opts?.ensureAuthConfigFresh ?? (async (tid: string) => { await runtimeManager.ensureFresh(tid); });

  app.addHook(
    'onRequest',
    createAuthMiddleware(new InMemoryCache(), JWT, {
      authEnabled: true,
      userAuth: {
        users,
        sessions,
        apiTokens,
        pdp,
        tenantResolver,
        bootstrapTenantId: TENANT_ID,
        jwtConfig: JWT,
        getProvisioning,
        cookieSecure: false,
        providers: getProviders(),
        getProviders,
        ensureAuthConfigFresh: ensureFreshFn,
      },
    }),
  );

  registerUserAuthRoutes(app, {
    userAuthService,
    users,
    credentials,
    memberships,
    sessions,
    apiTokens,
    invites,
    authAudit,
    providers: getProviders(),
    getProviders,
    pdp,
    tenantResolver,
    bootstrapTenantId: TENANT_ID,
    cookieOpts: { cookieSecure: false },
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    inviteTtlMs: 3_600_000,
    jwtConfig: JWT,
    docs,
    kv,
    authTransactions,
    accountResolver,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    authProviderInstances: providerInstances,
    userIdentities,
    securityAudit,
    rateLimiter,
    authConfigurationService,
    getProvisioning,
    getAutoRedirectSso: () => runtimeManager.getSettings(TENANT_ID).autoRedirectSso,
  });

  await app.ready();
  cleanupFns.push(async () => {
    await app.close();
  });

  async function issueSession(userId: string, opts?: { stepUp?: boolean }) {
    const { familyId } = await sessions.createSession({
      userId,
      tenantId: TENANT_ID,
      deviceCtx: { userAgent: 'vitest', ip: '127.0.0.1' },
      surface: 'browser',
      ...(opts?.stepUp ? { ownerStepUpUntil: Date.now() + 10 * 60_000 } : {}),
    });
    const { token } = await signUserAccessToken(
      { userId, tenantId: TENANT_ID, familyId, surface: 'browser', ttlSec: 900 },
      JWT,
    );
    const csrf = 'csrf-token-value-123456';
    return {
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        cookie: cookieHeader({ [COOKIE_ACCESS]: token, [COOKIE_CSRF]: csrf }),
        'x-csrf-token': csrf,
      },
      familyId,
    };
  }

  return {
    app,
    docs,
    kv,
    users,
    credentials,
    invites,
    userIdentities,
    providerInstances,
    securityAudit,
    runtimeManager,
    authConfigurationService,
    owner,
    orgAdmin,
    member,
    issueSession,
    localOidcFetch,
  };
}

describe('Milestone 3 auth admin routes & contracts (S-506)', () => {
  it('enforces RBAC, step-up, full OIDC CRUD, optimistic locking, immutable issuer, and removes legacy bulk PUT', async () => {
    const stack = await buildStack();
    const memberAuth = await stack.issueSession(stack.member.userId);
    const adminAuth = await stack.issueSession(stack.orgAdmin.userId);
    const ownerNoStepUp = await stack.issueSession(stack.owner.userId, { stepUp: false });
    const ownerStepUp = await stack.issueSession(stack.owner.userId, { stepUp: true });

    // Member denied read (403)
    const memberGet = await stack.app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/providers',
      headers: memberAuth.headers,
    });
    expect(memberGet.statusCode, memberGet.body).toBe(403);

    // Org admin has read-only access (200) with vaultKeyConfigured + masked secrets
    const adminGet = await stack.app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/providers',
      headers: adminAuth.headers,
    });
    expect(adminGet.statusCode).toBe(200);
    const initialBody = adminGet.json() as {
      configRevision: number;
      canDisablePassword: boolean;
      providers: Array<Record<string, unknown>>;
    };
    expect(typeof initialBody.canDisablePassword).toBe('boolean');
    expect(typeof initialBody.configRevision).toBe('number');
    expect(Array.isArray(initialBody.providers)).toBe(true);

    // Org admin denied mutations
    const adminCreate = await stack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers',
      headers: adminAuth.headers,
      payload: {
        providerId: 'corp-oidc',
        displayName: 'Corp OIDC',
        expectedRevision: initialBody.configRevision,
        config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio' },
        secret: { action: 'set_encrypted', value: 'super-secret-value' },
      },
    });
    expect([403, 409]).toContain(adminCreate.statusCode);

    // Owner without fresh step-up rejected with 409 KB_AUTH_OWNER_PROTECTED { operation, reason: 'step_up_required' }
    const noStepUpCreate = await stack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers',
      headers: ownerNoStepUp.headers,
      payload: {
        providerId: 'corp-oidc',
        displayName: 'Corp OIDC',
        expectedRevision: initialBody.configRevision,
        config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio' },
        secret: { action: 'set_encrypted', value: 'super-secret-value' },
      },
    });
    expect(noStepUpCreate.statusCode).toBe(409);
    expect(noStepUpCreate.json().error.code).toBe('KB_AUTH_OWNER_PROTECTED');
    expect(noStepUpCreate.json().error.details).toMatchObject({
      reason: 'step_up_required',
    });

    // Legacy bulk PUT /api/v1/admin/auth/providers is deleted (404)
    const legacyBulkPut = await stack.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/auth/providers',
      headers: ownerStepUp.headers,
      payload: { providers: [] },
    });
    expect(legacyBulkPut.statusCode).toBe(404);

    // Owner with step-up creates OIDC provider (201)
    const secretVal = 'super-secret-oidc-value-never-echoed';
    const createRes = await stack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers',
      headers: ownerStepUp.headers,
      payload: {
        providerId: 'corp-oidc',
        displayName: 'Corp OIDC',
        preset: 'keycloak',
        expectedRevision: initialBody.configRevision,
        config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio' },
        secret: { action: 'set_encrypted', value: secretVal },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdText = createRes.body;
    expect(createdText).not.toContain(secretVal);
    const createdBody = createRes.json() as {
      configRevision: number;
      provider: { id: string; secretSource?: string; clientSecretConfigured?: boolean };
    };
    expect(createdBody.provider.id).toBe('corp-oidc');
    expect(createdBody.configRevision).toBeGreaterThan(initialBody.configRevision);

    // Stale expectedRevision rejected with 409 KB_AUTH_CONFIG_CONFLICT
    const staleUpdate = await stack.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/auth/providers/corp-oidc',
      headers: ownerStepUp.headers,
      payload: {
        expectedRevision: initialBody.configRevision,
        displayName: 'Stale Rename',
      },
    });
    expect(staleUpdate.statusCode, staleUpdate.body).toBe(409);
    expect(staleUpdate.json().error.code, staleUpdate.body).toBe('KB_AUTH_CONFIG_CONFLICT');

    // Mutating immutable issuer is rejected (400/403/409)
    const issuerMutate = await stack.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/auth/providers/corp-oidc',
      headers: ownerStepUp.headers,
      payload: {
        expectedRevision: createdBody.configRevision,
        config: { issuer: 'https://other-idp.example.test/realms/other', clientId: 'kb-studio' },
      },
    });
    expect([400, 403, 409]).toContain(issuerMutate.statusCode);

    // Valid update (200)
    const updateRes = await stack.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/auth/providers/corp-oidc',
      headers: ownerStepUp.headers,
      payload: {
        expectedRevision: createdBody.configRevision,
        displayName: 'Corporate Keycloak',
      },
    });
    expect(updateRes.statusCode).toBe(200);
    const updatedBody = updateRes.json() as {
      configRevision: number;
      provider: { displayName: string };
    };
    expect(updatedBody.provider.displayName).toBe('Corporate Keycloak');

    // Provisioning GET / PUT
    const provGet = await stack.app.inject({
      method: 'GET',
      url: '/api/v1/admin/auth/provisioning',
      headers: adminAuth.headers,
    });
    expect(provGet.statusCode).toBe(200);
    const provUpdate = await stack.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/auth/provisioning',
      headers: ownerStepUp.headers,
      payload: {
        expectedRevision: updatedBody.configRevision,
        provisioning: { mode: 'jit', allowedDomains: ['acme.test'] },
        autoRedirectSso: false,
      },
    });
    expect(provUpdate.statusCode).toBe(200);
    const provAfter = provUpdate.json() as {
      configRevision: number;
      settings: { provisioning: { mode: string }; autoRedirectSso: boolean };
    };
    expect(provAfter.settings.provisioning.mode).toBe('jit');
    expect(provAfter.settings.autoRedirectSso).toBe(false);

    // Delete provider (200)
    const delRes = await stack.app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/auth/providers/corp-oidc?expectedRevision=${provAfter.configRevision}`,
      headers: ownerStepUp.headers,
    });
    expect(delRes.statusCode, delRes.body).toBe(200);
    expect(delRes.json().ok).toBe(true);
  });

  it('probes draft OIDC provider via POST /test and enforces 10/min rate limit', async () => {
    const stack = await buildStack();
    const ownerStepUp = await stack.issueSession(stack.owner.userId, { stepUp: true });
    const ownerNoStepUp = await stack.issueSession(stack.owner.userId, { stepUp: false });

    const denied = await stack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers/test',
      headers: ownerNoStepUp.headers,
      payload: {
        config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio' },
      },
    });
    expect(denied.statusCode).toBe(409);

    for (let i = 0; i < 10; i++) {
      const res = await stack.app.inject({
        method: 'POST',
        url: '/api/v1/admin/auth/providers/test',
        headers: ownerStepUp.headers,
        payload: {
          config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio', tokenAuthMethod: 'none', pkce: true },
        },
      });
      expect(res.statusCode, res.body).toBe(200);
      if (i === 0) {
        const body = res.json() as {
          ok: boolean;
          data: {
            ok: boolean;
            checks: Array<{ id: string; ok?: boolean; status?: string }>;
          };
        };
        expect(body.ok).toBe(true);
        expect(body.data.ok).toBe(true);
        expect(body.data.checks.some((c) => c.id === 'discovery')).toBe(true);
        expect(body.data.checks.some((c) => c.id === 'jwks')).toBe(true);
      }
    }

    const limited = await stack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers/test',
      headers: ownerStepUp.headers,
      payload: {
        config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio', tokenAuthMethod: 'none', pkce: true },
      },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('KB_RUNTIME_RATE_LIMITED');

    // Fresh stack: failing probe (`data.ok === false`) stays wrapped in `{ ok: true, data }` so ux-boundary preserves checklist
    const failStack = await buildStack();
    const failOwner = await failStack.issueSession(failStack.owner.userId, { stepUp: true });
    const failProbe = await failStack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers/test',
      headers: failOwner.headers,
      payload: {
        config: {
          issuer: 'https://169.254.169.254/latest',
          clientId: 'kb-studio',
          tokenAuthMethod: 'none',
          pkce: true,
        },
      },
    });
    expect(failProbe.statusCode).toBe(200);
    expect(failProbe.json()).toMatchObject({
      ok: true,
      data: {
        ok: false,
      },
    });
    expect(Array.isArray(failProbe.json().data.checks)).toBe(true);
  });

  it('handles invite inspect, start-sso cookie, wrong-provider denial audit, and ignores legacy ?inviteToken=', async () => {
    const stack = await buildStack();
    const ownerStepUp = await stack.issueSession(stack.owner.userId, { stepUp: true });
    const rev = (await stack.authConfigurationService.listAdminProviders(TENANT_ID)).configRevision;

    await stack.app.inject({
      method: 'POST',
      url: '/api/v1/admin/auth/providers',
      headers: ownerStepUp.headers,
      payload: {
        providerId: 'corp-oidc',
        displayName: 'Corp OIDC',
        expectedRevision: rev,
        config: { issuer: PUBLIC_ISSUER, clientId: 'kb-studio' },
        secret: { action: 'set_encrypted', value: 'oidc-secret' },
      },
    });

    const createdInst = await stack.providerInstances.getByProviderId(TENANT_ID, 'corp-oidc');
    expect(createdInst).toBeTruthy();

    const ssoInvite = await stack.invites.createInvite({
      email: 'sso-user@acme.test',
      tenantId: TENANT_ID,
      authMode: 'sso-only',
      allowedProviderNamespaces: [createdInst!.providerNamespaceId],
      createdBy: stack.owner.userId,
      ttlMs: 3_600_000,
    });

    // Valid inspect
    const inspectOk = await stack.app.inject({
      method: 'POST',
      url: '/auth/invites/inspect',
      headers: { host: HOST },
      payload: { token: ssoInvite.activationToken },
    });
    expect(inspectOk.statusCode).toBe(200);
    expect(inspectOk.json()).toMatchObject({
      valid: true,
      emailHint: 'sso-user@acme.test',
      authMode: 'sso-only',
    });

    // Invalid inspect -> 422
    const inspectBad = await stack.app.inject({
      method: 'POST',
      url: '/auth/invites/inspect',
      headers: { host: HOST },
      payload: { token: 'nonexistent-token-xyz' },
    });
    expect(inspectBad.statusCode).toBe(422);
    expect(inspectBad.json().error.code).toBe('KB_AUTH_INVALID_INVITE');

    // Valid start-sso sets HttpOnly kb_invite_tx cookie scoped to AUTH_TX_COOKIE_PATH
    const startSsoOk = await stack.app.inject({
      method: 'POST',
      url: '/auth/invites/start-sso',
      headers: { host: HOST },
      payload: { token: ssoInvite.activationToken, providerId: 'corp-oidc' },
    });
    expect(startSsoOk.statusCode).toBe(200);
    expect(startSsoOk.json()).toEqual({
      redirectUrl: '/api/auth/oauth/corp-oidc/start',
    });
    const setCookieHeader = String(startSsoOk.headers['set-cookie'] ?? '');
    expect(setCookieHeader).toContain(`${INVITE_TX_COOKIE_NAME}=`);
    expect(setCookieHeader).toContain(`Path=${AUTH_TX_COOKIE_PATH}`);
    expect(setCookieHeader.toLowerCase()).toContain('httponly');

    // Disallowed provider -> 422 + denial audit event
    const startSsoBad = await stack.app.inject({
      method: 'POST',
      url: '/auth/invites/start-sso',
      headers: { host: HOST },
      payload: { token: ssoInvite.activationToken, providerId: 'unknown-provider' },
    });
    expect(startSsoBad.statusCode).toBe(422);
    const audits = await stack.securityAudit.listByTenant(TENANT_ID);
    expect(audits.some((e) => e.action === 'auth.invite.provider_not_allowed' && e.outcome === 'deny')).toBe(
      true,
    );

    // Legacy ?inviteToken= query parameter is ignored on GET /auth/oauth/:id/start
    const legacyStart = await stack.app.inject({
      method: 'GET',
      url: `/auth/oauth/corp-oidc/start?inviteToken=${encodeURIComponent(ssoInvite.activationToken)}`,
      headers: { host: HOST },
    });
    expect(legacyStart.statusCode).toBe(302);
    const legacyTxState = new URL(String(legacyStart.headers.location)).searchParams.get('state')!;
    const tx = await stack.kv.get<Record<string, unknown>>(`auth:tx:${legacyTxState}`);
    if (tx) {
      expect(tx.inviteToken).toBeUndefined();
      expect(tx.__inviteToken).toBeUndefined();
    }
  });

  it('exposes owner/stepUp/hasPassword/accountWarnings/capabilities on GET /auth/me and operationalState on GET /auth/providers', async () => {
    const stack = await buildStack({ autoRedirectSso: true });
    await stack.credentials.setCredential({
      userId: stack.owner.userId,
      providerId: 'email-password',
      hash: 'fake-hash',
    });
    await stack.userIdentities.create({
      tenantId: TENANT_ID,
      userId: stack.owner.userId,
      providerNamespaceId: 'ns-ext-1',
      externalId: 'sub-1',
      externalEmail: stack.owner.email,
      emailVerified: true,
      conflictStatus: 'email_collision',
    });

    const ownerAuth = await stack.issueSession(stack.owner.userId, { stepUp: true });
    const meRes = await stack.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: ownerAuth.headers,
    });
    expect(meRes.statusCode).toBe(200);
    const me = meRes.json() as {
      isOwner: boolean;
      ownerStepUpUntil: number | null;
      hasPassword: boolean;
      accountWarnings: Array<{ code: string }>;
      capabilities: {
        viewAuthProviders: boolean;
        manageAuthProviders: boolean;
        manageIdpMappings: boolean;
      };
    };
    expect(me.isOwner).toBe(true);
    expect(typeof me.ownerStepUpUntil).toBe('number');
    expect(me.hasPassword).toBe(true);
    expect(me.accountWarnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'email_collision' })]),
    );
    expect(me.capabilities).toMatchObject({
      viewAuthProviders: true,
      manageAuthProviders: true,
      manageIdpMappings: true,
    });

    const providersRes = await stack.app.inject({
      method: 'GET',
      url: '/auth/providers',
      headers: { host: HOST },
    });
    expect(providersRes.statusCode).toBe(200);
    const providersBody = providersRes.json() as {
      providers: Array<{ id: string; operationalState: string }>;
      autoRedirectProviderId?: string;
    };
    expect(providersBody.providers.length).toBeGreaterThan(0);
    expect(providersBody.providers[0]?.operationalState).toBe('operational');
    expect(providersBody.autoRedirectProviderId).toBeUndefined();
  });

  it('sets Referrer-Policy: no-referrer on /activate/* and strict-origin-when-cross-origin on /', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-studio-static-'));
    cleanupFns.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>Studio</body></html>');

    const gatewayConfig = {
      port: 4000,
      host: '127.0.0.1',
      upstreams: {
        rest: { prefix: '/api/v1', url: 'http://127.0.0.1:5050' },
      },
      studio: { enabled: true, dir },
    } as unknown as GatewayConfig;

    const studioStatic = await createStudioStatic(gatewayConfig);
    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (req, reply) => studioStatic.onRequest(req, reply));
    await app.ready();
    cleanupFns.push(async () => {
      await app.close();
    });

    const activateRes = await app.inject({ method: 'GET', url: '/activate/tok-123' });
    expect(activateRes.statusCode).toBe(200);
    expect(activateRes.headers['referrer-policy']).toBe('no-referrer');

    const rootRes = await app.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });

  it('fails closed with 503 KB_AUTH_CONFIG_SYNC_FAILED on HTTP and 503 Service Unavailable on WS upgrade', async () => {
    const stack = await buildStack({
      ensureAuthConfigFresh: async () => {
        throw new GatewayAuthError(
          'KB_AUTH_CONFIG_SYNC_FAILED',
          'Replica auth configuration sync failed.',
        );
      },
    });

    const httpRes = await stack.app.inject({
      method: 'GET',
      url: '/auth/providers',
      headers: { host: HOST },
    });
    expect(httpRes.statusCode).toBe(503);
    expect(httpRes.json().error.code).toBe('KB_AUTH_CONFIG_SYNC_FAILED');

    const server = createHttpServer();
    attachGatewayWs(
      server,
      new InMemoryCache(),
      JWT,
      new NoOpLogger(),
      undefined,
      [],
      undefined,
      {
        authEnabled: true,
        userAuth: {
          users: stack.users,
          sessions: new SessionsStore(stack.docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 }),
          apiTokens: new ApiTokensStore(stack.docs),
          pdp: createPolicyPDP({
            users: stack.users,
            roles: new RolesStore(stack.docs),
            roleBindings: new RoleBindingsStore(stack.docs, {
              policyRevisions: new PolicyRevisionsStore(stack.docs),
            }),
            projectMemberships: new ProjectMembershipsStore(stack.docs, {
              policyRevisions: new PolicyRevisionsStore(stack.docs),
            }),
            policyRevisions: new PolicyRevisionsStore(stack.docs),
          }),
          tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
          bootstrapTenantId: TENANT_ID,
          providers: new ProviderRegistry(),
          ensureAuthConfigFresh: async () => {
            throw new GatewayAuthError(
              'KB_AUTH_CONFIG_SYNC_FAILED',
              'Replica auth configuration sync failed.',
            );
          },
        },
      },
    );
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    );

    const port = (server.address() as { port: number }).port;
    const statusCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events`);
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('Expected WS upgrade to fail closed with 503'));
      });
      ws.on('error', () => {
        // Handled by unexpected-response
      });
    });
    expect(statusCode).toBe(503);
  });
});

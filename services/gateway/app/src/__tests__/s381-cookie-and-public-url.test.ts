import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import bcrypt from 'bcryptjs';
import { InMemoryCache, createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { AuthConfigSchema, GatewayConfigSchema, type GatewayConfig } from '@kb-labs/gateway-contracts';
import {
  ApiTokensStore,
  CredentialsStore,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RolesStore,
  RoleBindingsStore,
  SessionsStore,
  UsersStore,
  createPasswordPolicy,
  createPolicyPDP,
  createTenantResolver,
  createUserAuthService,
  loadIdentityProviders,
} from '@kb-labs/gateway-auth';
import { createServer, resolvePublicUrl } from '../server.js';
import { setSessionCookies } from '../auth/user-cookies.js';
import { createUserAuthMiddleware } from '../auth/user-auth-middleware.js';
import { resolveAuthBaseOrigin } from '../auth/tokens.js';
import { resolveAuthRuntimeConfig, resolveBootstrapGatewayUrl } from '../bootstrap.js';
import { registerUserAuthRoutes } from '../auth/user-routes.js';
import { PlatformAuditStore } from '@kb-labs/core-platform';

const JWT = { secret: 'test-secret-at-least-32-chars-long!' };

describe('S-381.8 cookieSecure default and gatewayUrl alignment', () => {
  const originalPublicUrl = process.env.GATEWAY_PUBLIC_URL;
  let root: string;
  let studioDir: string;
  const apps: FastifyInstance[] = [];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gw-s381-8-'));
    studioDir = join(root, 'dist');
    mkdirSync(studioDir, { recursive: true });
    writeFileSync(join(studioDir, 'index.html'), '<!doctype html><html><body>Studio</body></html>');
  });

  afterEach(() => {
    if (originalPublicUrl === undefined) {
      delete process.env.GATEWAY_PUBLIC_URL;
    } else {
      process.env.GATEWAY_PUBLIC_URL = originalPublicUrl;
    }
  });

  afterAll(async () => {
    await Promise.all(apps.map((a) => a.close()));
    rmSync(root, { recursive: true, force: true });
  });

  // case: S-381.8
  it('keeps cookieSecure: true as the strict schema and runtime default', () => {
    const parsed = GatewayConfigSchema.parse({ auth: {} });
    expect(parsed.auth?.cookieSecure).toBe(true);
    expect(resolveAuthRuntimeConfig(parsed.auth, {} as NodeJS.ProcessEnv).cookieSecure).toBe(true);
  });

  it('allows explicit cookieSecure: false for local plain-HTTP installs', () => {
    const parsed = GatewayConfigSchema.parse({
      access: { mode: 'secured' },
      auth: { cookieSecure: false },
    });
    expect(parsed.auth?.cookieSecure).toBe(false);
    expect(resolveAuthRuntimeConfig(parsed.auth, {} as NodeJS.ProcessEnv).cookieSecure).toBe(false);
  });

  it('resolvePublicUrl prefers GATEWAY_PUBLIC_URL, then configured gatewayUrl, then localhost fallback', () => {
    delete process.env.GATEWAY_PUBLIC_URL;
    expect(resolvePublicUrl(4000, 'http://127.0.0.1:4000')).toBe('http://127.0.0.1:4000');
    expect(resolvePublicUrl(4000)).toBe('http://localhost:4000');

    process.env.GATEWAY_PUBLIC_URL = 'https://kb.example.com';
    expect(resolvePublicUrl(4000, 'http://127.0.0.1:4000')).toBe('https://kb.example.com');
  });

  it('resolveBootstrapGatewayUrl infers 127.0.0.1 only for plain-HTTP loopback installs, never for secured HTTPS/proxied deployments', () => {
    // Explicit installed receipt URL always wins.
    expect(
      resolveBootstrapGatewayUrl({
        installedGatewayUrl: 'http://localhost:4555',
        bindHost: '0.0.0.0',
        listenPort: 4000,
        authEnabled: true,
        cookieSecure: true,
      }),
    ).toBe('http://localhost:4555');

    // Plain-HTTP local loopback installs (no auth or cookieSecure: false) infer 127.0.0.1.
    expect(
      resolveBootstrapGatewayUrl({
        installedGatewayUrl: undefined,
        bindHost: '127.0.0.1',
        listenPort: 4000,
        authEnabled: false,
        cookieSecure: true,
      }),
    ).toBe('http://127.0.0.1:4000');

    expect(
      resolveBootstrapGatewayUrl({
        installedGatewayUrl: undefined,
        bindHost: '127.0.0.1',
        listenPort: 4000,
        authEnabled: true,
        cookieSecure: false,
      }),
    ).toBe('http://127.0.0.1:4000');

    // Secured 0.0.0.0 deployment without receipt/GATEWAY_PUBLIC_URL keeps request-host + https://.
    expect(
      resolveBootstrapGatewayUrl({
        installedGatewayUrl: undefined,
        bindHost: '0.0.0.0',
        listenPort: 4000,
        authEnabled: true,
        cookieSecure: true,
      }),
    ).toBeUndefined();

    // TLS-proxied loopback gateway (authEnabled + cookieSecure: true) keeps request-host + https://.
    const proxiedFallback = resolveBootstrapGatewayUrl({
      installedGatewayUrl: undefined,
      bindHost: '127.0.0.1',
      listenPort: 4000,
      authEnabled: true,
      cookieSecure: true,
    });
    expect(proxiedFallback).toBeUndefined();

    // When publicUrl is undefined on a secured deployment, auth links keep request Host + https://.
    expect(
      resolveAuthBaseOrigin(
        { headers: { host: 'app.example.com' } } as Parameters<typeof resolveAuthBaseOrigin>[0],
        true,
        proxiedFallback,
      ),
    ).toBe('https://app.example.com');
  });

  it('uses configured publicUrl for auth links and Origin verification behind a host-rewriting proxy', async () => {
    const publicUrl = 'https://kb.example.com';
    const upstreamHost = 'internal-gateway:4000';
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5000 });
    const invites = new InvitesStore(docs);
    const apiTokens = new ApiTokensStore(docs);
    const passwordResets = new PasswordResetStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
    const authAudit = new PlatformAuditStore(docs);
    const tenantId = 'proxy-tenant';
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

    const admin = await users.create({
      userId: 'proxy-admin',
      tenantId,
      email: 'admin@proxy.test',
      displayName: 'Admin',
      status: 'active',
      isOwner: true,
    });
    const targetUser = await users.create({
      userId: 'proxy-user',
      tenantId,
      email: 'user@proxy.test',
      displayName: 'User',
      status: 'active',
    });
    await memberships.addMembership({ userId: admin.userId, tenantId, groupId: 'tenant-admin' });
    const secretInput = 'ProxyFixturePass!1';
    const hash = await bcrypt.hash(secretInput, 4);
    await credentials.setCredential({ userId: admin.userId, providerId: 'email-password', hash });

    const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });
    const app = Fastify({ logger: false, trustProxy: true });
    await app.register(fastifyCookie);
    app.addHook(
      'onRequest',
      createUserAuthMiddleware({
        users,
        sessions,
        apiTokens,
        pdp,
        tenantResolver,
        jwtConfig: JWT,
        cookieSecure: true,
        publicUrl,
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
      cookieOpts: { cookieSecure: true },
      publicUrl,
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      inviteTtlMs: 3600_000,
      jwtConfig: JWT,
    });
    await app.ready();
    apps.push(app);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { host: upstreamHost, 'x-forwarded-proto': 'https' },
      payload: { email: 'admin@proxy.test', password: secretInput },
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookies = loginRes.headers['set-cookie'];
    const list = Array.isArray(setCookies) ? setCookies : [String(setCookies)];
    const cookieHeader = list.map((c) => c.split(';')[0]).join('; ');
    const csrfToken =
      list
        .map((c) => c.split(';')[0] ?? '')
        .find((kv) => kv.startsWith('kb_csrf='))
        ?.slice('kb_csrf='.length) ?? '';

    // Legitimate proxied mutation with rewritten upstream Host succeeds and uses publicUrl.
    const inviteRes = await app.inject({
      method: 'POST',
      url: '/auth/invites',
      headers: {
        host: upstreamHost,
        origin: publicUrl,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
      payload: { email: 'invited@proxy.test', role: 'member', authMode: 'password' },
    });
    expect(inviteRes.statusCode, inviteRes.body).toBe(201);
    expect(inviteRes.json().activationUrl.startsWith(`${publicUrl}/activate/`)).toBe(true);
    expect(inviteRes.json().activationUrl).not.toContain(upstreamHost);

    const resetRes = await app.inject({
      method: 'POST',
      url: `/auth/users/${targetUser.userId}/password-reset-link`,
      headers: {
        host: upstreamHost,
        origin: publicUrl,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
    });
    expect(resetRes.statusCode, resetRes.body).toBe(201);
    expect(resetRes.json().resetUrl.startsWith(`${publicUrl}/reset-password/`)).toBe(true);
    expect(resetRes.json().resetUrl).not.toContain(upstreamHost);

    // Foreign Origin must still fail 403.
    const evilOriginRes = await app.inject({
      method: 'POST',
      url: '/auth/invites',
      headers: {
        host: upstreamHost,
        origin: 'https://evil.example.com',
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
      payload: { email: 'blocked1@proxy.test', role: 'member' },
    });
    expect(evilOriginRes.statusCode).toBe(403);

    // Cross-site Sec-Fetch-Site must still fail 403 even with matching publicUrl Origin.
    const crossSiteRes = await app.inject({
      method: 'POST',
      url: '/auth/invites',
      headers: {
        host: upstreamHost,
        origin: publicUrl,
        'sec-fetch-site': 'cross-site',
        'x-forwarded-proto': 'https',
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
      payload: { email: 'blocked2@proxy.test', role: 'member' },
    });
    expect(crossSiteRes.statusCode).toBe(403);

    // Missing CSRF token must still fail 403 even with matching publicUrl Origin.
    const missingCsrfRes = await app.inject({
      method: 'POST',
      url: '/auth/invites',
      headers: {
        host: upstreamHost,
        origin: publicUrl,
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        cookie: cookieHeader,
      },
      payload: { email: 'blocked3@proxy.test', role: 'member' },
    });
    expect(missingCsrfRes.statusCode).toBe(403);
  });

  it('emits non-Secure session cookies when cookieSecure=false and Secure cookies when cookieSecure=true', async () => {
    for (const cookieSecure of [false, true]) {
      const app = Fastify({ logger: false, trustProxy: true });
      await app.register(fastifyCookie);
      app.post('/set', async (_req, reply) => {
        setSessionCookies(
          reply,
          {
            accessToken: 'access-token',
            accessTtlSec: 60,
            refreshToken: 'refresh-token',
            refreshTtlSec: 120,
            csrfToken: 'csrf-token',
          },
          { cookieSecure },
        );
        return reply.send({ ok: true });
      });
      await app.ready();
      apps.push(app);

      const res = await app.inject({ method: 'POST', url: '/set' });
      expect(res.statusCode).toBe(200);
      const setCookies = res.headers['set-cookie'];
      const list = Array.isArray(setCookies) ? setCookies : [String(setCookies)];
      expect(list.length).toBe(3);
      for (const header of list) {
        if (cookieSecure) {
          expect(header).toMatch(/;\s*Secure\b/i);
        } else {
          expect(header).not.toMatch(/;\s*Secure\b/i);
        }
      }
    }
  });

  it('aligns /health studio.url with installed gatewayUrl for loopback HTTP and HTTPS', async () => {
    delete process.env.GATEWAY_PUBLIC_URL;
    const transport = mockServiceTransport({
      call: async () => ({ ok: true, statusCode: 200, payload: null }),
      stream: async () => {
        throw new Error('not used');
      },
    });
    const config: GatewayConfig = {
      port: 4000,
      upstreams: {},
      staticTokens: {},
      auth: AuthConfigSchema.parse({ enabled: true, cookieSecure: false }),
      studio: { enabled: true, dir: studioDir },
    };

    const localApp = await createServer(
      config,
      new InMemoryCache(),
      new NoOpLogger(),
      JWT,
      undefined,
      transport,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { installationId: 'local-install', gatewayUrl: 'http://127.0.0.1:4000' },
    );
    apps.push(localApp);

    const localHealth = await localApp.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'localhost:4000' },
    });
    expect(localHealth.statusCode).toBe(200);
    expect(localHealth.json().data.studio?.url).toBe('http://127.0.0.1:4000/');

    const httpsApp = await createServer(
      { ...config, auth: AuthConfigSchema.parse({ enabled: true }) },
      new InMemoryCache(),
      new NoOpLogger(),
      JWT,
      undefined,
      transport,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { installationId: 'prod-install', gatewayUrl: 'https://kb.example.com' },
    );
    apps.push(httpsApp);

    const httpsHealth = await httpsApp.inject({
      method: 'GET',
      url: '/health',
      headers: { host: '127.0.0.1:4000' },
    });
    expect(httpsHealth.statusCode).toBe(200);
    expect(httpsHealth.json().data.studio?.url).toBe('https://kb.example.com/');
  });

  it('emits http:// invite URLs and non-Secure cookies for cookieSecure=false, https:// and Secure for cookieSecure=true', async () => {
    for (const scenario of [
      { cookieSecure: false, host: '127.0.0.1:4000', wantScheme: 'http://' },
      { cookieSecure: true, host: 'kb.example.com', wantScheme: 'https://' },
    ]) {
      const docs = createInMemoryDocumentDatabase();
      const users = new UsersStore(docs);
      const credentials = new CredentialsStore(docs);
      const memberships = new MembershipsStore(docs);
      const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5000 });
      const invites = new InvitesStore(docs);
      const apiTokens = new ApiTokensStore(docs);
      const passwordResets = new PasswordResetStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      const roles = new RolesStore(docs, { policyRevisions });
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
      const authAudit = new PlatformAuditStore(docs);
      const tenantId = 'test-tenant';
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

      const admin = await users.create({
        userId: 'admin-1',
        tenantId,
        email: 'admin@example.test',
        displayName: 'Admin',
        status: 'active',
        isOwner: true,
      });
      await memberships.addMembership({ userId: admin.userId, tenantId, groupId: 'tenant-admin' });
      const passwordProvider = providers.get('email-password');
      expect(passwordProvider).toBeDefined();
      const password = 'TestFixturePassword!1';
      const passwordHash = await bcrypt.hash(password, 4);
      await credentials.setCredential({ userId: admin.userId, providerId: 'email-password', hash: passwordHash });

      const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });
      const app = Fastify({ logger: false, trustProxy: true });
      await app.register(fastifyCookie);
      app.addHook(
        'onRequest',
        createUserAuthMiddleware({
          users,
          sessions,
          apiTokens,
          pdp,
          tenantResolver,
          jwtConfig: JWT,
          cookieSecure: scenario.cookieSecure,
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
        cookieOpts: { cookieSecure: scenario.cookieSecure },
        accessTtlSec: 900,
        refreshTtlSec: 3600,
        inviteTtlMs: 3600_000,
        jwtConfig: JWT,
      });
      await app.ready();
      apps.push(app);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { host: scenario.host },
        payload: { email: 'admin@example.test', password },
      });
      expect(loginRes.statusCode).toBe(200);
      const setCookies = loginRes.headers['set-cookie'];
      const list = Array.isArray(setCookies) ? setCookies : [String(setCookies)];
      expect(list.length).toBe(3);
      for (const header of list) {
        if (scenario.cookieSecure) {
          expect(header).toMatch(/;\s*Secure\b/i);
        } else {
          expect(header).not.toMatch(/;\s*Secure\b/i);
        }
      }
      const cookieHeader = list.map((c) => c.split(';')[0]).join('; ');
      const csrfToken =
        list
          .map((c) => c.split(';')[0] ?? '')
          .find((kv) => kv.startsWith('kb_csrf='))
          ?.slice('kb_csrf='.length) ?? '';

      const inviteRes = await app.inject({
        method: 'POST',
        url: '/auth/invites',
        headers: {
          host: scenario.host,
          origin: `${scenario.wantScheme}${scenario.host}`,
          'x-forwarded-proto': scenario.cookieSecure ? 'https' : 'http',
          cookie: cookieHeader,
          'x-csrf-token': csrfToken,
        },
        payload: { email: 'newuser@example.test', role: 'member', authMode: 'password' },
      });
      expect(inviteRes.statusCode, `${scenario.host}: ${inviteRes.body}`).toBe(201);
      const activationUrl: string = inviteRes.json().activationUrl;
      expect(activationUrl.startsWith(`${scenario.wantScheme}${scenario.host}/activate/`)).toBe(true);
    }
  });
});

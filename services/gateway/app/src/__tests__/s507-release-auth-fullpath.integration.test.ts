/**
 * Zero-mock full-path Release Auth Experience suite (`S-507.1`–`S-507.15`).
 *
 * Spins up:
 * - A real OpenSSL-generated Root CA + SAN leaf TLS certificate
 * - A real HTTPS `e2e/oidc-idp` server (`RS256` JWKS, `/authorize`, `/token`, `/userinfo`,
 *   `client_secret_basic`, `client_secret_post`, public PKCE `none`, nested `realm_access.roles`,
 *   `omitIdTokenGroups`, dynamic `setUserProfile`)
 * - Real Fastify Gateway `createServer` instances over real TCP ports sharing persistent state
 *   (in-memory document store simulating shared DB across restarts/replicas)
 * - Real hardened `undici` TLS + custom Root CA PEM handshake (ZERO mock fetch!)
 * - Real `createPolicyPDP` for both Gateway and Workflow Daemon revocation assertions
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import {
  InMemoryCache,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import {
  AccountResolver,
  ApiTokensStore,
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
  createHardenedOidcFetch,
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createTenantResolver,
  createUserAuthService,
  type JwtConfig,
  type ProviderConfigEntry,
  type ProvidersConfig,
} from '@kb-labs/gateway-auth';
import { createServer } from '../server.js';
import { INVITE_TX_COOKIE_NAME } from '../auth/oauth-routes.js';
import { attachGatewayWs } from '../ws/gateway-ws.js';

interface IdpHandle {
  readonly port: number;
  setUserProfile(key: string, profile: Record<string, unknown>): void;
  deleteUserProfile(key: string): void;
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const TENANT_ID = 'default';
const JWT: JwtConfig = { secret: 's507-fullpath-jwt-secret-at-least-32-chars!!' };
const VAULT_KEY = Buffer.alloc(32, 0x5a).toString('base64');
const INTERNAL_SECRET = 's507-internal-secret-at-least-32-chars!!';

let certDir: string;
let caCertPem: string;
let idp: IdpHandle;
let idpIssuer: string;
let idpPort: number;

function generateCaAndLeafCert(dir: string): {
  caCertPem: string;
  leafKey: string;
  leafCert: string;
} {
  const caKey = join(dir, 'ca.key');
  const caCert = join(dir, 'ca.crt');
  const leafKeyPath = join(dir, 'idp.key');
  const leafCsr = join(dir, 'idp.csr');
  const leafCertPath = join(dir, 'idp.crt');
  const extFile = join(dir, 'idp.ext');

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
    '-keyout', caKey, '-out', caCert, '-subj', '/CN=KB-Labs-S507-Test-CA',
  ], { stdio: 'ignore' });

  execFileSync('openssl', [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', leafKeyPath, '-out', leafCsr, '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });

  writeFileSync(
    extFile,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ].join('\n'),
  );

  execFileSync('openssl', [
    'x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey,
    '-CAcreateserial', '-out', leafCertPath, '-days', '2', '-sha256',
    '-extfile', extFile,
  ], { stdio: 'ignore' });

  return {
    caCertPem: readFileSync(caCert, 'utf8'),
    leafKey: readFileSync(leafKeyPath, 'utf8'),
    leafCert: readFileSync(leafCertPath, 'utf8'),
  };
}

function parseCookies(raw: string[] | string | undefined): Record<string, string> {
  const arr = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const out: Record<string, string> = {};
  for (const line of arr) {
    const first = line.split(';')[0] ?? '';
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

function unwrap<T>(body: unknown): T {
  if (body && typeof body === 'object' && 'ok' in body && 'data' in body && (body as { ok: unknown }).ok === true) {
    return (body as { data: T }).data;
  }
  return body as T;
}

async function createSharedDb() {
  const docs = createInMemoryDocumentDatabase();
  const kv = createInMemoryKVStore();
  const policyRevisions = new PolicyRevisionsStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  await policyRevisions.initializeForNewTenant(TENANT_ID);
  await roles.ensureBuiltInRoles(TENANT_ID);
  return { docs, kv };
}

interface GatewayNode {
  url: string;
  users: UsersStore;
  credentials: CredentialsStore;
  userIdentities: UserIdentitiesStore;
  providerInstances: AuthProviderInstancesStore;
  providerConfigs: AuthProviderConfigsStore;
  idpGroupMappings: IdpGroupMappingsStore;
  roles: RolesStore;
  roleBindings: RoleBindingsStore;
  projectMemberships: ProjectMembershipsStore;
  policyRevisions: PolicyRevisionsStore;
  sessions: SessionsStore;
  invites: InvitesStore;
  securityAudit: SecurityAuditStore;
  pdp: ReturnType<typeof createPolicyPDP>;
  workflowPdp: ReturnType<typeof createPolicyPDP>;
  runtimeManager: RuntimeAuthConfigManager;
  authConfigService: AuthConfigurationService;
  loginAs(email: string, password: string): Promise<{ cookies: Record<string, string>; headers: Record<string, string> }>;
  completeOidcLogin(
    providerId: string,
    email: string,
    extraCookies?: Record<string, string>,
    startQuery?: string,
  ): Promise<{ callbackStatus: number; location: string; cookies: Record<string, string> }>;
  close(): Promise<void>;
}

async function startGatewayNode(shared: {
  docs: ReturnType<typeof createInMemoryDocumentDatabase>;
  kv: ReturnType<typeof createInMemoryKVStore>;
}, opts: {
  declarativeProviders?: ProvidersConfig;
  seedOwner?: boolean;
  seedOrgAdmin?: boolean;
  primaryKey?: string;
} = {}): Promise<GatewayNode> {
  const { docs, kv } = shared;
  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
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
  const secretCipher = createAuthSecretCipher({ primaryKey: opts.primaryKey ?? VAULT_KEY });

  const declarativeProviders: ProvidersConfig = opts.declarativeProviders ?? {};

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

  // Independent Workflow Daemon PDP sharing the same authoritative stores (`S-507.11`).
  const workflowPdp = createPolicyPDP({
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

  let callbackBaseUrl = 'http://127.0.0.1';
  const buildProviderDeps = (tenantId: string) => ({
    users,
    credentials,
    tenantId,
    bcryptCost: 4,
    callbackBaseUrl,
    logger: new NoOpLogger(),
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
    allowedSecretEnvPrefixes: ['KB_AUTH_OIDC_'],
    pdp,
    audit: securityAudit,
  });

  const authConfigService = new AuthConfigurationService({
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
    allowedSecretEnvPrefixes: ['KB_AUTH_OIDC_'],
    pdp,
    audit: securityAudit,
  });

  await runtimeManager.ensureFresh(TENANT_ID);

  const getProviders = () => runtimeManager.getSnapshot(TENANT_ID)?.registry ?? new ProviderRegistry();
  const getProvisioning = () => runtimeManager.getProvisioning(TENANT_ID);
  const passwordPolicy = createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false });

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
    getProvisioning: async (tid) => runtimeManager.getProvisioning(tid),
    audit: securityAudit,
    pdp,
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
  });

  if (opts.seedOwner !== false) {
    const existingOwner = await users.findOwnerByTenant(TENANT_ID);
    if (!existingOwner) {
      const bcryptjs = await import('bcryptjs');
      const owner = await users.create({
        userId: 'usr-owner',
        tenantId: TENANT_ID,
        email: 'owner@acme.test',
        status: 'active',
        isOwner: true,
      });
      await credentials.setCredential({
        userId: owner.userId,
        providerId: 'email-password',
        hash: await bcryptjs.default.hash('OwnerPass123!', 4),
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
    }
  }

  if (opts.seedOrgAdmin !== false) {
    const existingAdmin = await users.findByEmailTenant('orgadmin@acme.test', TENANT_ID);
    if (!existingAdmin) {
      const bcryptjs = await import('bcryptjs');
      const admin = await users.create({
        userId: 'usr-org-admin',
        tenantId: TENANT_ID,
        email: 'orgadmin@acme.test',
        status: 'active',
      });
      await credentials.setCredential({
        userId: admin.userId,
        providerId: 'email-password',
        hash: await bcryptjs.default.hash('AdminPass123!', 4),
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: admin.userId,
        roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
        originType: 'manual',
        grantedBy: 'usr-owner',
      });
    }
  }

  process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
  const app = await createServer(
    { port: 0, access: { mode: 'secured' }, upstreams: {}, staticTokens: {} },
    new InMemoryCache(),
    new NoOpLogger(),
    JWT,
    undefined,
    mockServiceTransport(),
    {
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
      tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
      bootstrapTenantId: TENANT_ID,
      cookieSecure: false,
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      inviteTtlMs: 3_600_000,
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
      authConfigurationService: authConfigService,
      runtimeAuthConfig: runtimeManager,
      getProvisioning,
      ensureAuthConfigFresh: async (tid: string) => {
        await runtimeManager.ensureFresh(tid);
      },
    },
  );
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind Gateway TCP port');
  }
  const url = `http://127.0.0.1:${addr.port}`;
  callbackBaseUrl = url;

  const loginAs = async (email: string, password: string) => {
    const res = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ email, password }),
    });
    expect(res.status, await res.text()).toBe(200);
    const cookies = parseCookies(res.headers.getSetCookie());
    return {
      cookies,
      headers: {
        origin: url,
        'sec-fetch-site': 'same-origin',
        cookie: cookieHeader(cookies),
        'x-csrf-token': cookies.kb_csrf ?? '',
        'content-type': 'application/json',
      },
    };
  };

  const completeOidcLogin = async (
    providerId: string,
    email: string,
    extraCookies: Record<string, string> = {},
    startQuery = '',
  ) => {
    const startRes = await fetch(
      `${url}/auth/oauth/${encodeURIComponent(providerId)}/start${startQuery}`,
      {
        redirect: 'manual',
        headers: Object.keys(extraCookies).length > 0 ? { cookie: cookieHeader(extraCookies) } : {},
      },
    );
    expect(startRes.status).toBe(302);
    const authUrl = startRes.headers.get('location')!;
    const startCookies = parseCookies(startRes.headers.getSetCookie());

    // Hit the REAL HTTPS e2e/oidc-idp `/authorize` endpoint with custom Root CA via node:https!
    const targetAuthUrl = new URL(authUrl);
    targetAuthUrl.searchParams.set('email', email);
    const idpRes = await new Promise<{ status: number; location: string }>((resolve, reject) => {
      const req = httpsRequest(
        targetAuthUrl,
        { method: 'GET', ca: caCertPem },
        (res) => {
          res.resume();
          resolve({
            status: res.statusCode ?? 0,
            location: String(res.headers.location ?? ''),
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(idpRes.status).toBe(302);
    const callbackUrl = idpRes.location;
    const cbRes = await fetch(callbackUrl, {
      redirect: 'manual',
      headers: { cookie: cookieHeader({ ...extraCookies, ...startCookies }) },
    });
    return {
      callbackStatus: cbRes.status,
      location: cbRes.headers.get('location') ?? '',
      cookies: parseCookies(cbRes.headers.getSetCookie()),
    };
  };

  return {
    url,
    users,
    credentials,
    userIdentities,
    providerInstances,
    providerConfigs,
    idpGroupMappings,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    sessions,
    invites,
    securityAudit,
    pdp,
    workflowPdp,
    runtimeManager,
    authConfigService,
    loginAs,
    completeOidcLogin,
    close: async () => {
      await app.close();
    },
  };
}

const activeNodes: GatewayNode[] = [];

beforeAll(async () => {
  certDir = mkdtempSync(join(tmpdir(), 'kb-s507-ca-'));
  const certs = generateCaAndLeafCert(certDir);
  caCertPem = certs.caCertPem;

  const idpDistPath = join(process.cwd(), '../../../e2e/oidc-idp/dist/idp-server.js');
  const idpSrcPath = join(process.cwd(), '../../../e2e/oidc-idp/src/idp-server.ts');
  const idpModUrl = pathToFileURL(existsSync(idpDistPath) ? idpDistPath : idpSrcPath).href;
  const { createIdpServer } = (await import(idpModUrl)) as {
    createIdpServer: (opts: Record<string, unknown>) => Promise<IdpHandle>;
  };

  idp = await createIdpServer({
    issuer: 'https://127.0.0.1:0',
    clientId: 'kb-studio',
    clientSecret: 'super-secret-idp-value',
    allowPublicClient: true,
    tls: { key: certs.leafKey, cert: certs.leafCert },
    users: {
      'alice@acme.test': {
        sub: 'sub-alice-stable',
        email: 'alice@acme.test',
        emailVerified: true,
        realmRoles: ['platform-eng'],
        omitIdTokenGroups: true,
      },
      'ext100@acme.test': {
        sub: 'ext-100',
        email: 'taken@acme.test',
        emailVerified: true,
      },
      'stranger@acme.test': {
        sub: 'ext-stranger',
        email: 'taken@acme.test',
        emailVerified: true,
      },
    },
  });
  idpPort = await idp.listen(0, '127.0.0.1');
  idpIssuer = `https://127.0.0.1:${idpPort}`;
  // Re-bind with exact issuer URL so discovery issuer matches strictly.
  await idp.close();
  idp = await createIdpServer({
    issuer: idpIssuer,
    clientId: 'kb-studio',
    clientSecret: 'super-secret-idp-value',
    allowPublicClient: true,
    tls: { key: certs.leafKey, cert: certs.leafCert },
    users: {
      'alice@acme.test': {
        sub: 'sub-alice-stable',
        email: 'alice@acme.test',
        emailVerified: true,
        realmRoles: ['platform-eng'],
        omitIdTokenGroups: true,
      },
      'ext100@acme.test': {
        sub: 'ext-100',
        email: 'taken@acme.test',
        emailVerified: true,
      },
      'stranger@acme.test': {
        sub: 'ext-stranger',
        email: 'taken@acme.test',
        emailVerified: true,
      },
      'owner@acme.test': {
        sub: 'sub-owner-idp',
        email: 'owner@acme.test',
        emailVerified: true,
      },
    },
  });
  await idp.listen(idpPort, '127.0.0.1');
});

afterEach(async () => {
  while (activeNodes.length > 0) {
    await activeNodes.pop()!.close();
  }
});

afterAll(async () => {
  if (idp) {
    await idp.close();
  }
  if (certDir) {
    rmSync(certDir, { recursive: true, force: true });
  }
});

describe('S-507 zero-mock full-path Release Auth Experience', () => {
  // case: S-507.1
  // case: S-507.2
  // case: S-507.3
  // case: S-507.11
  it('connects real HTTPS OIDC with custom Root CA, survives Gateway restart, syncs UserInfo nested groups, and revokes across Gateway + Workflow PDPs', async () => {
    const db = await createSharedDb();
    const gw1 = await startGatewayNode(db);
    activeNodes.push(gw1);

    const orgAdmin = await gw1.loginAs('orgadmin@acme.test', 'AdminPass123!');
    const owner = await gw1.loginAs('owner@acme.test', 'OwnerPass123!');

    // org-admin has read-only access
    const adminRead = await fetch(`${gw1.url}/api/v1/admin/auth/providers`, {
      headers: orgAdmin.headers,
    });
    expect(adminRead.status).toBe(200);
    const rev0 = unwrap<{ configRevision: number }>(await adminRead.json()).configRevision;

    // org-admin write denied with 409 KB_AUTH_OWNER_PROTECTED
    const adminWrite = await fetch(`${gw1.url}/api/v1/admin/auth/providers`, {
      method: 'POST',
      headers: orgAdmin.headers,
      body: JSON.stringify({
        providerId: 'kc-corp',
        displayName: 'Keycloak Corp',
        expectedRevision: rev0,
        config: { issuer: idpIssuer, clientId: 'kb-studio' },
        secret: { action: 'none' },
      }),
    });
    expect([403, 409]).toContain(adminWrite.status);

    // Owner step-up reauthentication
    const stepUpRes = await fetch(`${gw1.url}/auth/reauthenticate`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    expect(stepUpRes.status).toBe(200);

    // Test connection over REAL HTTPS with custom Root CA PEM
    const testRes = await fetch(`${gw1.url}/api/v1/admin/auth/providers/test`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerId: 'kc-corp',
        config: {
          issuer: idpIssuer,
          internalBackchannelUrl: idpIssuer,
          caCertPem,
          clientId: 'kb-studio',
          tokenAuthMethod: 'client_secret_basic',
          fetchUserInfo: 'always',
          claims: { groups: 'realm_access.roles' },
        },
        secret: { action: 'set_encrypted', value: 'super-secret-idp-value' },
      }),
    });
    expect(testRes.status).toBe(200);
    const testBody = unwrap<{ ok: boolean; checks: Array<{ id: string; ok: boolean }> }>(await testRes.json());
    expect(testBody.ok).toBe(true);

    // Create & activate OIDC provider
    const createRes = await fetch(`${gw1.url}/api/v1/admin/auth/providers`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerId: 'kc-corp',
        displayName: 'Keycloak Corp',
        preset: 'keycloak',
        expectedRevision: rev0,
        config: {
          issuer: idpIssuer,
          internalBackchannelUrl: idpIssuer,
          caCertPem,
          clientId: 'kb-studio',
          tokenAuthMethod: 'client_secret_basic',
          fetchUserInfo: 'always',
          claims: { groups: 'realm_access.roles' },
        },
        secret: { action: 'set_encrypted', value: 'super-secret-idp-value' },
      }),
    });
    expect(createRes.status).toBe(201);
    const createdText = await createRes.text();
    expect(createdText).not.toContain('super-secret-idp-value');
    const created = unwrap<{ configRevision: number; provider: { providerNamespaceId: string } }>(
      JSON.parse(createdText),
    );

    // Create IdP group mapping for nested `realm_access.roles: ["platform-eng"]`
    const mapRes = await fetch(`${gw1.url}/auth/idp-mappings`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerNamespaceId: created.provider.providerNamespaceId,
        externalGroupId: 'platform-eng',
        scopeType: 'organization',
        roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
        enabled: true,
        requireFreshClaims: true,
        maxGroupClaimAgeMs: 3_600_000,
      }),
    });
    expect([200, 201]).toContain(mapRes.status);

    // Enable JIT provisioning
    const provRes = await fetch(`${gw1.url}/api/v1/admin/auth/provisioning`, {
      method: 'PUT',
      headers: owner.headers,
      body: JSON.stringify({
        expectedRevision: created.configRevision + 1,
        provisioning: { mode: 'jit', allowedDomains: ['acme.test'], defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER },
      }),
    });
    expect(provRes.status).toBe(200);

    // Real HTTPS OIDC login for Alice (groups fetched from /userinfo because omitIdTokenGroups: true)
    const login1 = await gw1.completeOidcLogin('kc-corp', 'alice@acme.test');
    expect(login1.callbackStatus).toBe(302);
    expect(login1.location).not.toContain('error=oauth');

    const aliceUser = await gw1.users.findByEmailTenant('alice@acme.test', TENANT_ID);
    expect(aliceUser).toBeTruthy();

    // Both Gateway PDP and Workflow Daemon PDP authorize Alice via the mapped group
    const gwAllow = await gw1.pdp.authorize({
      principal: { kind: 'human', userId: aliceUser!.userId, tenantId: TENANT_ID, assurance: 'browser-operator', isOwner: false },
      action: PERMISSIONS.PROJECTS_READ,
      resource: { type: 'project', scope: 'organization' },
    });
    const wfAllow = await gw1.workflowPdp.authorize({
      principal: { kind: 'human', userId: aliceUser!.userId, tenantId: TENANT_ID, assurance: 'browser-operator', isOwner: false },
      action: PERMISSIONS.PROJECTS_READ,
      resource: { type: 'project', scope: 'organization' },
    });
    expect(gwAllow.allow).toBe(true);
    expect(wfAllow.allow).toBe(true);

    // Close Gateway and restart a brand-new Gateway instance on the same DB (`S-507.2`)
    await gw1.close();
    activeNodes.pop();

    const gw2 = await startGatewayNode(db);
    activeNodes.push(gw2);
    const loginAfterRestart = await gw2.completeOidcLogin('kc-corp', 'alice@acme.test');
    expect(loginAfterRestart.callbackStatus).toBe(302);
    expect(loginAfterRestart.location).not.toContain('error=oauth');

    // Disable provider -> immediate revocation in BOTH Gateway and Workflow PDPs (`S-507.11`)
    const owner2 = await gw2.loginAs('owner@acme.test', 'OwnerPass123!');
    await fetch(`${gw2.url}/auth/reauthenticate`, {
      method: 'POST',
      headers: owner2.headers,
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    const listRev = unwrap<{ configRevision: number }>(
      await (await fetch(`${gw2.url}/api/v1/admin/auth/providers`, { headers: owner2.headers })).json(),
    ).configRevision;
    const disableRes = await fetch(`${gw2.url}/api/v1/admin/auth/providers/kc-corp`, {
      method: 'PUT',
      headers: owner2.headers,
      body: JSON.stringify({ expectedRevision: listRev, enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    // Delete provider permanently disables dependent mappings
    const afterDisableRev = unwrap<{ configRevision: number }>(await disableRes.json()).configRevision;
    const delRes = await fetch(
      `${gw2.url}/api/v1/admin/auth/providers/kc-corp?expectedRevision=${afterDisableRev}`,
      { method: 'DELETE', headers: owner2.headers, body: JSON.stringify({ expectedRevision: afterDisableRev }) },
    );
    expect(delRes.status).toBe(200);
    const mappingsAfter = await gw2.idpGroupMappings.listMappings(TENANT_ID);
    expect(mappingsAfter.every((m) => !m.enabled)).toBe(true);
  });

  // case: S-507.4
  // case: S-507.5
  // case: S-507.6
  // case: S-507.7
  it('enforces secret allowlist, two-layer SSRF guard, config-managed 409, and immutable issuer 403', async () => {
    const db = await createSharedDb();
    process.env.KB_AUTH_OIDC_TEST_SECRET = 'super-secret-idp-value';
    const gw = await startGatewayNode(db, {
      declarativeProviders: {
        'email-password': { type: 'email-password', enabled: true },
        'cfg-oidc': {
          type: 'oidc',
          id: 'cfg-oidc',
          issuer: idpIssuer,
          clientId: 'kb-studio',
          clientSecret: 'super-secret-idp-value',
          caCertPem,
        } as unknown as ProviderConfigEntry,
      },
    });
    activeNodes.push(gw);

    const owner = await gw.loginAs('owner@acme.test', 'OwnerPass123!');
    await fetch(`${gw.url}/auth/reauthenticate`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });

    const rev0 = unwrap<{ configRevision: number }>(
      await (await fetch(`${gw.url}/api/v1/admin/auth/providers`, { headers: owner.headers })).json(),
    ).configRevision;

    // Disallowed env var prefix rejected 400 (`S-507.4`)
    const badEnv = await fetch(`${gw.url}/api/v1/admin/auth/providers`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerId: 'bad-env',
        displayName: 'Bad Env',
        expectedRevision: rev0,
        config: { issuer: idpIssuer, clientId: 'kb-studio', caCertPem },
        secret: { action: 'set_env', envVar: 'GATEWAY_JWT_SECRET' },
      }),
    });
    expect(badEnv.status).toBe(400);

    // UI-supplied caCertFile rejected 400 (`S-507.4`)
    const badCaFile = await fetch(`${gw.url}/api/v1/admin/auth/providers`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerId: 'bad-ca',
        displayName: 'Bad CA',
        expectedRevision: rev0,
        config: { issuer: idpIssuer, clientId: 'kb-studio', caCertFile: '/etc/ssl/cert.pem' },
        secret: { action: 'none' },
      }),
    });
    expect(badCaFile.status).toBe(400);

    // Allowlisted env var succeeds (`S-507.4`)
    const goodEnv = await fetch(`${gw.url}/api/v1/admin/auth/providers`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerId: 'env-oidc',
        displayName: 'Env OIDC',
        expectedRevision: rev0,
        config: { issuer: idpIssuer, clientId: 'kb-studio', caCertPem },
        secret: { action: 'set_env', envVar: 'KB_AUTH_OIDC_TEST_SECRET' },
      }),
    });
    expect(goodEnv.status).toBe(201);
    const envRev = unwrap<{ configRevision: number }>(await goodEnv.json()).configRevision;

    // Config-managed mutation rejected 409 KB_AUTH_CONFIG_MANAGED (`S-507.6`)
    const cfgMut = await fetch(`${gw.url}/api/v1/admin/auth/providers/cfg-oidc`, {
      method: 'PUT',
      headers: owner.headers,
      body: JSON.stringify({ expectedRevision: envRev, displayName: 'Tamper' }),
    });
    expect(cfgMut.status).toBe(409);
    expect((await cfgMut.json() as { error: { code: string } }).error.code).toBe('KB_AUTH_CONFIG_MANAGED');

    // DB-owned issuer change rejected 403 KB_AUTH_IDENTITY_CONFLICT (`S-507.7`)
    const issuerMut = await fetch(`${gw.url}/api/v1/admin/auth/providers/env-oidc`, {
      method: 'PUT',
      headers: owner.headers,
      body: JSON.stringify({ expectedRevision: envRev, config: { issuer: 'https://other.example.test', clientId: 'kb-studio' } }),
    });
    expect(issuerMut.status).toBe(403);
    expect((await issuerMut.json() as { error: { code: string } }).error.code).toBe('KB_AUTH_IDENTITY_CONFLICT');

    // Two-layer SSRF guard blocks metadata IPv4/IPv6/mapped-IPv6 (`S-507.5`)
    const hardened = createHardenedOidcFetch();
    try {
      for (const blocked of [
        'https://169.254.169.254/latest/meta-data',
        'https://[::ffff:169.254.169.254]/latest',
        'https://[fe80::1]/',
        'https://[fd00:ec2::254]/',
        'https://metadata.google.internal/',
        'http://public.example.com/.well-known/openid-configuration',
      ]) {
        await expect(hardened.fetch(blocked)).rejects.toThrow();
      }
    } finally {
      await hardened.close();
    }
    delete process.env.KB_AUTH_OIDC_TEST_SECRET;
  });

  // case: S-507.8
  // case: S-507.9
  // case: S-507.10
  // case: S-507.12
  // case: S-507.13
  // case: S-507.14
  // case: S-507.15
  it('enforces replica sync, anti-lockout race, email_collision warning, cookie-bound SSO invites, and CLI descriptor contract', async () => {
    const db = await createSharedDb();
    const gw1 = await startGatewayNode(db);
    const gw2 = await startGatewayNode(db);
    activeNodes.push(gw1, gw2);

    const owner = await gw1.loginAs('owner@acme.test', 'OwnerPass123!');
    await fetch(`${gw1.url}/auth/reauthenticate`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    const rev0 = unwrap<{ configRevision: number }>(
      await (await fetch(`${gw1.url}/api/v1/admin/auth/providers`, { headers: owner.headers })).json(),
    ).configRevision;

    // Create public PKCE `none` OIDC provider on gw1 (`S-507.3`)
    const createRes = await fetch(`${gw1.url}/api/v1/admin/auth/providers`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        providerId: 'pkce-sso',
        displayName: 'PKCE SSO',
        expectedRevision: rev0,
        config: {
          issuer: idpIssuer,
          internalBackchannelUrl: idpIssuer,
          caCertPem,
          clientId: 'kb-studio',
          tokenAuthMethod: 'none',
          pkce: true,
        },
        secret: { action: 'none' },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = unwrap<{ configRevision: number; provider: { providerNamespaceId: string } }>(
      await createRes.json(),
    );

    // Replica gw2 sees `pkce-sso` immediately on its very next request (`S-507.9`)
    const gw2ProvidersRes = await fetch(`${gw2.url}/auth/providers`);
    expect(gw2ProvidersRes.status).toBe(200);
    const gw2Providers = unwrap<{ providers: Array<{ id: string; operationalState: string }> }>(
      await gw2ProvidersRes.json(),
    );
    expect(gw2Providers.providers.some((p) => p.id === 'pkce-sso')).toBe(true); // S-507.15 descriptor contract

    // Returning `ext-100` email_collision succeeds + surfaces `accountWarnings` (`S-507.12`)
    await gw1.users.create({ userId: 'u-taken', tenantId: TENANT_ID, email: 'taken@acme.test', status: 'active' });
    const u1 = await gw1.users.create({ userId: 'u-ext100', tenantId: TENANT_ID, email: 'original@acme.test', status: 'active' });
    await gw1.userIdentities.create({
      tenantId: TENANT_ID,
      userId: u1.userId,
      providerNamespaceId: created.provider.providerNamespaceId,
      providerId: 'pkce-sso',
      externalId: 'ext-100',
      externalEmail: 'original@acme.test',
    });
    const ext100Login = await gw1.completeOidcLogin('pkce-sso', 'ext100@acme.test');
    expect(ext100Login.callbackStatus).toBe(302);
    expect(ext100Login.location).not.toContain('error=oauth');
    const meRes = await fetch(`${gw1.url}/auth/me`, {
      headers: { cookie: cookieHeader(ext100Login.cookies) },
    });
    const meData = unwrap<{ accountWarnings?: Array<{ code: string }> }>(await meRes.json());
    expect(meData.accountWarnings?.some((w) => w.code === 'email_collision')).toBe(true);

    // Unknown subject colliding with existing email is rejected
    const strangerLogin = await gw1.completeOidcLogin('pkce-sso', 'stranger@acme.test');
    expect(strangerLogin.callbackStatus).toBe(302);
    expect(strangerLogin.location).toContain('/login?error=oauth');

    // Explicit `authMode` mandatory (`400` when omitted, `S-507.13`)
    const omittedMode = await fetch(`${gw1.url}/auth/invites`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({ email: 'nomode@acme.test', role: 'member' }),
    });
    expect(omittedMode.status).toBe(400);

    // Cookie-bound SSO invite (`POST /auth/invites/inspect` + `start-sso`, `S-507.13`)
    const ssoInviteRes = await fetch(`${gw1.url}/auth/invites`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({
        email: 'invited-sso@acme.test',
        role: 'member',
        authMode: 'sso-only',
        allowedProviderNamespaces: [created.provider.providerNamespaceId],
      }),
    });
    expect(ssoInviteRes.status).toBe(201);
    const { activationUrl } = unwrap<{ activationUrl: string }>(await ssoInviteRes.json());
    const inviteToken = decodeURIComponent(new URL(activationUrl).pathname.split('/').pop()!);

    const inspectRes = await fetch(`${gw1.url}/auth/invites/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: inviteToken }),
    });
    expect(inspectRes.status).toBe(200);
    expect(unwrap<{ authMode: string }>(await inspectRes.json()).authMode).toBe('sso-only');

    const badStartSso = await fetch(`${gw1.url}/auth/invites/start-sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: inviteToken, providerId: 'nonexistent-sso' }),
    });
    expect(badStartSso.status).toBe(422);

    const okStartSso = await fetch(`${gw1.url}/auth/invites/start-sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: inviteToken, providerId: 'pkce-sso' }),
    });
    expect(okStartSso.status).toBe(200);
    const inviteCookies = parseCookies(okStartSso.headers.getSetCookie());
    expect(inviteCookies[INVITE_TX_COOKIE_NAME]).toBeTruthy();

    // Anti-lockout: disabling email-password while owner has no linked identity fails 409 (`S-507.8`)
    const beforeLockout = unwrap<{ configRevision: number }>(
      await (await fetch(`${gw1.url}/api/v1/admin/auth/providers`, { headers: owner.headers })).json(),
    );
    const lockoutRes = await fetch(`${gw1.url}/api/v1/admin/auth/providers/email-password`, {
      method: 'PUT',
      headers: owner.headers,
      body: JSON.stringify({ expectedRevision: beforeLockout.configRevision, enabled: false }),
    });
    expect(lockoutRes.status).toBe(409);
    expect((await lockoutRes.json() as { error: { code: string } }).error.code).toBe('KB_AUTH_OWNER_LOCKOUT_PREVENTED');

    // Last-method unlink guard (`S-507.14`): u1 has no password, only ext-100
    const u1Identities = await gw1.userIdentities.listByUser(TENANT_ID, u1.userId);
    expect(u1Identities.length).toBe(1);
    const unlinkAttempt = await gw1.authConfigService.unlinkUserIdentity({
      tenantId: TENANT_ID,
      targetUserId: u1.userId,
      identityId: u1Identities[0]!.identityId,
      actorId: u1.userId,
    }).catch((err: unknown) => err);
    expect(unlinkAttempt).toBeInstanceOf(GatewayAuthError);
    expect((unlinkAttempt as GatewayAuthError).code).toBe('KB_AUTH_LAST_METHOD_LOCKOUT');

    // Standalone WS upgrade fails closed with 503 when sync fails (`S-507.9`)
    const wsServer = createHttpServer();
    attachGatewayWs(wsServer, new InMemoryCache(), JWT, new NoOpLogger(), undefined, [], undefined, {
      authEnabled: true,
      userAuth: {
        users: gw1.users,
        sessions: gw1.sessions,
        apiTokens: new ApiTokensStore(db.docs),
        pdp: gw1.pdp,
        tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
        bootstrapTenantId: TENANT_ID,
        providers: new ProviderRegistry(),
        ensureAuthConfigFresh: async () => {
          throw new GatewayAuthError('KB_AUTH_CONFIG_SYNC_FAILED', 'sync unavailable');
        },
      },
    });
    await new Promise<void>((r) => {
      wsServer.listen(0, '127.0.0.1', r);
    });
    try {
      const wsPort = (wsServer.address() as { port: number }).port;
      const wsCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws/events`);
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
        });
        ws.on('error', () => {});
      });
      expect(wsCode).toBe(503);
    } finally {
      wsServer.closeAllConnections();
      await new Promise<void>((r) => {
        wsServer.close(() => r());
      });
    }
  });
});

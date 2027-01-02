import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PlatformAuditStore, loadAdapterManifest } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import {
  createSqliteDocumentDatabase,
  createSqliteKVStore,
} from '@kb-labs/adapters-sqlite';
import { createProjectRegistry } from '@kb-labs/core-project-registry';
import * as discovery from '@kb-labs/core-discovery';
import { createProjectsRoutes, ProjectRuntimeManager } from '@kb-labs/host-app';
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
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createTenantResolver,
  createUserAuthService,
  type JwtConfig,
  type ProvidersConfig,
} from '@kb-labs/gateway-auth';
import { createServer } from '@kb-labs/gateway-app';
import bcryptjs from 'bcryptjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKTREE = resolve(THIS_DIR, '../../..');
const STUDIO_DIST = join(WORKTREE, 'studio/app/dist');

const TENANT_ID = 'default';
const JWT: JwtConfig = { secret: 'e2e-s507-jwt-secret-at-least-32-chars!!!' };
const VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');
const INTERNAL_SECRET = 'e2e-s507-internal-secret-at-least-32!!!!';
const IDP_CLIENT_ID = 'kb-studio';
const IDP_CLIENT_SECRET = 'e2e-s507-idp-secret';

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createNetServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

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
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes', '-keyout', caKey, '-out', caCert, '-subj', '/CN=KB-Labs-S507-E2E-CA'],
    { stdio: 'ignore' },
  );
  execFileSync(
    'openssl',
    ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', leafKeyPath, '-out', leafCsr, '-subj', '/CN=127.0.0.1'],
    { stdio: 'ignore' },
  );
  writeFileSync(
    extFile,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ].join('\n'),
  );
  execFileSync(
    'openssl',
    ['x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', leafCertPath, '-days', '2', '-sha256', '-extfile', extFile],
    { stdio: 'ignore' },
  );
  return {
    caCertPem: readFileSync(caCert, 'utf8'),
    leafKey: readFileSync(leafKeyPath, 'utf8'),
    leafCert: readFileSync(leafCertPath, 'utf8'),
  };
}

async function prepareCliWorkspace(baseDir: string, gwUrl: string): Promise<string> {
  const cliRoot = join(baseDir, 'cli-root');
  mkdirSync(join(cliRoot, '.kb', 'v2'), { recursive: true });
  mkdirSync(join(cliRoot, 'state', 'data'), { recursive: true });
  symlinkSync(join(cliRoot, 'state', 'data'), join(cliRoot, '.kb', 'data'), 'dir');

  const gwParsed = new URL(gwUrl);
  writeFileSync(
    join(cliRoot, '.kb', 'kb.config.json'),
    JSON.stringify(
      {
        gateway: {
          host: gwParsed.hostname,
          port: Number(gwParsed.port),
          url: gwUrl,
          access: { mode: 'secured' },
        },
      },
      null,
      2,
    ),
  );
  copyFileSync(
    join(WORKTREE, 'tools/kb-create/v2/contracts/platform-layout.json'),
    join(cliRoot, '.kb', 'v2', 'platform-layout.json'),
  );

  const adaptersRoot = join(WORKTREE, 'adapters');
  const adapterDefaults = new Map<
    string,
    { packageName: string; packageRoot: string; slots: string[] }
  >();
  for (const dirEntry of readdirSync(adaptersRoot, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const pkgRoot = join(adaptersRoot, dirEntry.name);
    if (!existsSync(join(pkgRoot, 'package.json'))) continue;
    const loaded = await loadAdapterManifest({ packageRoot: pkgRoot }).catch(() => null);
    if (!loaded || loaded.kind !== 'adapter') continue;
    const slots = Object.keys(loaded.manifest.defaultFor ?? {});
    if (slots.length === 0) continue;
    const pkgJson = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
      name: string;
    };
    adapterDefaults.set(pkgJson.name, { packageName: pkgJson.name, packageRoot: pkgRoot, slots });
  }
  const allSlots = new Set([...adapterDefaults.values()].flatMap((a) => a.slots));
  const selectedAdapters = new Map<string, { packageName: string; packageRoot: string }>();
  for (const slot of allSlots) {
    const matches = [...adapterDefaults.values()].filter((a) => a.slots.includes(slot));
    if (matches.length === 1 && matches[0]) {
      selectedAdapters.set(matches[0].packageName, matches[0]);
    }
  }

  const adaptersLock: Record<string, unknown> = {};
  for (const { packageName, packageRoot: pkgRoot } of selectedAdapters.values()) {
    const linkPath = join(cliRoot, 'node_modules', packageName);
    mkdirSync(dirname(linkPath), { recursive: true });
    if (!existsSync(linkPath)) {
      symlinkSync(pkgRoot, linkPath, 'dir');
    }
    const entry = discovery.createMarketplaceEntry({
      version: '2.124.0',
      integrity: 'sha512-e2es507=',
      primaryKind: 'adapter',
      provides: ['adapter'],
      source: 'platform',
      package: packageName,
      resolvedPath: relative(cliRoot, linkPath),
    });
    adaptersLock[packageName] = { ...entry, enabled: true };
  }
  await discovery.writeMarketplaceLock(cliRoot, {
    ...discovery.createEmptyLock(),
    adapters: adaptersLock,
  });
  return cliRoot;
}

async function createReplica(
  port: number,
  sqliteDbPath: string,
  kbHomeDir: string,
  declarativeProviders: ProvidersConfig,
) {
  const docs = createSqliteDocumentDatabase({ filename: sqliteDbPath });
  const kv = createSqliteKVStore({ filename: sqliteDbPath });

  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
  const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const providerInstances = new AuthProviderInstancesStore(docs);
  const providerConfigs = new AuthProviderConfigsStore(docs);
  const settings = new AuthSettingsStore(docs);
  const userIdentities = new UserIdentitiesStore(docs);
  const authTransactions = new AuthTransactionStore(kv);
  const securityAudit = new SecurityAuditStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const rateLimiter = createRateLimiter(kv);
  const secretCipher = createAuthSecretCipher({ primaryKey: VAULT_KEY, internalSecret: INTERNAL_SECRET });
  const publicUrl = `http://127.0.0.1:${port}`;

  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    authProviderInstances: providerInstances,
    userIdentities,
    pluginCatalog: rbacPluginCatalog,
    apiTokens,
    sessions,
    localMode: false,
  });

  const buildProviderDeps = (tenantId: string) => ({
    users,
    credentials,
    tenantId,
    bcryptCost: 4,
    callbackBaseUrl: publicUrl,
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
    roles,
    audit: securityAudit,
  });

  await runtimeManager.ensureFresh(TENANT_ID);

  const getProviders = () => runtimeManager.getSnapshot(TENANT_ID)?.registry ?? new ProviderRegistry();
  const getProvisioning = () => runtimeManager.getProvisioning(TENANT_ID);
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
    passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
    jwtConfig: JWT,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
  });

  // Real Host ProjectRegistry + ProjectRuntimeManager + createProjectsRoutes (zero fake /api/v1/projects handler).
  const projectRegistry = createProjectRegistry({ root: kbHomeDir });
  const projectRuntimeManager = new ProjectRuntimeManager({
    launcher: {
      launch: async () => {
        throw new Error('Project runtime launching is unused in S-507 auth E2E');
      },
      probe: async () => false,
    },
    logger: new NoOpLogger().child({ service: 'host-e2e' }),
    maxActiveProjects: 2,
    idleTimeoutMs: 0,
    startTimeoutMs: 5_000,
  });
  const hostRoutes = createProjectsRoutes({
    registry: projectRegistry,
    manager: projectRuntimeManager,
    authEnabled: true,
    getRbac: () => ({
      pdp,
      docs,
      users,
      roles,
      roleBindings,
      projectMemberships,
      rbacPluginCatalog,
      policyRevisions,
      securityAudit,
      bootstrapTenantId: TENANT_ID,
    }),
  });

  const app = await createServer(
    {
      port,
      access: { mode: 'secured' },
      publicUrl,
      upstreams: {},
      staticTokens: {},
      studio: { enabled: true, dir: STUDIO_DIST },
    },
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
    undefined,
    undefined,
    hostRoutes,
  );
  await app.listen({ port, host: '127.0.0.1' });

  return {
    app,
    url: publicUrl,
    docs,
    users,
    credentials,
    roles,
    roleBindings,
    policyRevisions,
    providerInstances,
    userIdentities,
    idpGroupMappings,
    invites,
    authConfigService,
  };
}

async function main() {
  process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
  const workDir = mkdtempSync(join(tmpdir(), 'kb-s507-e2e-'));
  const sqliteDbPath = join(workDir, 'kb.sqlite');
  const kbHomeDir = join(workDir, 'kb-home');
  const sampleProjDir = join(workDir, 'core-project');
  mkdirSync(kbHomeDir, { recursive: true });
  mkdirSync(join(sampleProjDir, '.kb'), { recursive: true });

  const { caCertPem, leafKey, leafCert } = generateCaAndLeafCert(workDir);

  const idpPort = await getFreePort();
  const gw1Port = await getFreePort();
  const gw2Port = await getFreePort();
  const idpIssuer = `https://127.0.0.1:${idpPort}`;
  const gw1Url = `http://127.0.0.1:${gw1Port}`;
  const gw2Url = `http://127.0.0.1:${gw2Port}`;

  const idpDistPath = join(WORKTREE, 'e2e/oidc-idp/dist/idp-server.js');
  const idpSrcPath = join(WORKTREE, 'e2e/oidc-idp/src/idp-server.ts');
  const idpModule = (await import(
    pathToFileURL(existsSync(idpDistPath) ? idpDistPath : idpSrcPath).href
  )) as {
    createIdpServer: (opts: {
      issuer: string;
      clientId: string;
      clientSecret: string;
      allowedRedirectUris: string[];
      tls: { key: string; cert: string };
    }) => Promise<{
      listen(port?: number, host?: string): Promise<number>;
      close(): Promise<void>;
      setUserProfile(email: string, profile: Record<string, unknown>): void;
    }>;
  };
  const idp = await idpModule.createIdpServer({
    issuer: idpIssuer,
    clientId: IDP_CLIENT_ID,
    clientSecret: IDP_CLIENT_SECRET,
    allowedRedirectUris: [
      `${gw1Url}/auth/oauth/kc-corp/callback`,
      `${gw1Url}/api/auth/oauth/kc-corp/callback`,
      `${gw2Url}/auth/oauth/kc-corp/callback`,
      `${gw2Url}/api/auth/oauth/kc-corp/callback`,
    ],
    tls: { key: leafKey, cert: leafCert },
  });
  await idp.listen(idpPort, '127.0.0.1');
  idp.setUserProfile('alice@acme.test', {
    sub: 'ext-alice-001',
    email: 'alice@acme.test',
    emailVerified: true,
    name: 'Alice Engineer',
    realmRoles: ['platform-eng'],
    omitIdTokenGroups: true,
  });
  idp.setUserProfile('original@acme.test', {
    sub: 'ext-link-202',
    email: 'original@acme.test',
    emailVerified: true,
    name: 'Alex Linked',
    groups: ['platform-eng'],
  });

  // Register a real project in ProjectRegistry
  const initRegistry = createProjectRegistry({ root: kbHomeDir });
  await initRegistry.add(sampleProjDir, { name: 'core-platform' });

  // Initialize real SQLite DB schema & built-in roles
  const bootstrapDocs = createSqliteDocumentDatabase({ filename: sqliteDbPath });
  const bootstrapRevs = new PolicyRevisionsStore(bootstrapDocs);
  const bootstrapRoles = new RolesStore(bootstrapDocs, { policyRevisions: bootstrapRevs });
  const bootstrapInstances = new AuthProviderInstancesStore(bootstrapDocs);
  await bootstrapRevs.initializeForNewTenant(TENANT_ID);
  await bootstrapRoles.ensureBuiltInRoles(TENANT_ID);
  await bootstrapInstances.registerOrVerifyInstance({
    tenantId: TENANT_ID,
    providerId: 'config-sso',
    providerNamespaceId: 'ns-config-sso',
    adapterPackageId: 'builtin:oidc',
    issuerOrDirectoryId: 'https://config-idp.example.test',
  });

  const declarativeProviders: ProvidersConfig = {
    'email-password': { type: 'email-password', enabled: true },
    'config-sso': {
      type: 'oidc',
      enabled: false,
      label: 'Config Managed SSO',
      issuer: 'https://config-idp.example.test',
      clientId: 'cfg-client',
      tokenAuthMethod: 'none',
      pkce: true,
    },
  };

  let gw1 = await createReplica(gw1Port, sqliteDbPath, kbHomeDir, declarativeProviders);
  const gw2 = await createReplica(gw2Port, sqliteDbPath, kbHomeDir, declarativeProviders);

  // Seed Owner, Org Admin, Collision target, and Original user in real SQLite
  const owner = await gw1.users.create({
    userId: 'usr-owner',
    tenantId: TENANT_ID,
    email: 'owner@acme.test',
    displayName: 'Root Owner',
    status: 'active',
    isOwner: true,
  });
  await gw1.credentials.setCredential({
    userId: owner.userId,
    providerId: 'email-password',
    hash: await bcryptjs.hash('OwnerPass123!', 4),
  });
  await gw1.roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: owner.userId,
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'system',
    originRef: 'system:owner',
    grantedBy: 'system',
  });

  const orgAdmin = await gw1.users.create({
    userId: 'usr-org-admin',
    tenantId: TENANT_ID,
    email: 'orgadmin@acme.test',
    displayName: 'Org Admin',
    status: 'active',
  });
  await gw1.credentials.setCredential({
    userId: orgAdmin.userId,
    providerId: 'email-password',
    hash: await bcryptjs.hash('AdminPass123!', 4),
  });
  await gw1.roleBindings.addBinding({
    tenantId: TENANT_ID,
    scopeType: 'organization',
    userId: orgAdmin.userId,
    roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
    originType: 'manual',
    grantedBy: owner.userId,
  });

  await gw1.users.create({
    userId: 'usr-taken',
    tenantId: TENANT_ID,
    email: 'taken@acme.test',
    displayName: 'Existing Taken',
    status: 'active',
  });

  const extUser = await gw1.users.create({
    userId: 'usr-ext100',
    tenantId: TENANT_ID,
    email: 'original@acme.test',
    displayName: 'Alex Rivera',
    status: 'active',
  });
  await gw1.credentials.setCredential({
    userId: extUser.userId,
    providerId: 'email-password',
    hash: await bcryptjs.hash('ExtPass123!', 4),
  });
  await gw1.userIdentities.create({
    tenantId: TENANT_ID,
    userId: extUser.userId,
    providerNamespaceId: 'ns-config-sso',
    providerId: 'config-sso',
    externalId: 'ext-collision-existing',
    externalEmail: 'taken@acme.test',
    conflictStatus: 'email_collision',
    lastAuthoritativeGroupsAt: Date.now(),
  });

  const cliRoot = await prepareCliWorkspace(workDir, gw1Url);

  // Fixture lifecycle control server (restart Gateway over SQLite & simulate DB revision loss for 503 test)
  let savedRevisionRows: Array<Record<string, unknown>> = [];
  const controlServer = createHttpServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/restart-gw1') {
        await gw1.app.close();
        gw1 = await createReplica(gw1Port, sqliteDbPath, kbHomeDir, declarativeProviders);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/break-revision') {
        savedRevisionRows = await gw1.docs.find('policy_revisions', { tenantId: TENANT_ID });
        for (const row of savedRevisionRows) {
          await gw1.docs.deleteById('policy_revisions', String(row.id));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/restore-revision') {
        for (const row of savedRevisionRows) {
          const { id: _omit, ...rest } = row;
          await gw1.docs.insertOne('policy_revisions', rest);
        }
        savedRevisionRows = [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET' && req.url === '/latest-invite-token') {
        const list = await gw1.invites.listInvites(TENANT_ID);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ count: list.length }));
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });
  await new Promise<void>((r) => controlServer.listen(0, '127.0.0.1', () => r()));
  const ctrlAddr = controlServer.address();
  const controlUrl = `http://127.0.0.1:${typeof ctrlAddr === 'object' && ctrlAddr ? ctrlAddr.port : 0}`;

  const shutdown = async () => {
    await new Promise<void>((r) => controlServer.close(() => r()));
    await gw1.app.close().catch(() => undefined);
    await gw2.app.close().catch(() => undefined);
    await idp.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });

  process.stdout.write(
    `READY ${JSON.stringify({
      gw1Url,
      gw2Url,
      controlUrl,
      cliRoot,
      idpIssuer,
      caCertPem,
      idpClientId: IDP_CLIENT_ID,
      idpClientSecret: IDP_CLIENT_SECRET,
    })}\n`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

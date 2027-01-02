#!/usr/bin/env node
/**
 * Live secured Gateway + Host broker + real ProjectRegistry + real RBAC stores +
 * real `plugins/agents` `BaseCliAgentRunner` subprocess isolation harness for
 * `tools/kb-journey/suites/auth/runner-leases.journey.yaml` (`S-508.4`–`S-508.6`).
 *
 * ZERO mocks of Gateway auth middleware, runner lease routes, ownership verification,
 * `ApiTokensStore`, `PolicyRevisionsStore`, `SecurityAuditStore`, Host broker routes,
 * or child-process env isolation/redaction.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../../..');
const reqFromGw = createRequire(path.join(repoRoot, 'services/gateway/app/package.json'));
const Fastify = reqFromGw('fastify');
const fastifyCookie = reqFromGw('@fastify/cookie');

const tsxApiUrl = path.join(repoRoot, 'node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/esm/api/index.mjs');
const { tsImport } = await import(tsxApiUrl);

const { InMemoryCache, createInMemoryDocumentDatabase, createInMemoryKVStore } = await import(
  path.join(repoRoot, 'core/platform/dist/inmemory/index.js')
);
const { PlatformAuditStore } = await import(path.join(repoRoot, 'core/platform/dist/index.js'));
const { PERMISSIONS } = await import(path.join(repoRoot, 'core/contracts/dist/index.js'));
const { createProjectRegistry } = await import(path.join(repoRoot, 'core/project-registry/dist/index.js'));
const {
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
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createTenantResolver,
  createUserAuthService,
} = await import(path.join(repoRoot, 'services/gateway/auth/dist/index.js'));

const { createAuthMiddleware } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/auth/middleware.ts'),
  import.meta.url,
);
const { registerUserAuthRoutes } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/auth/user-routes.ts'),
  import.meta.url,
);
const {
  createRunnerLeaseInternalAuthRejectionAuditor,
  registerRunnerLeaseRoutes,
} = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/auth/runner-lease-routes.ts'),
  import.meta.url,
);
const { createProjectsRoutes } = await tsImport(
  path.join(repoRoot, 'services/host/app/src/projects-routes.ts'),
  import.meta.url,
);
const { createPlatformMcpRoutes } = await tsImport(
  path.join(repoRoot, 'services/host/app/src/platform-mcp-routes.ts'),
  import.meta.url,
);
const { verifyTenantProjectOwnership } = await tsImport(
  path.join(repoRoot, 'services/host/app/src/project-ownership.ts'),
  import.meta.url,
);
const { BaseCliAgentRunner } = await tsImport(
  path.join(repoRoot, 'plugins/agents/src/backends/base-cli-runner.ts'),
  import.meta.url,
);
const { acquireHostRunnerMcpLease } = await tsImport(
  path.join(repoRoot, 'plugins/agents/src/backends/runner-mcp-lease.ts'),
  import.meta.url,
);
const { wrapMcpClient } = await tsImport(
  path.join(repoRoot, 'core/plugin-runtime/src/platform/mcp-governance.ts'),
  import.meta.url,
);

const INTERNAL_SECRET = 'journey-s508-internal-secret-value';
const RUNTIME_TOKEN = 'journey-s508-runtime-token';
const JWT_CONFIG = { secret: 'journey-s508-jwt-secret-at-least-32-chars-long!' };
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

const tempRoot = mkdtempSync(path.join(tmpdir(), 'kb-s508-journey-'));
const platformRoot = path.join(tempRoot, 'platform');
const projectADir = path.join(tempRoot, 'project-a');
const subprocDir = path.join(tempRoot, 'subproc');
mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });
mkdirSync(path.join(projectADir, '.kb'), { recursive: true });
mkdirSync(subprocDir, { recursive: true });

const docs = createInMemoryDocumentDatabase();
const kv = createInMemoryKVStore();
const cache = new InMemoryCache();
let clockOffsetMs = 0;
const now = () => Date.now() + clockOffsetMs;

const users = new UsersStore(docs);
const credentials = new CredentialsStore(docs);
const memberships = new MembershipsStore(docs);
const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000, now });
const apiTokens = new ApiTokensStore(docs, now);
const invites = new InvitesStore(docs);
const passwordResets = new PasswordResetStore(docs);
const authAudit = new PlatformAuditStore(docs);
const policyRevisions = new PolicyRevisionsStore(docs, { kv });
const roles = new RolesStore(docs, { policyRevisions });
const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
const securityAudit = new SecurityAuditStore(docs, { now });
const registry = createProjectRegistry({ root: platformRoot });
const providers = new ProviderRegistry();
providers.register(createEmailPasswordProvider({ users, credentials, tenantId: TENANT_A, bcryptCost: 4 }));
const userAuthService = createUserAuthService({
  users,
  credentials,
  memberships,
  sessions,
  invites,
  passwordResets,
  providers,
  passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
  jwtConfig: JWT_CONFIG,
  accessTtlSec: 3600,
  refreshTtlSec: 3600,
  bcryptCost: 4,
});
const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });

await roles.ensureBuiltInRoles(TENANT_A);
await roles.ensureBuiltInRoles(TENANT_B);
await rbacPluginCatalog.syncInstalledPlugins(TENANT_A, [
  {
    pluginId: '@kb-labs/agents',
    rbacPermissions: [
      { id: 'run', title: 'Run agents', defaultGrant: 'developer' },
      { id: 'fs-write', title: 'Write workspace files', defaultGrant: 'developer' },
      { id: 'sessions-read', title: 'Read sessions', defaultGrant: 'developer' },
      { id: 'mcp-manage', title: 'Manage MCP config', defaultGrant: 'developer' },
      { id: 'shell-exec', title: 'Execute shell', defaultGrant: 'admin' },
    ],
  },
]);

const ownerUser = await users.create({
  userId: 'usr_owner',
  tenantId: TENANT_A,
  email: 'owner@example.com',
  displayName: 'Owner',
  status: 'active',
  isOwner: true,
});
await roleBindings.addBinding({
  tenantId: TENANT_A,
  scopeType: 'organization',
  userId: ownerUser.userId,
  roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
  originType: 'manual',
  grantedBy: 'system',
});

const devUser = await users.create({
  userId: 'usr_dev',
  tenantId: TENANT_A,
  email: 'dev@example.com',
  displayName: 'Developer',
  status: 'active',
});
const pendingUser = await users.create({
  userId: 'usr_pending',
  tenantId: TENANT_A,
  email: 'pending@example.com',
  status: 'pending',
});
const disabledUser = await users.create({
  userId: 'usr_disabled',
  tenantId: TENANT_A,
  email: 'disabled@example.com',
  status: 'active',
});
await users.setStatus(disabledUser.userId, 'disabled');
const emptyUser = await users.create({
  userId: 'usr_empty',
  tenantId: TENANT_A,
  email: 'empty@example.com',
  status: 'active',
});
const foreignUser = await users.create({
  userId: 'usr_foreign',
  tenantId: TENANT_B,
  email: 'foreign@example.com',
  status: 'active',
});

const ownerSession = await sessions.createSession({ userId: ownerUser.userId, tenantId: TENANT_A, deviceCtx: { userAgent: 'kb-journey' } });
const devSession = await sessions.createSession({ userId: devUser.userId, tenantId: TENANT_A, deviceCtx: { userAgent: 'kb-journey' } });
const revokedSession = await sessions.createSession({ userId: devUser.userId, tenantId: TENANT_A, deviceCtx: { userAgent: 'kb-journey' } });
await sessions.revokeFamily(revokedSession.familyId);
const emptySession = await sessions.createSession({ userId: emptyUser.userId, tenantId: TENANT_A, deviceCtx: { userAgent: 'kb-journey' } });
const foreignSession = await sessions.createSession({ userId: foreignUser.userId, tenantId: TENANT_B, deviceCtx: { userAgent: 'kb-journey' } });

const pdp = createPolicyPDP({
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

const manager = {
  status: () => ({ runtimes: [] }),
};

const hostRbacDeps = {
  pdp,
  docs,
  users,
  sessions,
  roles,
  roleBindings,
  projectMemberships,
  rbacPluginCatalog,
  policyRevisions,
  securityAudit,
  bootstrapTenantId: TENANT_A,
};

let gatewayOrigin = '';

const app = Fastify({ logger: false });
await app.register(fastifyCookie);
app.addHook(
  'onRequest',
  createAuthMiddleware(cache, JWT_CONFIG, {
    authEnabled: true,
    internalSecret: INTERNAL_SECRET,
    onInternalAuthRejected: createRunnerLeaseInternalAuthRejectionAuditor({
      localMode: false,
      bootstrapTenantId: TENANT_A,
      securityAudit,
    }),
    userAuth: {
      jwtConfig: JWT_CONFIG,
      users,
      apiTokens,
      sessions,
      pdp,
      tenantResolver,
    },
  }),
);

// Public health check for kb-journey verify-health composite step.
app.get('/health', { config: { authScope: 'public' } }, async () => ({ status: 'ok', service: 'gateway' }));

// Real projectExists backed by real ProjectRegistry + ProjectMembershipsStore via verifyTenantProjectOwnership.
const projectExists = async (tenantId, projectId) => {
  try {
    return await verifyTenantProjectOwnership(
      {
        authEnabled: true,
        multiTenantHost: true,
        bootstrapTenantId: TENANT_A,
        getProjectById: (id) => registry.getById(id),
        getProjectAccess: (tId, pId) => projectMemberships.getProjectAccess(tId, pId),
      },
      tenantId,
      projectId,
    );
  } catch {
    return false;
  }
};

// Mount real Gateway internal runner-lease routes.
registerRunnerLeaseRoutes(app, {
  internalSecret: INTERNAL_SECRET,
  localMode: false,
  docs,
  apiTokens,
  users,
  sessions,
  pdp,
  rbacPluginCatalog,
  securityAudit,
  policyRevisions,
  projectExists,
});

// Mount real Host project provisioning routes (multi-tenant ownership created on registration!).
await app.register(
  createProjectsRoutes({
    registry,
    manager,
    authEnabled: true,
    multiTenantHost: true,
    getRbac: () => hostRbacDeps,
  }),
);

// Mount real Host runner-lease broker routes forwarding over TCP to Gateway internal endpoints.
await app.register(
  createPlatformMcpRoutes({
    platformRoot,
    registry,
    authEnabled: true,
    getGatewayOrigin: () => gatewayOrigin,
    getInternalSecret: () => INTERNAL_SECRET,
    verifyProjectRuntimeToken: (pid, tok) => pid === projectAId && tok === RUNTIME_TOKEN,
    getPluginManifests: () => [
      { pluginId: '@kb-labs/agents', manifest: { permissions: { platform: { mcp: { discover: true, call: true } } } } },
      { pluginId: '@kb-labs/no-mcp', manifest: { permissions: {} } },
    ],
  }),
);

// Mount real production Gateway user-auth routes (`/auth/tokens`, `/auth/tokens/:id/revoke`, etc.).
await registerUserAuthRoutes(app, {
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
  bootstrapTenantId: TENANT_A,
  cookieOpts: { cookieSecure: false },
  accessTtlSec: 3600,
  refreshTtlSec: 3600,
  inviteTtlMs: 86_400_000,
  jwtConfig: JWT_CONFIG,
  docs,
  kv,
  roles,
  roleBindings,
  projectMemberships,
  policyRevisions,
  rbacPluginCatalog,
  securityAudit,
  projectExists,
  localMode: false,
});

// Real project-scoped probe route.
app.get(
  '/api/v1/projects/:projectId/lease-probe',
  { config: { authScope: 'project', ux: 'raw' } },
  async (request) => ({ ok: true, projectId: request.params.projectId, userId: request.authContext?.userId }),
);

// Start real loopback Gateway + Host server.
await app.listen({ host: '127.0.0.1', port: 0 });
const gwAddr = app.server.address();
gatewayOrigin = `http://127.0.0.1:${gwAddr.port}`;

// Provision Project A through REAL POST /api/v1/projects (multi-tenant default visibility!).
const ownerPatForProvision = await apiTokens.create({
  userId: ownerUser.userId,
  tenantId: TENANT_A,
  realm: 'secured',
  name: 'bootstrap-owner-pat',
  ttlMs: 3_600_000,
  allowedProjectIds: null,
  allowedPermissions: [PERMISSIONS.PROJECTS_WRITE, PERMISSIONS.PROJECTS_READ],
  purpose: 'agent',
});
const regRes = await fetch(`${gatewayOrigin}/api/v1/projects`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    host: `${TENANT_A}.kblabs.ru`,
    authorization: `Bearer ${ownerPatForProvision.token}`,
  },
  body: JSON.stringify({ path: projectADir, name: 'journey-project-a' }),
});
if (regRes.status !== 201) {
  throw new Error(`Failed to provision project A: HTTP ${regRes.status} ${await regRes.text()}`);
}
const regBody = await regRes.json();
const projectAId = regBody.data.id;

// Grant devUser developer role & explicit membership on newly provisioned Project A.
await roleBindings.addBinding({
  tenantId: TENANT_A,
  scopeType: 'project',
  projectId: projectAId,
  userId: devUser.userId,
  roleId: BUILTIN_ROLE_IDS.DEVELOPER,
  originType: 'manual',
  grantedBy: ownerUser.userId,
});
await projectMemberships.setMembership({
  tenantId: TENANT_A,
  projectId: projectAId,
  userId: devUser.userId,
  mode: 'explicit',
  updatedBy: ownerUser.userId,
});

// Create an ordinary user PAT with purpose: 'agent' that MUST remain unaffected by lease operations.
const ordinaryPat = await apiTokens.create({
  userId: devUser.userId,
  tenantId: TENANT_A,
  realm: 'secured',
  name: 'ordinary-agent-pat',
  ttlMs: 3_600_000,
  allowedProjectIds: [projectAId],
  allowedPermissions: [PERMISSIONS.PLUGINS_READ, PERMISSIONS.ACCOUNT_READ],
  purpose: 'agent',
});

// Real browser session token helper for Host broker calls (human non-delegated vs delegated PAT).
const { signUserAccessToken } = await import(path.join(repoRoot, 'services/gateway/auth/dist/index.js'));
const devAccessToken = (await signUserAccessToken(
  {
    userId: devUser.userId,
    tenantId: TENANT_A,
    familyId: devSession.familyId,
    ttlSec: 3600,
    surface: 'browser',
  },
  JWT_CONFIG,
)).token;
const ownerAccessToken = (await signUserAccessToken(
  {
    userId: ownerUser.userId,
    tenantId: TENANT_A,
    familyId: ownerSession.familyId,
    ttlSec: 3600,
    surface: 'browser',
  },
  JWT_CONFIG,
)).token;

// Helper subclass of REAL BaseCliAgentRunner for live subprocess isolation & redaction check.
class ProbeCliRunner extends BaseCliAgentRunner {
  agentId = 'agy-journey-probe';
  capabilities = {
    schemaVersion: 1,
    id: 'agy',
    label: 'AGY Probe',
    kind: 'cli',
    implemented: true,
    localOnly: true,
    streaming: true,
    controlledReadOnly: false,
    supportsInteractiveApproval: false,
    supportsMidRunCorrection: false,
    supportsMcpInjection: false,
    supportsResume: false,
    supportsTierRouting: false,
    supportsAutoEscalation: false,
    supportsResponseMode: false,
    supportsCompaction: false,
    supportsModelSelection: false,
    supportsEffortSelection: false,
    supportsExecuteWithPolicy: ['full'],
  };
  defaultBinaryName = process.execPath;
  allowStreamedTextFallback = true;
  constructor(config, scriptPath) {
    super(config);
    this.scriptPath = scriptPath;
  }
  buildArgs() { return [this.scriptPath]; }
  parseJsonLine(line) {
    const trimmed = line.trim();
    if (!trimmed) { return null; }
    if (trimmed === '__DONE__') { return { turn: 'completed' }; }
    return { textDelta: trimmed + '\n', summary: trimmed };
  }
}

const sendJson = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};

const controlServer = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/audit/counts') {
    const logs = await docs.find('logs', {});
    const invalidSecret = logs.filter(
      (d) => d.fields?.event === 'auth.runner_lease.denied' && d.fields?.details?.reason === 'invalid_internal_secret',
    );
    const issued = logs.filter((d) => d.fields?.event === 'auth.runner_lease.issued');
    const revoked = logs.filter((d) => d.fields?.event === 'auth.runner_lease.revoked');
    const rev = await policyRevisions.getRevision(TENANT_A);
    return sendJson(res, 200, {
      ok: true,
      invalidInternalSecretCount: invalidSecret.length,
      issuedCount: issued.length,
      revokedCount: revoked.length,
      policyRevision: rev,
      lastRevokedProjectId: revoked.at(-1)?.fields?.projectId ?? null,
      lastRevokedRunId: revoked.at(-1)?.fields?.runId ?? null,
      lastRevokedBackendId: revoked.at(-1)?.fields?.details?.backendId ?? null,
    });
  }
  if (req.method === 'GET' && url.pathname === '/verify/lease-record') {
    const leaseId = url.searchParams.get('leaseId') ?? '';
    const record = await apiTokens.getById(leaseId);
    if (!record) {
      return sendJson(res, 404, { ok: false });
    }
    const perms = record.allowedPermissions ?? [];
    return sendJson(res, 200, {
      ok: true,
      credentialKind: record.credentialKind ?? null,
      allowedProjectIds: record.allowedProjectIds ?? null,
      purpose: record.purpose ?? null,
      hasWildcard: perms.includes('*'),
      hasAccountWrite: perms.includes(PERMISSIONS.ACCOUNT_WRITE),
      hasUsersWrite: perms.includes('users:write'),
      hasMcpManage: perms.includes('plugin:@kb-labs/agents:mcp-manage'),
      hasAgentsRun: perms.includes('plugin:@kb-labs/agents:run'),
      hasSessionsRead: perms.includes('plugin:@kb-labs/agents:sessions-read'),
      hasProjectsWrite: perms.includes(PERMISSIONS.PROJECTS_WRITE),
      isRevoked: typeof record.revokedAt === 'number',
    });
  }
  if (req.method === 'POST' && url.pathname === '/clock/advance') {
    let raw = '';
    for await (const chunk of req) { raw += String(chunk); }
    const body = raw ? JSON.parse(raw) : {};
    const ms = typeof body.ms === 'number' && Number.isFinite(body.ms) && body.ms > 0 ? body.ms : 0;
    clockOffsetMs += ms;
    return sendJson(res, 200, { ok: true, clockOffsetMs });
  }
  if (req.method === 'POST' && url.pathname === '/verify/subprocess-isolation') {
    const fakeAmbientToken = ['kbl', 'pat', 'ambientjourney99999'].join('_');
    const prevMcp = process.env.KB_MCP_TOKEN;
    const prevGw = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.KB_MCP_TOKEN = fakeAmbientToken;
    process.env.GATEWAY_INTERNAL_SECRET = 'must-never-leak-to-child';
    try {
      // Real Host-broker-backed IMcpClient wrapped with real `wrapMcpClient` governance.
      const realBrokerClient = {
        listServers: async () => [],
        searchTools: async () => ({ tools: [], total: 0 }),
        callTool: async () => { throw new Error('unused'); },
        proposeChange: async () => { throw new Error('unused'); },
        acquireRunnerLease: async (leaseInput) => {
          const r = await fetch(`${gatewayOrigin}/api/v1/platform/mcp/runner-leases`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              host: `${TENANT_A}.kblabs.ru`,
              authorization: `Bearer ${devAccessToken}`,
              'x-kb-project-runtime-token': RUNTIME_TOKEN,
              'x-kb-mcp-plugin-id': '@kb-labs/agents',
            },
            body: JSON.stringify({
              projectId: projectAId,
              runId: leaseInput.runId,
              backendId: leaseInput.backendId,
              executionScope: leaseInput.executionScope,
              ttlMs: leaseInput.ttlMs,
            }),
          });
          if (!r.ok) {
            throw new Error(`Broker issue failed: HTTP ${r.status}`);
          }
          const json = await r.json();
          return json.data;
        },
        revokeRunnerLease: async (leaseId, opts) => {
          const r = await fetch(`${gatewayOrigin}/api/v1/platform/mcp/runner-leases/${encodeURIComponent(leaseId)}/revoke`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              host: `${TENANT_A}.kblabs.ru`,
              authorization: `Bearer ${devAccessToken}`,
              'x-kb-project-runtime-token': RUNTIME_TOKEN,
              'x-kb-mcp-plugin-id': '@kb-labs/agents',
            },
            body: JSON.stringify({
              projectId: projectAId,
              ...(opts?.runId !== undefined ? { runId: opts.runId } : {}),
            }),
          });
          if (!r.ok) {
            throw new Error(`Broker revoke failed: HTTP ${r.status}`);
          }
        },
      };

      // Confirm governed IPC fails closed without `platform.mcp` grant.
      const ungranted = wrapMcpClient(realBrokerClient, {}, '@kb-labs/no-mcp');
      let governanceBlockedWithoutGrant = false;
      try {
        await ungranted.acquireRunnerLease({ runId: 'run-blocked', backendId: 'agy', executionScope: 'read-only' });
      } catch {
        governanceBlockedWithoutGrant = true;
      }

      const governed = wrapMcpClient(
        realBrokerClient,
        { platform: { mcp: { discover: true, call: true } } },
        '@kb-labs/agents',
      );

      const lease = await acquireHostRunnerMcpLease({
        mcp: governed,
        runId: 'run-subproc-real',
        backendId: 'agy',
        executionScope: 'dev',
      });
      if (!lease) {
        throw new Error('Expected real Host-brokered lease');
      }
      const realToken = lease.ephemeralEnv.KB_MCP_TOKEN;
      const isolatedKey = Object.keys(lease.ephemeralEnv).find((k) => k.startsWith('KB_MCP_TOKEN_'));
      if (!realToken || !isolatedKey) {
        throw new Error('Expected both KB_MCP_TOKEN and KB_MCP_TOKEN_* in lease ephemeralEnv');
      }

      const preProbe = await fetch(`${gatewayOrigin}/api/v1/projects/${projectAId}/lease-probe`, {
        headers: { host: `${TENANT_A}.kblabs.ru`, authorization: `Bearer ${realToken}` },
      });

      const splitA = realToken.slice(0, 11);
      const splitB = realToken.slice(11);
      const scriptPath = path.join(subprocDir, 'probe.mjs');
      writeFileSync(
        scriptPath,
        [
          `process.stdout.write(JSON.stringify({`,
          `  hasLease: process.env.KB_MCP_TOKEN === ${JSON.stringify(realToken)},`,
          `  hasIsolated: process.env[${JSON.stringify(isolatedKey)}] === ${JSON.stringify(realToken)},`,
          `  ambientLeaked: process.env.KB_MCP_TOKEN === ${JSON.stringify(fakeAmbientToken)},`,
          `  gwSecretLeaked: Boolean(process.env.GATEWAY_INTERNAL_SECRET),`,
          `  disallowedLeaked: Boolean(process.env.NODE_OPTIONS || process.env.LD_PRELOAD),`,
          `}) + '\\n');`,
          `process.stdout.write(${JSON.stringify(splitA)});`,
          `process.stderr.write("err=" + ${JSON.stringify(splitA)});`,
          `setTimeout(() => {`,
          `  process.stdout.write(${JSON.stringify(splitB + '\n')});`,
          `  process.stderr.write(${JSON.stringify(splitB + '\n')});`,
          `  process.stdout.write('__DONE__\\n');`,
          `}, 20);`,
        ].join('\n'),
      );

      const events = [];
      const runner = new ProbeCliRunner(
        {
          sessionId: 'sess-subproc',
          runId: 'run-subproc-real',
          tenantId: TENANT_A,
          projectId: projectAId,
          userId: devUser.userId,
          workspaceId: 'checkout',
          workingDir: subprocDir,
          securedMode: false,
          mode: 'execute',
          toolPolicyMode: 'full',
          accessProfileId: 'all',
          policyRevision: 1,
          binaryPath: process.execPath,
          ephemeralEnv: {
            ...lease.ephemeralEnv,
            NODE_OPTIONS: '--require=/bad.js',
            LD_PRELOAD: '/bad.so',
          },
          onEvent: (ev) => events.push(ev),
        },
        scriptPath,
      );
      await runner.execute('probe');
      await lease.revoke();

      const postProbe = await fetch(`${gatewayOrigin}/api/v1/projects/${projectAId}/lease-probe`, {
        headers: { host: `${TENANT_A}.kblabs.ru`, authorization: `Bearer ${realToken}` },
      });

      const rawEvents = JSON.stringify(events);
      const streamed = events
        .filter((e) => e.type === 'llm:stream')
        .map((e) => e.data?.chunk ?? '')
        .join('');
      const leakedLease = rawEvents.includes(realToken) || rawEvents.includes(fakeAmbientToken);
      const envOk =
        streamed.includes('"hasLease":true') &&
        streamed.includes('"hasIsolated":true') &&
        streamed.includes('"ambientLeaked":false') &&
        streamed.includes('"gwSecretLeaked":false') &&
        streamed.includes('"disallowedLeaked":false');
      return sendJson(res, 200, {
        ok: true,
        governanceBlockedWithoutGrant,
        preRevokeStatus: preProbe.status,
        envOk,
        leakedLease,
        redactedMarkerPresent: rawEvents.includes('[REDACTED'),
        postRevokeStatus: postProbe.status,
      });
    } catch (err) {
      return sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (prevMcp === undefined) { delete process.env.KB_MCP_TOKEN; } else { process.env.KB_MCP_TOKEN = prevMcp; }
      if (prevGw === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; } else { process.env.GATEWAY_INTERNAL_SECRET = prevGw; }
    }
  }
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    sendJson(res, 200, { ok: true });
    setTimeout(async () => {
      await app.close().catch(() => {});
      controlServer.close(() => {
        rmSync(tempRoot, { recursive: true, force: true });
        process.exit(0);
      });
    }, 20);
    return;
  }
  sendJson(res, 404, { ok: false });
});

await new Promise((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
const ctrlAddr = controlServer.address();
const controlUrl = `http://127.0.0.1:${ctrlAddr.port}`;

process.stdout.write(
  JSON.stringify({
    ready: true,
    baseUrl: gatewayOrigin,
    controlUrl,
    env: {
      KB_S508_CONTROL_URL: controlUrl,
      KB_S508_INTERNAL_SECRET: INTERNAL_SECRET,
      KB_S508_RUNTIME_TOKEN: RUNTIME_TOKEN,
      KB_S508_PROJECT_A_ID: projectAId,
      KB_S508_TENANT_A: TENANT_A,
      KB_S508_TENANT_B: TENANT_B,
      KB_S508_OWNER_USER_ID: ownerUser.userId,
      KB_S508_OWNER_FAMILY_ID: ownerSession.familyId,
      KB_S508_OWNER_ACCESS_TOKEN: ownerAccessToken,
      KB_S508_DEV_USER_ID: devUser.userId,
      KB_S508_DEV_FAMILY_ID: devSession.familyId,
      KB_S508_REVOKED_FAMILY_ID: revokedSession.familyId,
      KB_S508_PENDING_USER_ID: pendingUser.userId,
      KB_S508_DISABLED_USER_ID: disabledUser.userId,
      KB_S508_EMPTY_USER_ID: emptyUser.userId,
      KB_S508_EMPTY_FAMILY_ID: emptySession.familyId,
      KB_S508_FOREIGN_USER_ID: foreignUser.userId,
      KB_S508_FOREIGN_FAMILY_ID: foreignSession.familyId,
      KB_S508_DEV_ACCESS_TOKEN: devAccessToken,
      KB_S508_ORDINARY_PAT_ID: ordinaryPat.record.tokenId,
      KB_S508_ORDINARY_PAT_TOKEN: ordinaryPat.token,
    },
  }) + '\n',
);

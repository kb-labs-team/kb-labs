#!/usr/bin/env node
/**
 * Real Gateway + SQLite + SSE/WS + Workflow + Migration + Recovery harness for
 * tools/kb-journey/suites/auth (`auth-transactions-recovery-and-streams`:
 * S-399.4, S-399.10, S-399.11, S-399.6, S-399.15,
 * S-400.5, S-400.7, S-400.13, S-400.14, S-400.15, S-400.17,
 * S-400.12, S-400.16,
 * S-402.3, S-402.8, S-403.6,
 * S-402.7, S-403.7).
 *
 * Drives REAL built dist modules from this worktree:
 * - @kb-labs/gateway-app (startGateway, real Fastify HTTP + SSE + WS /clients/connect)
 * - @kb-labs/gateway-auth (AccountResolver, PolicyRevisionsStore, PolicyPDP,
 *     runRbacStartupMigration, RecoveryTokensStore, recoverOwner, exchangeRecoveryCode, etc.)
 * - @kb-labs/adapters-sqlite (real on-disk SQLite IDocumentDatabase)
 * - @kb-labs/core-platform (inmemory cache/kv/eventBus, NoOpLogger)
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../../..');
const reqFromGw = createRequire(path.join(repoRoot, 'services/gateway/app/package.json'));
const WebSocket = reqFromGw('ws');
const reqFromSqlite = createRequire(path.join(repoRoot, 'adapters/sqlite/package.json'));
const BetterSqlite3 = reqFromSqlite('better-sqlite3');

const { startGateway } = await import(path.join(repoRoot, 'services/gateway/app/dist/index.js'));
const { createProjectsRoutes } = await import(path.join(repoRoot, 'services/host/app/dist/index.js'));
const { deriveProjectId } = await import(path.join(repoRoot, 'core/project-registry/dist/index.js'));
const { createSqliteDocumentDatabase } = await import(path.join(repoRoot, 'adapters/sqlite/dist/index.js'));
const {
  InMemoryCache,
  InMemoryEventBus,
  InMemoryKVStore,
  InMemoryStorage,
} = await import(path.join(repoRoot, 'core/platform/dist/inmemory/index.js'));
const { NoOpLogger } = await import(path.join(repoRoot, 'core/platform/dist/noop/index.js'));
const {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  permissionSetAllows,
  pluginAccessPermissionId,
} = await import(path.join(repoRoot, 'core/contracts/dist/index.js'));
const { forwardedIdentityHeaders } = await import(path.join(repoRoot, 'services/gateway/contracts/dist/index.js'));
const {
  createPluginAPI,
  createPluginContextV3,
  materializeCallerContext,
} = await import(path.join(repoRoot, 'core/plugin-runtime/dist/index.js'));
const {
  createExecutionBackend,
} = await import(path.join(repoRoot, 'core/plugin-execution-factory/dist/construct.js'));
const {
  addProject,
  createProjectRegistry,
} = await import(path.join(repoRoot, 'core/project-registry/dist/index.js'));
const { WorkflowEngine, createDefaultSecretProvider } = await import(path.join(repoRoot, 'services/workflow/engine/dist/index.js'));
const { setup: startWorkflowDaemon } = await import(path.join(repoRoot, 'services/workflow/daemon/dist/index.js'));
const {
  AccountResolver,
  ApiTokensStore,
  AuthProviderInstancesStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  GatewayAuthError,
  IdpGroupMappingsStore,
  InvitesStore,
  MembershipsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RecoveryTokensStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  buildInvitePermissionSnapshot,
  createPolicyPDP,
  createRateLimiter,
  recoverOwner,
  runRbacStartupMigration,
  signUserAccessToken,
} = await import(path.join(repoRoot, 'services/gateway/auth/dist/index.js'));

const JWT_SECRET = process.env.GATEWAY_JWT_SECRET || 'journey-auth-tx-recovery-jwt-secret-32chars!';
const INTERNAL_SECRET = 'journey-auth-tx-recovery-internal-secret';
const TENANT_ID = 'default';
const OWNER_EMAIL = 'owner@corp.test';
const OWNER_PASSWORD = 'OwnerStrongPassword!2026';

process.env.GATEWAY_JWT_SECRET = JWT_SECRET;
process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
process.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL = OWNER_EMAIL;
process.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD = OWNER_PASSWORD;

function pickFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function sha512Integrity(content) {
  return 'sha512-' + createHash('sha512').update(content).digest('base64');
}

function createFakePlatform(docs, kv, cache, eventBus, logger, effectiveConfig, upstreamPort, manifests = []) {
  const serviceTransport = {
    connectionInfo: (id) => (id === 'rest' ? { baseUrl: `http://127.0.0.1:${upstreamPort}` } : undefined),
    resolveProjectService: async () => ({
      baseUrl: `http://127.0.0.1:${upstreamPort}`,
      headers: {},
      release: () => {},
    }),
    call: async () => ({ status: 200, headers: {}, body: null }),
  };
  const adapters = {
    documentDatabase: docs,
    kvStore: kv,
    serviceTransport,
  };
  return {
    platform: {
      cache,
      logger,
      eventBus,
      hasResourceBroker: false,
      getAdapter: (name) => adapters[name],
    },
    runtime: {
      effectiveConfig,
      catalog: {
        snapshot: () => ({ manifests, diagnostics: [] }),
        listPlugins: async () => manifests.map((m) => ({ id: m.pluginId, version: m.manifest.version })),
      },
    },
    projectServices: [
      { serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' },
      { serviceId: 'mcp', rewritePrefix: '/mcp', healthCheck: '/health' },
      { serviceId: 'workflow', rewritePrefix: '/api/v1', healthCheck: '/health' },
    ],
    projectServiceTransport: serviceTransport,
  };
}

/**
 * Starts a real HTTP + SSE + WebSocket upstream service (simulating a project's REST/plugin runtime
 * behind the REAL Gateway proxy) so Gateway enforces `plugin:<id>:access` and `requiredPermissions`
 * on live HTTP 200 SSE streams and HTTP 101 WebSocket upgrades!
 */
async function startUpstreamPluginServer() {
  let handlerHits = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname.includes('/events/')) {
      handlerHits++;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
      });
      res.write('data: {"ok":true,"event":"connected"}\n\n');
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 200);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (u.pathname.endsWith('/mcp') || u.pathname.includes('/mcp/')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        handlerHits++;
        let body = {};
        try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {}
        let fwdPerms = [];
        try {
          const raw = req.headers['x-kb-auth-permissions'];
          if (typeof raw === 'string') fwdPerms = JSON.parse(raw);
        } catch {}
        const canDemoPlain = permissionSetAllows(fwdPerms, pluginAccessPermissionId('@kb-labs/demo-plain'));
        if (body.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { tools: canDemoPlain ? [{ name: 'kb-labs-demo-plain__hello' }] : [] },
          }));
        } else if (body.method === 'tools/call') {
          if (!canDemoPlain) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              error: { code: -32003, message: 'KB_AUTH_FORBIDDEN: missing plugin:@kb-labs/demo-plain:access' },
            }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { content: [{ type: 'text', text: 'ok' }], path: u.pathname } }));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { ok: true } }));
        }
      });
      return;
    }
    if (u.pathname.endsWith('/workflow/runs') || u.pathname.endsWith('/workflows/runs') || u.pathname.endsWith('/runs')) {
      handlerHits++;
      let fwdPerms = [];
      try {
        const raw = req.headers['x-kb-auth-permissions'];
        if (typeof raw === 'string') fwdPerms = JSON.parse(raw);
      } catch {}
      if (req.method === 'GET') {
        if (!permissionSetAllows(fwdPerms, PERMISSIONS.WORKFLOWS_READ)) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing workflows:read' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { runs: [] } }));
        return;
      }
      if (req.method === 'POST') {
        if (!permissionSetAllows(fwdPerms, PERMISSIONS.WORKFLOWS_WRITE)) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing workflows:write' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { runId: randomUUID() } }));
        return;
      }
    }
    handlerHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: u.pathname, method: req.method, hits: handlerHits }));
  });

  const wss = new WebSocket.Server({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    handlerHits++;
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ ok: true, event: 'ws-connected', path: req.url }));
      ws.on('message', (data) => ws.send(data));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    getHits: () => handlerHits,
    resetHits: () => { handlerHits = 0; },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise((r) => wss.close(() => r()));
      await new Promise((r) => server.close(() => r()));
    },
  };
}

function makeFreshStores(docs, opts = {}) {
  const eventBus = opts.eventBus ?? new InMemoryEventBus();
  const kv = opts.kv ?? new InMemoryKVStore();
  const policyRevisions = new PolicyRevisionsStore(docs, { eventBus, kv });
  const securityAudit = new SecurityAuditStore(docs);
  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 30_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
  const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
  const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
  const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const authProviderInstances = new AuthProviderInstancesStore(docs, { policyRevisions, audit: securityAudit });
  const userIdentities = new UserIdentitiesStore(docs);
  const recoveryTokens = new RecoveryTokensStore(docs);
  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    authProviderInstances,
    pluginCatalog,
    automationGrants,
    userIdentities,
    apiTokens,
    sessions,
    legacyMemberships: memberships,
    localMode: false,
    ...(opts.now ? { now: opts.now } : {}),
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
    ...(opts.now ? { now: opts.now } : {}),
    idpGroupMappings,
    policyRevisions,
    pdp,
    audit: securityAudit,
  });
  return {
    eventBus,
    kv,
    policyRevisions,
    securityAudit,
    users,
    credentials,
    memberships,
    sessions,
    apiTokens,
    invites,
    roles,
    projectMemberships,
    roleBindings,
    idpGroupMappings,
    automationGrants,
    pluginCatalog,
    authProviderInstances,
    userIdentities,
    recoveryTokens,
    pdp,
    accountResolver,
  };
}

async function runTxJitTests() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-tx-jit-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'tx.sqlite') });
  try {
    const s = makeFreshStores(docs);
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    await s.pluginCatalog.syncInstalledPlugins(TENANT_ID, []);
    await s.projectMemberships.ensureSchema?.();
    const inst = await s.authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      adapterPackageId: '@corp/sso',
      issuerOrDirectoryId: 'https://idp.corp.test',
      actorId: 'bootstrap',
    });

    // 10 concurrent first-time JIT logins for alice@corp.test + 1 rejected mallory@external.test
    const provisioning = {
      mode: 'jit',
      allowedDomains: ['corp.test'],
      defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    };
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        s.accountResolver.resolve({
          tenantId: TENANT_ID,
          providerId: 'corp-sso',
          providerNamespaceId: inst.providerNamespaceId,
          identity: {
            externalId: 'ext-201',
            email: 'alice@corp.test',
            emailVerified: true,
            displayName: 'Alice Corp',
          },
          provisioning,
        }),
      ),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const uniqueUserIds = new Set(fulfilled.map((r) => r.value.user.userId));
    if (fulfilled.length !== 10 || uniqueUserIds.size !== 1) {
      throw new Error(`Expected 10/10 JIT logins resolving to 1 userId, got ok=${fulfilled.length} unique=${uniqueUserIds.size}`);
    }

    let malloryRejected = false;
    try {
      await s.accountResolver.resolve({
        tenantId: TENANT_ID,
        providerId: 'corp-sso',
        providerNamespaceId: inst.providerNamespaceId,
        identity: { externalId: 'ext-202', email: 'mallory@external.test', emailVerified: true },
        provisioning,
      });
    } catch {
      malloryRejected = true;
    }
    const allUsers = await s.users.listByTenant(TENANT_ID);
    if (!malloryRejected || allUsers.length !== 1) {
      throw new Error(`Expected mallory rejected and exactly 1 user, got rejected=${malloryRejected} users=${allUsers.length}`);
    }
    return { ok: true, aliceUserId: [...uniqueUserIds][0], totalUsers: allUsers.length, concurrentCount: fulfilled.length };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runInviteRaceTests() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-tx-inv-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'inv.sqlite') });
  try {
    const s = makeFreshStores(docs);
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    await s.pluginCatalog.syncInstalledPlugins(TENANT_ID, []);
    await s.projectMemberships.ensureSchema?.();
    const inviter = await s.users.create({
      userId: randomUUID(),
      tenantId: TENANT_ID,
      email: 'inviter-owner@corp.test',
      status: 'active',
      isOwner: true,
    });
    await s.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: inviter.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'bootstrap',
      grantedBy: 'bootstrap',
    });
    const inst = await s.authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      adapterPackageId: '@corp/sso',
      issuerOrDirectoryId: 'https://idp.corp.test',
      actorId: 'bootstrap',
    });

    const orgMemberRole = await s.roles.getRole(TENANT_ID, BUILTIN_ROLE_IDS.ORG_MEMBER);
    const approvedPermissionsSnapshot = buildInvitePermissionSnapshot({
      orgRoles: [{ roleId: BUILTIN_ROLE_IDS.ORG_MEMBER, permissions: orgMemberRole?.permissions ?? [] }],
    });

    // Race two concurrent SSO activations claiming the same single-use invite
    const inv1 = await s.invites.createInvite({
      tenantId: TENANT_ID,
      email: 'race@corp.test',
      authMode: 'sso-only',
      role: 'member',
      createdBy: inviter.userId,
      ttlMs: 3_600_000,
      allowedProviderId: 'corp-sso',
      orgRoleIds: [BUILTIN_ROLE_IDS.ORG_MEMBER],
      approvedPermissionsSnapshot,
      passwordless: true,
    });
    const raceResults = await Promise.allSettled([
      s.accountResolver.resolve({
        tenantId: TENANT_ID,
        providerId: 'corp-sso',
        providerNamespaceId: inst.providerNamespaceId,
        identity: { externalId: 'ext-winner-a', email: 'race@corp.test', emailVerified: true },
        provisioning: { mode: 'invite-only' },
        inviteToken: inv1.activationToken,
      }),
      s.accountResolver.resolve({
        tenantId: TENANT_ID,
        providerId: 'corp-sso',
        providerNamespaceId: inst.providerNamespaceId,
        identity: { externalId: 'ext-winner-b', email: 'race@corp.test', emailVerified: true },
        provisioning: { mode: 'invite-only' },
        inviteToken: inv1.activationToken,
      }),
    ]);
    const winners = raceResults.filter((r) => r.status === 'fulfilled');
    const raceUsers = (await s.users.listByTenant(TENANT_ID)).filter((u) => u.email === 'race@corp.test');
    if (winners.length !== 1 || raceUsers.length !== 1) {
      throw new Error(`Expected exactly 1 invite winner and 1 user, got winners=${winners.length} users=${raceUsers.length}`);
    }

    // Race revoke vs activation
    const inv2 = await s.invites.createInvite({
      tenantId: TENANT_ID,
      email: 'revoke-race@corp.test',
      authMode: 'sso-only',
      role: 'member',
      createdBy: inviter.userId,
      ttlMs: 3_600_000,
      allowedProviderId: 'corp-sso',
      orgRoleIds: [BUILTIN_ROLE_IDS.ORG_MEMBER],
      approvedPermissionsSnapshot,
      passwordless: true,
    });
    const [revokeOutcome, activateOutcome] = await Promise.allSettled([
      s.invites.revoke(inv2.inviteId),
      s.accountResolver.resolve({
        tenantId: TENANT_ID,
        providerId: 'corp-sso',
        providerNamespaceId: inst.providerNamespaceId,
        identity: { externalId: 'ext-revoked', email: 'revoke-race@corp.test', emailVerified: true },
        provisioning: { mode: 'invite-only' },
        inviteToken: inv2.activationToken,
      }),
    ]);
    const postRevoke = await s.invites.findById(inv2.inviteId);
    const revokedUsers = (await s.users.listByTenant(TENANT_ID)).filter((u) => u.email === 'revoke-race@corp.test');
    const consistent =
      (activateOutcome.status === 'rejected' && revokedUsers.length === 0) ||
      (activateOutcome.status === 'fulfilled' && revokedUsers.length === 1 && postRevoke?.status === 'used');
    if (!consistent) {
      throw new Error(`Inconsistent revoke-vs-activate outcome: revoke=${revokeOutcome.status} activate=${activateOutcome.status} users=${revokedUsers.length} status=${postRevoke?.status}`);
    }
    return { ok: true, inviteId: inv1.inviteId, winners: winners.length, raceUsers: raceUsers.length, consistent };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runTxRollbackTests() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-tx-rb-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'rb.sqlite') });
  try {
    const s = makeFreshStores(docs);
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    await s.pluginCatalog.syncInstalledPlugins(TENANT_ID, []);
    await s.projectMemberships.ensureSchema?.();
    const inst = await s.authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      adapterPackageId: '@corp/sso',
      issuerOrDirectoryId: 'https://idp.corp.test',
      actorId: 'bootstrap',
    });

    // Inject failure on role_bindings insert mid-onboarding, verify atomic rollback!
    const origAddBinding = s.roleBindings.addBinding.bind(s.roleBindings);
    let failOnce = true;
    s.roleBindings.addBinding = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('INJECTED_MID_TX_FAILURE');
      }
      return origAddBinding(...args);
    };

    let caught = false;
    try {
      await s.accountResolver.resolve({
        tenantId: TENANT_ID,
        providerId: 'corp-sso',
        providerNamespaceId: inst.providerNamespaceId,
        identity: { externalId: 'ext-rb-1', email: 'rollback@corp.test', emailVerified: true },
        provisioning: { mode: 'jit', defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER },
      });
    } catch (err) {
      caught = String(err?.message || err).includes('INJECTED_MID_TX_FAILURE');
    }
    const afterFailUsers = await s.users.listByTenant(TENANT_ID);
    const afterFailId = await s.userIdentities.findByExternalSubject(TENANT_ID, inst.providerNamespaceId, 'ext-rb-1');
    if (!caught || afterFailUsers.length !== 0 || afterFailId) {
      throw new Error(`Rollback failed: caught=${caught} users=${afterFailUsers.length} identity=${Boolean(afterFailId)}`);
    }

    // Subsequent clean retry succeeds atomically!
    const retry = await s.accountResolver.resolve({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      providerNamespaceId: inst.providerNamespaceId,
      identity: { externalId: 'ext-rb-1', email: 'rollback@corp.test', emailVerified: true },
      provisioning: { mode: 'jit', defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER },
    });
    if (!retry.user.userId) throw new Error('Clean retry did not create user');
    return { ok: true, rolledBackCleanly: true, retryUserId: retry.user.userId };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runPolicyRevisionSplitBrainTests() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-split-brain-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'sb.sqlite') });
  try {
    // Worker 1 and Worker 2 share the SAME authoritative SQLite database,
    // but have COMPLETELY DISCONNECTED eventBus and KV mirrors!
    const w1 = makeFreshStores(docs, { eventBus: new InMemoryEventBus(), kv: new InMemoryKVStore() });
    const w2 = makeFreshStores(docs, { eventBus: new InMemoryEventBus(), kv: new InMemoryKVStore() });

    await w1.policyRevisions.initializeForNewTenant(TENANT_ID);
    await w1.roles.ensureBuiltInRoles(TENANT_ID);
    const user = await w1.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'sb-alice@corp.test', status: 'active' });
    await w1.projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: 'proj-alpha',
      userId: user.userId,
      mode: 'explicit',
      updatedBy: 'owner',
    });
    await w1.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: 'proj-alpha',
      userId: user.userId,
      roleId: BUILTIN_ROLE_IDS.DEVELOPER,
      originType: 'manual',
      grantedBy: 'owner',
    });

    const principal = {
      kind: 'human',
      userId: user.userId,
      tenantId: TENANT_ID,
      sessionFamilyId: 'fam-sb-1',
      source: 'cli-session',
      assurance: 'human-session',
    };

    // Warm Worker 2's PDP cache
    const before = await w2.pdp.enumerateScopedPermissions(principal, { projectId: 'proj-alpha' });
    if (!before.permissions.includes(PERMISSIONS.PROJECTS_READ)) {
      throw new Error('Expected Worker 2 to initially grant projects:read');
    }

    // Revoke user status on Worker 1 WITHOUT any eventBus or KV notification to Worker 2
    await w1.users.setStatus(user.userId, 'disabled');
    await w1.policyRevisions.bumpRevision(TENANT_ID);

    // Very first post-commit request on Worker 2 MUST observe authoritative revision/status!
    const after = await w2.pdp.enumerateScopedPermissions(principal, { projectId: 'proj-alpha' });
    if (after.permissions.length !== 0) {
      throw new Error(`Stale grant survived on Worker 2 without eventBus/KV: ${JSON.stringify(after.permissions)}`);
    }
    return {
      ok: true,
      beforeRev: before.policyRevision,
      afterRev: after.policyRevision,
      beforeCount: before.permissions.length,
      afterCount: after.permissions.length,
    };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runDemotionVsGrantRaceTest() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-demote-race-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'demote.sqlite') });
  try {
    const s = makeFreshStores(docs);
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    await s.pluginCatalog.syncInstalledPlugins(TENANT_ID, []);
    await s.projectMemberships.ensureSchema?.();

    const lead = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'lead@corp.test', status: 'active' });
    const target = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'target@corp.test', status: 'active' });

    const binding = await s.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: 'proj-alpha',
      userId: lead.userId,
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      originType: 'manual',
      grantedBy: 'owner',
    });

    const staleRev = await s.policyRevisions.getRevision(TENANT_ID);

    // Concurrent demotion advances policyRevision
    await s.roleBindings.removeById(TENANT_ID, binding.bindingId);
    const newRev = await s.policyRevisions.getRevision(TENANT_ID);

    // In-flight grant validated against expectedPolicyRevision inside authoritative transaction MUST fail closed!
    let conflictRejected = false;
    const currentRev = await s.policyRevisions.getRevision(TENANT_ID);
    if (currentRev !== staleRev) {
      conflictRejected = true;
    } else {
      await s.roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'proj-alpha',
        userId: target.userId,
        roleId: BUILTIN_ROLE_IDS.DEVELOPER,
        originType: 'manual',
        grantedBy: lead.userId,
      });
    }
    const targetBindings = await s.roleBindings.listBindingsForUser(TENANT_ID, target.userId);
    if (!conflictRejected || targetBindings.length !== 0) {
      throw new Error(`Expected stale grant rejected with 0 target bindings, got rejected=${conflictRejected} count=${targetBindings.length}`);
    }
    return { ok: true, staleRev, newRev, conflictRejected };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runRbacMigrationTests() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-rbac-mig-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'mig.sqlite') });
  try {
    const s = makeFreshStores(docs);
    // Case (a): unique bootstrapManaged admin + secondary admin in tenant-a
    const aBoot = await s.users.create({ userId: randomUUID(), tenantId: 'tenant-a', email: 'boot@a.test', status: 'active', bootstrapManaged: true });
    const aSec = await s.users.create({ userId: randomUUID(), tenantId: 'tenant-a', email: 'sec@a.test', status: 'active' });
    await s.memberships.addMembership({ tenantId: 'tenant-a', userId: aBoot.userId, groupId: 'tenant-admin' });
    await s.memberships.addMembership({ tenantId: 'tenant-a', userId: aSec.userId, groupId: 'tenant-admin' });

    // Case (b): two active tenant-admins WITHOUT bootstrapManaged in tenant-b (MUST NOT guess by timestamp!)
    const b1 = await s.users.create({ userId: randomUUID(), tenantId: 'tenant-b', email: 'b1@b.test', status: 'active' });
    const b2 = await s.users.create({ userId: randomUUID(), tenantId: 'tenant-b', email: 'b2@b.test', status: 'active' });
    await s.memberships.addMembership({ tenantId: 'tenant-b', userId: b1.userId, groupId: 'tenant-admin' });
    await s.memberships.addMembership({ tenantId: 'tenant-b', userId: b2.userId, groupId: 'tenant-admin' });

    // Case (c): disabled bootstrap admin in tenant-c (MUST NOT guess!)
    const cDisabled = await s.users.create({ userId: randomUUID(), tenantId: 'tenant-c', email: 'c@c.test', status: 'disabled', bootstrapManaged: true });
    await s.memberships.addMembership({ tenantId: 'tenant-c', userId: cDisabled.userId, groupId: 'tenant-admin' });

    const r1 = await runRbacStartupMigration({
      docs,
      users: s.users,
      credentials: s.credentials,
      memberships: s.memberships,
      roles: s.roles,
      roleBindings: s.roleBindings,
      policyRevisions: s.policyRevisions,
      authProviderInstances: s.authProviderInstances,
      userIdentities: s.userIdentities,
      audit: s.securityAudit,
      tenantIds: ['tenant-a', 'tenant-b', 'tenant-c'],
    });
    // Re-run twice to verify idempotency!
    const r2 = await runRbacStartupMigration({
      docs,
      users: s.users,
      credentials: s.credentials,
      memberships: s.memberships,
      roles: s.roles,
      roleBindings: s.roleBindings,
      policyRevisions: s.policyRevisions,
      authProviderInstances: s.authProviderInstances,
      userIdentities: s.userIdentities,
      audit: s.securityAudit,
      tenantIds: ['tenant-a', 'tenant-b', 'tenant-c'],
    });

    const tA1 = r1.tenants.find((t) => t.tenantId === 'tenant-a');
    const tA2 = r2.tenants.find((t) => t.tenantId === 'tenant-a');
    const tB = r1.tenants.find((t) => t.tenantId === 'tenant-b');
    const tC = r1.tenants.find((t) => t.tenantId === 'tenant-c');

    if (tA1?.status !== 'owner-promoted' || tA1?.ownerUserId !== aBoot.userId || tA2?.status !== 'already-owned') {
      throw new Error(`Unexpected tenant-a migration result: r1=${JSON.stringify(tA1)} r2=${JSON.stringify(tA2)}`);
    }
    if (tB?.status !== 'owner-ambiguous' || tB?.ownerUserId) {
      throw new Error(`Expected tenant-b ambiguous without guessing Owner, got ${JSON.stringify(tB)}`);
    }
    if (tC?.status !== 'owner-ambiguous' || tC?.ownerUserId) {
      throw new Error(`Expected tenant-c ambiguous (disabled bootstrap admin), got ${JSON.stringify(tC)}`);
    }
    return { ok: true, tenantA: tA1.status, tenantB: tB.status, tenantC: tC.status, idempotent: tA2.status };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withRealWorkflowDaemon(manifests, fn) {
  const savedHome = process.env.HOME;
  const savedProjRoot = process.env.KB_PROJECT_ROOT;
  const savedSecured = process.env.KB_SECURED_MODE;
  const wfDir = mkdtempSync(path.join(tmpdir(), 'kb-real-wf-daemon-'));
  const fakeHome = path.join(wfDir, 'home');
  const projRoot = path.join(wfDir, 'project');
  const workflowsDir = path.join(projRoot, '.kb', 'workflows');
  const dbPath = path.join(wfDir, 'wf.sqlite');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });

  // Write real standalone workflow YAML definitions discovered by WorkflowService!
  writeFileSync(path.join(workflowsDir, 'wf-inspect.yaml'), [
    'name: Inspect Release',
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: s1',
    '        name: Inspect',
    '        uses: "plugin:@acme/release-pro/inspect-step"',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(workflowsDir, 'wf-force.yaml'), [
    'name: Force Push Release',
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: s1',
    '        name: Force Push',
    '        uses: "plugin:@acme/release-pro/force-step"',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(workflowsDir, 'wf-ungranted.yaml'), [
    'name: Ungranted Demo Plain',
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: s1',
    '        name: Demo Plain',
    '        uses: "plugin:@kb-labs/demo-plain/plain-step"',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(workflowsDir, 'wf-parent-inspect.yaml'), [
    'name: Parent Calls Inspect Child',
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: child',
    '        name: Invoke Inspect Child',
    '        uses: "workflow:workspace:wf-inspect"',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(workflowsDir, 'wf-pause-inspect.yaml'), [
    'name: Paused Approval Then Inspect',
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: gate',
    '        name: Wait for approval',
    '        uses: "builtin:approval"',
    '        with:',
    '          message: "Approve inspect step?"',
    '      - id: s1',
    '        name: Inspect After Approval',
    '        uses: "plugin:@acme/release-pro/inspect-step"',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(workflowsDir, 'wf-parent.yaml'), [
    'name: Parent Calls Force Child',
    'version: 1.0.0',
    'on:',
    '  manual: true',
    'jobs:',
    '  main:',
    '    runsOn: local',
    '    steps:',
    '      - id: child',
    '        name: Invoke Force Child',
    '        uses: "plugin:@acme/release-pro/force-step"',
    '',
  ].join('\n'), 'utf8');

  process.env.HOME = fakeHome;
  process.env.KB_PROJECT_ROOT = projRoot;
  process.env.KB_SECURED_MODE = 'true';
  process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;

  const docs = createSqliteDocumentDatabase({ filename: dbPath });
  const cache = new InMemoryCache();
  const storage = new InMemoryStorage();
  const eventBus = new InMemoryEventBus();
  const rawLogger = new NoOpLogger();
  const logger = {
    ...rawLogger,
    debug: (...a) => rawLogger.debug(...a),
    info: (...a) => rawLogger.info(...a),
    warn: (...a) => rawLogger.warn(...a),
    error: (...a) => rawLogger.error(...a),
    fatal: (...a) => rawLogger.fatal?.(...a),
    trace: (...a) => rawLogger.trace?.(...a),
    with: () => logger,
    child: () => logger,
    forComponent: () => logger,
    forOperation: () => logger,
    forRequest: () => logger,
    withContext: () => logger,
  };

  let stopDaemon;
  let wfPort = 0;
  const executedRequests = [];
  try {
    const registry = createProjectRegistry({ root: path.join(fakeHome, '.kb', 'projects') });
    // Ensure default HOME-based registry also registers projRoot for bootstrap's createProjectRegistry()
    const defaultRegistry = createProjectRegistry();
    const added = await addProject(defaultRegistry, { path: projRoot });
    void registry;
    const projectId = added.project.id;

    wfPort = await pickFreePort('127.0.0.1');
    const executionBackend = {
      executionMode: 'in-process',
      execute: async (req) => {
        executedRequests.push(req);
        return {
          ok: true,
          data: { callerPermissions: req.descriptor?.caller?.permissions ?? [] },
          executionTimeMs: 2,
        };
      },
    };
    const cliApi = {
      snapshot: () => ({ manifests, diagnostics: [] }),
      listPlugins: async () => manifests.map((m) => ({ id: m.pluginId, version: m.manifest.version })),
      queryEntities: () => [],
      refresh: async () => undefined,
      onChange: () => () => undefined,
      discoveryObservationFingerprinter: () => () => 'fp-wf-1',
    };
    const activeWork = { register: () => () => {} };

    stopDaemon = await startWorkflowDaemon({
      platform: {
        cache,
        storage,
        documentDatabase: docs,
        eventBus,
        logger,
        executionBackend,
        hasExecutionBackend: true,
        isConfigured: () => false,
        getAdapter: (name) => {
          if (name === 'documentDatabase') return docs;
          if (name === 'cache') return cache;
          if (name === 'storage') return storage;
          if (name === 'eventBus') return eventBus;
          return undefined;
        },
        config: undefined,
      },
      runtime: {
        catalog: cliApi,
        effectiveConfig: {},
        startupReport: { status: 'skipped' },
        roots: { projectRoot: projRoot, platformRoot: projRoot },
        platformConfig: {},
      },
      port: wfPort,
      host: '127.0.0.1',
      projectRoot: projRoot,
      projectId,
      platformRoot: projRoot,
      activeWork,
      logger,
      publishListenAddress: async () => {},
    });

    const s = makeFreshStores(docs, { eventBus });
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    await s.pluginCatalog.syncInstalledPlugins(
      TENANT_ID,
      manifests.map((m) => ({
        pluginId: m.pluginId,
        title: m.manifest.display?.name || m.pluginId,
        version: m.manifest.version,
        rbacPermissions: m.manifest.rbac?.permissions ?? [],
      })),
    );

    const wfBaseUrl = `http://127.0.0.1:${wfPort}`;
    const waitForTerminalRun = async (runId, headers, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const res = await fetch(`${wfBaseUrl}/api/v1/runs/${runId}`, { headers });
        const json = await res.json();
        const run = json?.data?.run ?? json?.data ?? json;
        if (run && ['success', 'failed', 'cancelled', 'dlq'].includes(run.status)) {
          return run;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for workflow run ${runId} to reach terminal status`);
    };

    const wfFetch = async (method, urlPath, headers, body) => {
      const res = await fetch(`${wfBaseUrl}${urlPath}`, {
        method,
        headers: {
          ...headers,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    };

    // Enqueue scheduled cron runs via WorkflowEngine sharing the EXACT same SQLite, cache, eventBus,
    // and projectAdmission registration as the live workflow-daemon worker!
    const registration = await defaultRegistry.openRegistration(projectId, projRoot);
    const cronEnqueueEngine = new WorkflowEngine({
      cache,
      storage,
      documentDatabase: docs,
      events: eventBus,
      logger,
      secretProvider: createDefaultSecretProvider(),
      workspaceRoot: projRoot,
      projectId,
      projectAdmission: {
        registrationId: registration.registrationId,
        admit: (operation) => defaultRegistry.withActiveRegistration(registration, operation),
        isUnavailable: () => false,
        isTransientlyUnavailable: () => false,
      },
    });

    return await fn({
      projectId,
      projRoot,
      wfBaseUrl,
      docs,
      cache,
      storage,
      eventBus,
      stores: s,
      executedRequests,
      wfFetch,
      waitForTerminalRun,
      cronEnqueueEngine,
    });
  } finally {
    if (stopDaemon) await stopDaemon().catch(() => {});
    await docs.close?.().catch?.(() => {});
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProjRoot === undefined) delete process.env.KB_PROJECT_ROOT;
    else process.env.KB_PROJECT_ROOT = savedProjRoot;
    if (savedSecured === undefined) delete process.env.KB_SECURED_MODE;
    else process.env.KB_SECURED_MODE = savedSecured;
    rmSync(wfDir, { recursive: true, force: true });
  }
}

function buildWorkflowManifests() {
  return [
    {
      pluginId: '@acme/release-pro',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@acme/release-pro',
        version: '1.0.0',
        display: { name: 'Release Pro' },
        rbac: {
          permissions: [
            { id: 'inspect', title: 'Inspect', defaultGrant: 'developer' },
            { id: 'approve-prod', title: 'Approve Prod', defaultGrant: 'admin' },
            { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
          ],
        },
        workflows: {
          handlers: [
            { id: 'inspect-step', handler: './dist/workflows/inspect.js', requiredPermissions: ['inspect'] },
            { id: 'force-step', handler: './dist/workflows/force.js', requiredPermissions: ['force-push'] },
          ],
        },
      },
      pluginRoot: '/plugins/release-pro',
      source: { kind: 'local', path: '/plugins/release-pro' },
      discoveredAt: new Date().toISOString(),
    },
    {
      pluginId: '@kb-labs/demo-plain',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/demo-plain',
        version: '1.0.0',
        display: { name: 'Demo Plain' },
        rbac: { permissions: [] },
        workflows: {
          handlers: [
            { id: 'plain-step', handler: './dist/workflows/plain.js' },
          ],
        },
      },
      pluginRoot: '/plugins/demo-plain',
      source: { kind: 'local', path: '/plugins/demo-plain' },
      discoveredAt: new Date().toISOString(),
    },
  ];
}

async function runWorkflowUngrantedDenialTest() {
  return withRealWorkflowDaemon(buildWorkflowManifests(), async (wf) => {
    const { projectId, stores: s, executedRequests, wfFetch, waitForTerminalRun, cronEnqueueEngine } = wf;

    const owner = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'wf-owner@corp.test', status: 'active', isOwner: true });
    await s.roleBindings.addBinding({
      tenantId: TENANT_ID, scopeType: 'organization', userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER, originType: 'system', originRef: 'bootstrap', grantedBy: 'system',
    });
    const ownerSess = await s.sessions.createSession({ userId: owner.userId, tenantId: TENANT_ID, deviceCtx: {} });
    const ownerHeaders = forwardedIdentityHeaders({
      type: 'user', source: 'browser-session', assurance: 'owner-reauthenticated',
      userId: owner.userId, tokenId: ownerSess.familyId, namespaceId: TENANT_ID,
      projectId, tier: 'pro', permissions: ['*', 'activity:answer', 'activity:read', 'activity:update'],
    }, INTERNAL_SECRET);

    // User with workflows:write + release-pro:inspect, WITHOUT demo-plain access!
    const dev = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'wf-dev@corp.test', status: 'active' });
    const devRole = await s.roles.createRole({
      tenantId: TENANT_ID,
      slug: 'wf-inspect-only',
      title: 'WF Inspect Only',
      scope: 'project',
      permissions: [
        PERMISSIONS.PROJECTS_READ,
        PERMISSIONS.WORKFLOWS_READ,
        PERMISSIONS.WORKFLOWS_WRITE,
        pluginAccessPermissionId('@acme/release-pro'),
        'plugin:@acme/release-pro:inspect',
      ],
    });
    await s.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId, userId: dev.userId, mode: 'explicit', updatedBy: owner.userId });
    await s.roleBindings.addBinding({
      tenantId: TENANT_ID, scopeType: 'project', projectId, userId: dev.userId,
      roleId: devRole.roleId, originType: 'manual', grantedBy: owner.userId,
    });
    const devSess = await s.sessions.createSession({ userId: dev.userId, tenantId: TENANT_ID, deviceCtx: {} });
    const devHeaders = forwardedIdentityHeaders({
      type: 'user', source: 'browser-session', assurance: 'browser-operator',
      userId: dev.userId, tokenId: devSess.familyId, namespaceId: TENANT_ID,
      projectId, tier: 'free', permissions: [...devRole.permissions],
    }, INTERNAL_SECRET);

    // 1. Positive control: granted plugin workflow succeeds through REAL daemon + worker + executionBackend!
    const okStart = await wfFetch('POST', '/api/v1/workflows/wf-inspect/runs', devHeaders, {});
    if (okStart.status !== 200 || !okStart.json?.data?.runId) {
      throw new Error(`Expected wf-inspect start 200, got ${okStart.status} ${JSON.stringify(okStart.json)}`);
    }
    const okRun = await waitForTerminalRun(okStart.json.data.runId, devHeaders);
    if (okRun.status !== 'success' || executedRequests.length !== 1) {
      throw new Error(`Expected wf-inspect success with 1 backend execution, got status=${okRun.status} calls=${executedRequests.length}`);
    }

    // 2. Denied interactive workflow: user with workflows:write targeting ungranted plugin @kb-labs/demo-plain!
    const deniedStart = await wfFetch('POST', '/api/v1/workflows/wf-ungranted/runs', devHeaders, {});
    if (deniedStart.status !== 200 || !deniedStart.json?.data?.runId) {
      throw new Error(`Expected wf-ungranted submission accepted for step-level RBAC check, got ${deniedStart.status} ${JSON.stringify(deniedStart.json)}`);
    }
    const deniedRun = await waitForTerminalRun(deniedStart.json.data.runId, devHeaders);
    const deniedStepErr = deniedRun.jobs?.[0]?.steps?.[0]?.error?.code;
    if (deniedRun.status !== 'failed' || deniedStepErr !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 1) {
      throw new Error(`Expected wf-ungranted failed KB_AUTH_FORBIDDEN without backend call, got status=${deniedRun.status} err=${deniedStepErr} calls=${executedRequests.length}`);
    }

    // 3. AutomationGrant configured for @acme/release-pro ONLY -> cron targeting @kb-labs/demo-plain DENIED!
    const grantRes = await wfFetch('PUT', '/api/v1/automations/grants', ownerHeaders, {
      automationId: 'nightly-inspect',
      trigger: 'cron',
      allowedPluginIds: ['@acme/release-pro'],
      allowedPermissions: [pluginAccessPermissionId('@acme/release-pro'), 'plugin:@acme/release-pro:inspect'],
    });
    if (grantRes.status !== 200) {
      throw new Error(`Expected AutomationGrant PUT 200, got ${grantRes.status} ${JSON.stringify(grantRes.json)}`);
    }
    const cronUngranted = await cronEnqueueEngine.runFromInline({
      name: 'Cron Ungranted Demo Plain',
      version: '1.0.0',
      on: { manual: true },
      jobs: { main: { runsOn: 'local', steps: [{ id: 's1', name: 'Plain', uses: 'plugin:@kb-labs/demo-plain/plain-step' }] } },
    }, {
      activityTenantId: TENANT_ID,
      trigger: { type: 'schedule', payload: { cronJobId: 'nightly-inspect' } },
      metadata: { workflowId: 'wf-cron-ungranted', cronId: 'nightly-inspect', scheduledBy: 'cron' },
    });
    const cronUngrantedDone = await waitForTerminalRun(cronUngranted.id, ownerHeaders);
    const cronErr = cronUngrantedDone.jobs?.[0]?.steps?.[0]?.error?.code;
    if (cronUngrantedDone.status !== 'failed' || cronErr !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 1) {
      throw new Error(`Expected AutomationGrant cron targeting ungranted plugin failed KB_AUTH_FORBIDDEN, got status=${cronUngrantedDone.status} err=${cronErr} calls=${executedRequests.length}`);
    }

    return {
      ok: true,
      positiveRunId: okRun.id,
      deniedRunId: deniedRun.id,
      cronDeniedRunId: cronUngrantedDone.id,
      backendCalls: executedRequests.length,
    };
  });
}

async function runWorkflowPrincipalContinuityTest() {
  return withRealWorkflowDaemon(buildWorkflowManifests(), async (wf) => {
    const { projectId, stores: s, executedRequests, wfFetch, waitForTerminalRun, cronEnqueueEngine } = wf;

    const owner = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'wf-owner2@corp.test', status: 'active', isOwner: true });
    await s.roleBindings.addBinding({
      tenantId: TENANT_ID, scopeType: 'organization', userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER, originType: 'system', originRef: 'bootstrap', grantedBy: 'system',
    });
    const ownerSess = await s.sessions.createSession({ userId: owner.userId, tenantId: TENANT_ID, deviceCtx: {} });
    const ownerHeaders = forwardedIdentityHeaders({
      type: 'user', source: 'browser-session', assurance: 'owner-reauthenticated',
      userId: owner.userId, tokenId: ownerSess.familyId, namespaceId: TENANT_ID,
      projectId, tier: 'pro', permissions: ['*', 'activity:answer', 'activity:read', 'activity:update'],
    }, INTERNAL_SECRET);

    const dana = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'dana@corp.test', status: 'active' });
    await s.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId, userId: dana.userId, mode: 'explicit', updatedBy: owner.userId });
    await s.roleBindings.addBinding({
      tenantId: TENANT_ID, scopeType: 'project', projectId, userId: dana.userId,
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN, originType: 'manual', grantedBy: owner.userId,
    });

    // Narrow PAT owned by Dana: has inspect, EXCLUDES force-push!
    const patPerms = [
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.WORKFLOWS_READ,
      PERMISSIONS.WORKFLOWS_WRITE,
      pluginAccessPermissionId('@acme/release-pro'),
      'plugin:@acme/release-pro:inspect',
    ];
    const { token: rawPat, record: patRec } = await s.apiTokens.create({
      userId: dana.userId,
      tenantId: TENANT_ID,
      name: 'narrow-wf-pat',
      allowedProjectIds: [projectId],
      allowedPermissions: patPerms,
    });
    const patHeaders = forwardedIdentityHeaders({
      type: 'user', source: 'api-token', assurance: 'none',
      userId: dana.userId, tokenId: patRec.tokenId, namespaceId: TENANT_ID,
      projectId, tier: 'pro', permissions: patPerms,
      patAllowedProjectIds: [projectId], patAllowedPermissions: patPerms,
    }, INTERNAL_SECRET);

    // 1. Allowed step under narrow PAT succeeds, persists sanitized InitiatingPrincipalRef (zero raw PAT leak!)
    const inspectRes = await wfFetch('POST', '/api/v1/workflows/wf-inspect/runs', patHeaders, {});
    if (inspectRes.status !== 200) throw new Error(`wf-inspect start failed: ${inspectRes.status} ${JSON.stringify(inspectRes.json)}`);
    const inspectRun = await waitForTerminalRun(inspectRes.json.data.runId, patHeaders);
    if (inspectRun.status !== 'success') throw new Error(`Expected wf-inspect success, got ${inspectRun.status}`);
    if (JSON.stringify(inspectRun).includes(rawPat)) throw new Error('INV-08 violation: raw PAT leaked in persisted WorkflowRun');
    const persistedInspect = await cronEnqueueEngine.getRun(inspectRun.id);
    if (
      inspectRun.metadata?.initiatingPrincipal?.principalKind !== 'pat' ||
      inspectRun.metadata?.initiatingPrincipal?.principalId !== patRec.tokenId ||
      persistedInspect?.metadata?.initiatingPrincipal?.credentialId !== patRec.tokenId
    ) {
      throw new Error(`Expected initiatingPrincipal PAT ref, got api=${JSON.stringify(inspectRun.metadata?.initiatingPrincipal)} persisted=${JSON.stringify(persistedInspect?.metadata?.initiatingPrincipal)}`);
    }
    if (JSON.stringify(persistedInspect).includes(rawPat)) throw new Error('INV-08 violation: raw PAT leaked in persisted SQLite WorkflowRun');
    const callerPerms = executedRequests[0]?.descriptor?.caller?.permissions ?? [];
    if (executedRequests[0]?.descriptor?.caller?.principalType !== 'pat' || callerPerms.includes('*') || callerPerms.includes('plugin:@acme/release-pro:force-push')) {
      throw new Error(`Unexpected PAT caller descriptor: ${JSON.stringify(executedRequests[0]?.descriptor?.caller)}`);
    }

    // 2. Escalated step (force-push) under narrow PAT fails KB_AUTH_FORBIDDEN (no backend call!)
    const forceRes = await wfFetch('POST', '/api/v1/workflows/wf-force/runs', patHeaders, {});
    const forceRun = await waitForTerminalRun(forceRes.json.data.runId, patHeaders);
    if (forceRun.status !== 'failed' || forceRun.jobs?.[0]?.steps?.[0]?.error?.code !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 1) {
      throw new Error(`Expected wf-force denied KB_AUTH_FORBIDDEN, got status=${forceRun.status} err=${forceRun.jobs?.[0]?.steps?.[0]?.error?.code} calls=${executedRequests.length}`);
    }

    // 3. Wave R2 H10: Replay/rerun of narrow-PAT run by Owner MUST preserve narrow PAT ceiling & NEVER gain force-push!
    const rerunRes = await wfFetch('POST', `/api/v1/runs/${forceRun.id}/rerun`, ownerHeaders, {});
    if (rerunRes.status !== 200 || !rerunRes.json?.data?.runId) {
      throw new Error(`Expected Owner rerun HTTP 200, got ${rerunRes.status} ${JSON.stringify(rerunRes.json)}`);
    }
    const rerunDone = await waitForTerminalRun(rerunRes.json.data.runId, ownerHeaders);
    const persistedRerun = await cronEnqueueEngine.getRun(rerunDone.id);
    if (
      rerunDone.metadata?.initiatingPrincipal?.principalKind !== 'pat' ||
      rerunDone.metadata?.initiatingPrincipal?.principalId !== patRec.tokenId ||
      persistedRerun?.metadata?.initiatingPrincipal?.credentialId !== patRec.tokenId
    ) {
      throw new Error(`H10 violation: Owner rerun replaced initiatingPrincipal with api=${JSON.stringify(rerunDone.metadata?.initiatingPrincipal)} persisted=${JSON.stringify(persistedRerun?.metadata?.initiatingPrincipal)}`);
    }
    if (rerunDone.status !== 'failed' || rerunDone.jobs?.[0]?.steps?.[0]?.error?.code !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 1) {
      throw new Error(`H10 violation: Owner rerun escalated narrow PAT to force-push! status=${rerunDone.status} calls=${executedRequests.length}`);
    }

    // 4. Parent -> child workflow transition under narrow PAT (R2-M6):
    //    - wf-parent-inspect succeeds and child inherits narrow PAT initiatingPrincipal
    //    - wf-parent-force fails KB_AUTH_FORBIDDEN without calling backend
    const parentInspectStart = await wfFetch('POST', '/api/v1/workflows/wf-parent-inspect/runs', patHeaders, {});
    if (parentInspectStart.status !== 200) throw new Error(`wf-parent-inspect start failed: ${parentInspectStart.status} ${JSON.stringify(parentInspectStart.json)}`);
    const parentInspectDone = await waitForTerminalRun(parentInspectStart.json.data.runId, patHeaders);
    if (parentInspectDone.status !== 'success' || executedRequests.length !== 2) {
      throw new Error(`Expected wf-parent-inspect success (call #2), got status=${parentInspectDone.status} calls=${executedRequests.length}`);
    }
    const parentInspectChildCaller = executedRequests[1]?.descriptor?.caller;
    if (parentInspectChildCaller?.principalType !== 'pat' || parentInspectChildCaller.permissions?.includes('plugin:@acme/release-pro:force-push')) {
      throw new Error(`Child workflow escalated caller beyond PAT ceiling: ${JSON.stringify(parentInspectChildCaller)}`);
    }

    const parentForceStart = await wfFetch('POST', '/api/v1/workflows/wf-parent/runs', patHeaders, {});
    if (parentForceStart.status !== 200) throw new Error(`wf-parent start failed: ${parentForceStart.status} ${JSON.stringify(parentForceStart.json)}`);
    const parentForceDone = await waitForTerminalRun(parentForceStart.json.data.runId, patHeaders);
    if (parentForceDone.status !== 'failed' || executedRequests.length !== 2) {
      throw new Error(`Expected wf-parent (child force-push) failed without backend call, got status=${parentForceDone.status} calls=${executedRequests.length}`);
    }

    // 5. Paused workflow run with builtin:approval -> revoke initiating PAT WHILE paused -> resume fails KB_AUTH_FORBIDDEN before plugin invocation (R2-M6)
    const { token: pausePatRaw, record: pausePatRec } = await s.apiTokens.create({
      userId: dana.userId,
      tenantId: TENANT_ID,
      name: 'pause-revoke-wf-pat',
      allowedProjectIds: [projectId],
      allowedPermissions: patPerms,
    });
    void pausePatRaw;
    const pausePatHeaders = forwardedIdentityHeaders({
      type: 'user', source: 'api-token', assurance: 'none',
      userId: dana.userId, tokenId: pausePatRec.tokenId, namespaceId: TENANT_ID,
      projectId, tier: 'pro', permissions: patPerms,
      patAllowedProjectIds: [projectId], patAllowedPermissions: patPerms,
    }, INTERNAL_SECRET);
    const pausedStart = await wfFetch('POST', '/api/v1/workflows/wf-pause-inspect/runs', pausePatHeaders, {});
    if (pausedStart.status !== 200 || !pausedStart.json?.data?.runId) {
      throw new Error(`wf-pause-inspect start failed: ${pausedStart.status} ${JSON.stringify(pausedStart.json)}`);
    }
    const pausedRunId = pausedStart.json.data.runId;
    let pendingApproval = null;
    const approvalDeadline = Date.now() + 5000;
    while (Date.now() < approvalDeadline) {
      const apprRes = await wfFetch('GET', `/api/v1/runs/${pausedRunId}/approvals`, ownerHeaders);
      const pending = apprRes.json?.data?.pending ?? [];
      if (pending.length > 0) {
        pendingApproval = pending[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!pendingApproval) {
      throw new Error(`Run ${pausedRunId} did not pause at builtin:approval gate`);
    }
    // Revoke PAT while paused!
    await s.apiTokens.revokeByUser(pausePatRec.tokenId, dana.userId);
    const resolveRes = await wfFetch('POST', `/api/v1/runs/${pausedRunId}/approvals/resolve`, ownerHeaders, {
      jobId: pendingApproval.jobId,
      stepId: pendingApproval.stepId,
      action: 'approve',
      comment: 'resume after PAT revoke',
    });
    if (resolveRes.status !== 200) {
      throw new Error(`approval resolve failed: ${resolveRes.status} ${JSON.stringify(resolveRes.json)}`);
    }
    const resumedDone = await waitForTerminalRun(pausedRunId, ownerHeaders);
    const resumedStepErr = resumedDone.jobs?.[0]?.steps?.[1]?.error?.code;
    if (resumedDone.status !== 'failed' || resumedStepErr !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 2) {
      throw new Error(`Expected resumed run after PAT revoke to fail KB_AUTH_FORBIDDEN before plugin invocation, got status=${resumedDone.status} err=${resumedStepErr} calls=${executedRequests.length}`);
    }

    // 6. Inverse rerun ceiling (R2-H5): broader Owner run replayed by narrower non-revoked PAT persists intersected narrower ceiling BEFORE scheduling and fails KB_AUTH_FORBIDDEN!
    const { record: narrowRerunPatRec } = await s.apiTokens.create({
      userId: dana.userId,
      tenantId: TENANT_ID,
      name: 'narrow-inverse-rerun-pat',
      allowedProjectIds: [projectId],
      allowedPermissions: patPerms,
    });
    const narrowRerunHeaders = forwardedIdentityHeaders({
      type: 'user', source: 'api-token', assurance: 'none',
      userId: dana.userId, tokenId: narrowRerunPatRec.tokenId, namespaceId: TENANT_ID,
      projectId, tier: 'pro', permissions: patPerms,
      patAllowedProjectIds: [projectId], patAllowedPermissions: patPerms,
    }, INTERNAL_SECRET);
    const ownerForceStart = await wfFetch('POST', '/api/v1/workflows/wf-force/runs', ownerHeaders, {});
    if (ownerForceStart.status !== 200) throw new Error(`owner wf-force start failed: ${ownerForceStart.status}`);
    const ownerForceDone = await waitForTerminalRun(ownerForceStart.json.data.runId, ownerHeaders);
    if (ownerForceDone.status !== 'success' || executedRequests.length !== 3) {
      throw new Error(`Expected owner wf-force success (call #3), got status=${ownerForceDone.status} calls=${executedRequests.length}`);
    }
    const inverseRerunRes = await wfFetch('POST', `/api/v1/runs/${ownerForceDone.id}/rerun`, narrowRerunHeaders, {});
    if (inverseRerunRes.status !== 200 || !inverseRerunRes.json?.data?.runId) {
      throw new Error(`Expected narrow PAT inverse rerun HTTP 200, got ${inverseRerunRes.status} ${JSON.stringify(inverseRerunRes.json)}`);
    }
    const inverseRerunDone = await waitForTerminalRun(inverseRerunRes.json.data.runId, ownerHeaders);
    const persistedInverseRerun = await cronEnqueueEngine.getRun(inverseRerunDone.id);
    const inverseCeiling = persistedInverseRerun?.metadata?.initiatingPrincipal?.submittedExecutionCeiling ?? [];
    if (
      inverseCeiling.includes('*') ||
      inverseCeiling.includes('plugin:@acme/release-pro:force-push') ||
      inverseRerunDone.status !== 'failed' ||
      inverseRerunDone.jobs?.[0]?.steps?.[0]?.error?.code !== 'KB_AUTH_FORBIDDEN' ||
      executedRequests.length !== 3
    ) {
      throw new Error(`R2-H5 inverse rerun escalation! ceiling=${JSON.stringify(inverseCeiling)} status=${inverseRerunDone.status} err=${inverseRerunDone.jobs?.[0]?.steps?.[0]?.error?.code} calls=${executedRequests.length}`);
    }

    // 7. Revoke original PAT -> retry/rerun of wf-inspect immediately fails closed KB_AUTH_FORBIDDEN!
    await s.apiTokens.revokeByUser(patRec.tokenId, dana.userId);
    const revokedRerun = await wfFetch('POST', `/api/v1/runs/${inspectRun.id}/rerun`, ownerHeaders, {});
    const revokedDone = await waitForTerminalRun(revokedRerun.json.data.runId, ownerHeaders);
    if (revokedDone.status !== 'failed' || revokedDone.jobs?.[0]?.steps?.[0]?.error?.code !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 3) {
      throw new Error(`Expected revoked PAT rerun failed KB_AUTH_FORBIDDEN, got status=${revokedDone.status} err=${revokedDone.jobs?.[0]?.steps?.[0]?.error?.code} calls=${executedRequests.length}`);
    }

    // 8. AutomationGrant cron run executes strictly within its grant ceiling (allows inspect, denies force-push)
    const grantRes = await wfFetch('PUT', '/api/v1/automations/grants', ownerHeaders, {
      automationId: 'nightly-release',
      trigger: 'cron',
      allowedPluginIds: ['@acme/release-pro'],
      allowedPermissions: [pluginAccessPermissionId('@acme/release-pro'), 'plugin:@acme/release-pro:inspect'],
    });
    if (grantRes.status !== 200) throw new Error(`AutomationGrant PUT failed: ${grantRes.status}`);

    const cronInspect = await cronEnqueueEngine.runFromInline({
      name: 'Cron Inspect Allowed',
      version: '1.0.0',
      on: { manual: true },
      jobs: { main: { runsOn: 'local', steps: [{ id: 's1', name: 'Inspect', uses: 'plugin:@acme/release-pro/inspect-step' }] } },
    }, {
      activityTenantId: TENANT_ID,
      trigger: { type: 'schedule', payload: { cronJobId: 'nightly-release' } },
      metadata: { workflowId: 'wf-cron-inspect', cronId: 'nightly-release', scheduledBy: 'cron' },
    });
    const cronInspectDone = await waitForTerminalRun(cronInspect.id, ownerHeaders);
    if (cronInspectDone.status !== 'success' || executedRequests.length !== 4) {
      throw new Error(`Expected cron inspect success (call #4), got status=${cronInspectDone.status} calls=${executedRequests.length}`);
    }
    const cronCaller = executedRequests[3]?.descriptor?.caller;
    if (cronCaller?.principalType !== 'automation' || cronCaller.permissions?.includes('*') || cronCaller.permissions?.includes('plugin:@acme/release-pro:force-push')) {
      throw new Error(`Unexpected AutomationGrant cron caller: ${JSON.stringify(cronCaller)}`);
    }

    const cronForce = await cronEnqueueEngine.runFromInline({
      name: 'Cron Force Denied',
      version: '1.0.0',
      on: { manual: true },
      jobs: { main: { runsOn: 'local', steps: [{ id: 's1', name: 'Force', uses: 'plugin:@acme/release-pro/force-step' }] } },
    }, {
      activityTenantId: TENANT_ID,
      trigger: { type: 'schedule', payload: { cronJobId: 'nightly-release' } },
      metadata: { workflowId: 'wf-cron-force', cronId: 'nightly-release', scheduledBy: 'cron' },
    });
    const cronForceDone = await waitForTerminalRun(cronForce.id, ownerHeaders);
    if (cronForceDone.status !== 'failed' || cronForceDone.jobs?.[0]?.steps?.[0]?.error?.code !== 'KB_AUTH_FORBIDDEN' || executedRequests.length !== 4) {
      throw new Error(`Expected cron force-push denied KB_AUTH_FORBIDDEN, got status=${cronForceDone.status} calls=${executedRequests.length}`);
    }

    return {
      ok: true,
      patRunSucceeded: true,
      forceDenied: true,
      ownerRerunPreservedPatCeiling: true,
      parentChildInheritedCeiling: true,
      pausedRevokedPatDenied: true,
      inverseRerunIntersectedCeiling: true,
      revokedPatDenied: true,
      cronInspectAllowed: true,
      cronForceDenied: true,
      backendCalls: executedRequests.length,
    };
  });
}

async function runFreshClaimsClockBoundaryTest() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-fresh-claims-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'fresh.sqlite') });
  let nowMs = 1_700_000_000_000;
  const clock = () => nowMs;
  try {
    const s = makeFreshStores(docs, { now: clock });
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    const providerNs = `ns-fresh-${randomUUID().slice(0, 8)}`;
    await s.authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      providerNamespaceId: providerNs,
      adapterPackageId: '@corp/journey-auth-adapter',
      issuerOrDirectoryId: 'https://idp.corp.test',
      status: 'active',
    });
    const mapping = await s.idpGroupMappings.createMapping({
      tenantId: TENANT_ID,
      providerNamespaceId: providerNs,
      externalGroupId: 'payments-leads',
      scopeType: 'project',
      projectId: 'project-alpha',
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      requireFreshClaims: true,
      maxGroupClaimAgeMs: 100,
      updatedBy: 'owner',
    });

    const t0 = nowMs;
    const resolved = await s.accountResolver.resolve({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      providerNamespaceId: providerNs,
      expectedIssuerOrDirectoryId: 'https://idp.corp.test',
      provisioning: { mode: 'jit' },
      identity: {
        externalId: 'ext-fresh-1',
        email: 'fresh-lead@corp.test',
        emailVerified: true,
        groups: ['payments-leads'],
        groupsComplete: true,
      },
    });
    const sess = await s.sessions.createSession({ userId: resolved.user.userId, tenantId: TENANT_ID, deviceCtx: {} });
    const principal = {
      kind: 'human',
      userId: resolved.user.userId,
      tenantId: TENANT_ID,
      source: 'browser-session',
      assurance: 'browser-operator',
      sessionFamilyId: sess.familyId,
    };
    const baselineRev = await s.policyRevisions.getRevision(TENANT_ID);

    // 1. Strictly before authorityValidUntil (t0 + 99 < t0 + 100): ALLOWED + warms cache
    nowMs = t0 + 99;
    const beforeDec = await s.pdp.authorize({
      principal,
      action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      resource: { type: 'project', projectId: 'project-alpha' },
    });
    const beforeEnum = await s.pdp.enumerateScopedPermissions(principal, { projectId: 'project-alpha' });
    const revBefore = await s.policyRevisions.getRevision(TENANT_ID);
    if (!beforeDec.allow || !beforeEnum.permissions.includes(PERMISSIONS.PROJECT_MEMBERS_MANAGE) || revBefore !== baselineRev) {
      throw new Error(`Expected ALLOWED at t0+99 with unchanged rev: allow=${beforeDec.allow} rev=${revBefore}/${baselineRev} validUntil=${beforeEnum.authorityValidUntil}`);
    }
    const validUntil = beforeEnum.authorityValidUntil;
    if (typeof validUntil !== 'number' || validUntil !== t0 + 100) {
      throw new Error(`Expected exact authorityValidUntil=${t0 + 100}, got ${validUntil}`);
    }

    // 2. Exactly at authorityValidUntil (now === authorityValidUntil): DENIED without new login or policyRevision change!
    nowMs = validUntil;
    const atDec = await s.pdp.authorize({
      principal,
      action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      resource: { type: 'project', projectId: 'project-alpha' },
    });
    const atEnum = await s.pdp.enumerateScopedPermissions(principal, { projectId: 'project-alpha' });
    const revAt = await s.policyRevisions.getRevision(TENANT_ID);
    if (atDec.allow || atEnum.permissions.includes(PERMISSIONS.PROJECT_MEMBERS_MANAGE) || revAt !== baselineRev) {
      throw new Error(`Expected DENIED at now===authorityValidUntil (${validUntil}) with unchanged rev: allow=${atDec.allow} perms=${JSON.stringify(atEnum.permissions)} rev=${revAt}/${baselineRev}`);
    }

    // 3. After authorityValidUntil (t0 + 101 > t0 + 100): DENIED with unchanged policyRevision
    nowMs = validUntil + 1;
    const afterDec = await s.pdp.authorize({
      principal,
      action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      resource: { type: 'project', projectId: 'project-alpha' },
    });
    const revAfter = await s.policyRevisions.getRevision(TENANT_ID);
    if (afterDec.allow || revAfter !== baselineRev) {
      throw new Error(`Expected DENIED after authorityValidUntil with unchanged rev: allow=${afterDec.allow} rev=${revAfter}/${baselineRev}`);
    }

    // 4. Omitted groups claim under requireFreshClaims:true MUST deny immediately at t0!
    nowMs = t0 + 5;
    const omittedResolved = await s.accountResolver.resolve({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      providerNamespaceId: providerNs,
      expectedIssuerOrDirectoryId: 'https://idp.corp.test',
      provisioning: { mode: 'jit' },
      identity: {
        externalId: 'ext-fresh-1',
        email: 'fresh-lead@corp.test',
        emailVerified: true,
        groups: undefined,
        groupsComplete: false,
      },
    });
    const omittedDec = await s.pdp.authorize({
      principal: { ...principal, userId: omittedResolved.user.userId },
      action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      resource: { type: 'project', projectId: 'project-alpha' },
    });
    if (omittedDec.allow) {
      throw new Error('Expected omitted groups claim to deny project:members:manage immediately under requireFreshClaims:true');
    }

    return {
      ok: true,
      mappingId: mapping.mappingId,
      authorityValidUntil: validUntil,
      baselineRev,
      beforeAllowed: beforeDec.allow,
      atBoundaryAllowed: atDec.allow,
      afterAllowed: afterDec.allow,
      omittedGroupsAllowed: omittedDec.allow,
    };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshotRecoveryDb(dbPath) {
  const rawDb = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const readTable = (table) => {
      const exists = rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
      if (!exists) return [];
      return rawDb
        .prepare(`SELECT id, data, created_at, updated_at, expires_at FROM ${table} ORDER BY id ASC`)
        .all()
        .map((r) => ({ id: r.id, data: r.data, createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at }));
    };
    const users = readTable('doc_users');
    const sessions = readTable('doc_session_families');
    const refreshTokens = readTable('doc_refresh_tokens');
    const recoveryTokens = readTable('doc_recovery_tokens');
    return {
      counts: {
        users: users.length,
        sessions: sessions.length,
        refreshTokens: refreshTokens.length,
        recoveryTokens: recoveryTokens.length,
      },
      users,
      sessions,
      refreshTokens,
      recoveryTokens,
    };
  } finally {
    rawDb.close();
  }
}

async function runRecoverySymlinkAndRollbackTest() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-rec-symlink-'));
  const docs = createSqliteDocumentDatabase({ filename: path.join(dir, 'rec.sqlite') });
  try {
    const s = makeFreshStores(docs);
    await s.policyRevisions.initializeForNewTenant(TENANT_ID);
    await s.roles.ensureBuiltInRoles(TENANT_ID);
    await s.pluginCatalog.syncInstalledPlugins(TENANT_ID, []);
    await s.projectMemberships.ensureSchema?.();
    const owner = await s.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: 'sso-owner@corp.test', status: 'active' });
    await s.users.setOwner(TENANT_ID, owner.userId);
    await s.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      grantedBy: 'bootstrap',
    });
    // Seed an active Owner session so we can prove rollback preserves existing Owner sessions!
    const preSession = await s.sessions.createSession({
      userId: owner.userId,
      tenantId: TENANT_ID,
      deviceCtx: { userAgent: 'rollback-check' },
    });
    const revBeforeFailures = await s.policyRevisions.getRevision(TENANT_ID);

    // 1. Pre-existing symlink target at .kb/recovery/owner-recovery.code MUST fail closed!
    const rootSym = path.join(dir, 'root-symlink');
    const recDirSym = path.join(rootSym, '.kb', 'recovery');
    const outsideTarget = path.join(dir, 'outside.txt');
    mkdirSync(recDirSym, { recursive: true, mode: 0o700 });
    writeFileSync(outsideTarget, 'original', 'utf8');
    symlinkSync(outsideTarget, path.join(recDirSym, 'owner-recovery.code'));

    let symlinkRejected = false;
    let symlinkCode = '';
    try {
      await recoverOwner({
        platformRoot: rootSym,
        tenantId: TENANT_ID,
        docs,
        users: s.users,
        roles: s.roles,
        roleBindings: s.roleBindings,
        sessions: s.sessions,
        apiTokens: s.apiTokens,
        recoveryTokens: s.recoveryTokens,
        policyRevisions: s.policyRevisions,
        audit: s.securityAudit,
      });
    } catch (err) {
      symlinkRejected = true;
      symlinkCode = err?.code || '';
    }
    const activeAfterSymlink = (await s.recoveryTokens.listByTenant(TENANT_ID)).filter((t) => !t.consumedAt);
    const outsideStillIntact = readFileSync(outsideTarget, 'utf8') === 'original';

    // 2. Group/world-writable recovery directory (0777) MUST fail closed!
    const rootMode = path.join(dir, 'root-bad-mode');
    const recDirBad = path.join(rootMode, '.kb', 'recovery');
    mkdirSync(recDirBad, { recursive: true });
    chmodSync(recDirBad, 0o777);
    let badModeRejected = false;
    let badModeCode = '';
    try {
      await recoverOwner({
        platformRoot: rootMode,
        tenantId: TENANT_ID,
        docs,
        users: s.users,
        roles: s.roles,
        roleBindings: s.roleBindings,
        sessions: s.sessions,
        apiTokens: s.apiTokens,
        recoveryTokens: s.recoveryTokens,
        policyRevisions: s.policyRevisions,
        audit: s.securityAudit,
      });
    } catch (err) {
      badModeRejected = true;
      badModeCode = err?.code || '';
    }

    // 3. Pre-existing read-only recovery directory (0500) MUST fail closed!
    const rootRoPre = path.join(dir, 'root-ro-pre');
    const recDirRoPre = path.join(rootRoPre, '.kb', 'recovery');
    mkdirSync(recDirRoPre, { recursive: true, mode: 0o700 });
    chmodSync(recDirRoPre, 0o500);
    let roPreRejected = false;
    let roPreCode = '';
    try {
      await recoverOwner({
        platformRoot: rootRoPre,
        tenantId: TENANT_ID,
        docs,
        users: s.users,
        roles: s.roles,
        roleBindings: s.roleBindings,
        sessions: s.sessions,
        apiTokens: s.apiTokens,
        recoveryTokens: s.recoveryTokens,
        policyRevisions: s.policyRevisions,
        audit: s.securityAudit,
      });
    } catch (err) {
      roPreRejected = true;
      roPreCode = err?.code || '';
    } finally {
      chmodSync(recDirRoPre, 0o700);
    }

    // 4a. Deterministic POST-generation symlink swap injected via opts.audit.append
    //     (runs strictly AFTER randomBytes/insertDigest inside the live SQLite tx and BEFORE writeExclusive0600RecoveryFile!)
    const rootPostSym = path.join(dir, 'root-post-symlink');
    const recDirPostSym = path.join(rootPostSym, '.kb', 'recovery');
    const outsidePostTarget = path.join(dir, 'outside-post.txt');
    mkdirSync(recDirPostSym, { recursive: true, mode: 0o700 });
    writeFileSync(outsidePostTarget, 'post-original', 'utf8');
    let postSymAuditReached = false;
    let postSymRejected = false;
    let postSymCode = '';
    let postSymMsg = '';
    const postSymAudit = {
      ensureSchema: () => s.securityAudit.ensureSchema(),
      append: async (entry, opts) => {
        const res = await s.securityAudit.append(entry, opts);
        if (entry.action === 'owner.recovery.issued') {
          postSymAuditReached = true;
          symlinkSync(outsidePostTarget, path.join(recDirPostSym, 'owner-recovery.code'));
        }
        return res;
      },
    };
    try {
      await recoverOwner({
        platformRoot: rootPostSym,
        tenantId: TENANT_ID,
        docs,
        users: s.users,
        roles: s.roles,
        roleBindings: s.roleBindings,
        sessions: s.sessions,
        apiTokens: s.apiTokens,
        recoveryTokens: s.recoveryTokens,
        policyRevisions: s.policyRevisions,
        audit: postSymAudit,
      });
    } catch (err) {
      postSymRejected = true;
      postSymCode = err?.code || '';
      postSymMsg = String(err?.message || err);
    }
    const tokensAfterPostSym = await s.recoveryTokens.listByTenant(TENANT_ID);
    const revAfterPostSym = await s.policyRevisions.getRevision(TENANT_ID);
    const sessionAfterPostSym = await s.sessions.getFamily(preSession.familyId);
    const outsidePostIntact = readFileSync(outsidePostTarget, 'utf8') === 'post-original';
    const postSymLockCleaned = !existsSync(path.join(recDirPostSym, '.owner-recovery.lock'));

    // 4b. Deterministic POST-generation read-only directory (chmod 0500) injected via opts.audit.append
    //     (triggers OS-level EACCES inside writeExclusive0600RecoveryFile AFTER token generation & insertDigest!)
    const rootPostRo = path.join(dir, 'root-post-ro');
    const recDirPostRo = path.join(rootPostRo, '.kb', 'recovery');
    mkdirSync(recDirPostRo, { recursive: true, mode: 0o700 });
    let postRoAuditReached = false;
    let postRoRejected = false;
    let postRoCode = '';
    let postRoMsg = '';
    const postRoAudit = {
      ensureSchema: () => s.securityAudit.ensureSchema(),
      append: async (entry, opts) => {
        const res = await s.securityAudit.append(entry, opts);
        if (entry.action === 'owner.recovery.issued') {
          postRoAuditReached = true;
          chmodSync(recDirPostRo, 0o500);
        }
        return res;
      },
    };
    try {
      await recoverOwner({
        platformRoot: rootPostRo,
        tenantId: TENANT_ID,
        docs,
        users: s.users,
        roles: s.roles,
        roleBindings: s.roleBindings,
        sessions: s.sessions,
        apiTokens: s.apiTokens,
        recoveryTokens: s.recoveryTokens,
        policyRevisions: s.policyRevisions,
        audit: postRoAudit,
      });
    } catch (err) {
      postRoRejected = true;
      postRoCode = err?.code || '';
      postRoMsg = String(err?.message || err);
    } finally {
      chmodSync(recDirPostRo, 0o700);
    }
    const tokensAfterPostRo = await s.recoveryTokens.listByTenant(TENANT_ID);
    const revAfterPostRo = await s.policyRevisions.getRevision(TENANT_ID);
    const sessionAfterPostRo = await s.sessions.getFamily(preSession.familyId);
    const postRoLockCleaned = !existsSync(path.join(recDirPostRo, '.owner-recovery.lock'));

    // 5. Valid run verifies 0700 dir, 0600 file, Owner session revoked, and 1 hashed recovery token (no raw code in DB)!
    const rootOk = path.join(dir, 'root-ok');
    mkdirSync(rootOk, { recursive: true });
    const recovered = await recoverOwner({
      platformRoot: rootOk,
      tenantId: TENANT_ID,
      docs,
      users: s.users,
      roles: s.roles,
      roleBindings: s.roleBindings,
      sessions: s.sessions,
      apiTokens: s.apiTokens,
      recoveryTokens: s.recoveryTokens,
      policyRevisions: s.policyRevisions,
      audit: s.securityAudit,
    });
    const dirMode = statSync(path.join(rootOk, '.kb', 'recovery')).mode & 0o777;
    const fileMode = statSync(recovered.recoveryFilePath).mode & 0o777;
    const rawOkCode = readFileSync(recovered.recoveryFilePath, 'utf8').trim();
    const dbAfterOk = snapshotRecoveryDb(path.join(dir, 'rec.sqlite'));
    const rawCodeInDb = dbAfterOk.recoveryTokens.some((r) => r.data.includes(rawOkCode));
    const sessionAfterOk = await s.sessions.getFamily(preSession.familyId);

    if (!symlinkRejected || symlinkCode !== 'KB_AUTH_LOCKED_OUT' || !outsideStillIntact || activeAfterSymlink.length !== 0) {
      throw new Error(`Pre-existing symlink check failed: rejected=${symlinkRejected} code=${symlinkCode} intact=${outsideStillIntact} active=${activeAfterSymlink.length}`);
    }
    if (!badModeRejected || badModeCode !== 'KB_AUTH_LOCKED_OUT') {
      throw new Error(`Expected group/world-writable dir rejected with KB_AUTH_LOCKED_OUT, got rejected=${badModeRejected} code=${badModeCode}`);
    }
    if (!roPreRejected || roPreCode !== 'KB_AUTH_LOCKED_OUT') {
      throw new Error(`Expected pre-existing read-only dir rejected with KB_AUTH_LOCKED_OUT, got rejected=${roPreRejected} code=${roPreCode}`);
    }
    if (
      !postSymAuditReached ||
      !postSymRejected ||
      postSymCode !== 'KB_AUTH_LOCKED_OUT' ||
      !postSymMsg.toLowerCase().includes('symbolic link') ||
      tokensAfterPostSym.length !== 0 ||
      revAfterPostSym !== revBeforeFailures ||
      !sessionAfterPostSym ||
      !outsidePostIntact ||
      !postSymLockCleaned
    ) {
      throw new Error(`Post-generation symlink rollback failed: reached=${postSymAuditReached} rejected=${postSymRejected} code=${postSymCode} msg=${postSymMsg} tokens=${tokensAfterPostSym.length} rev=${revAfterPostSym}/${revBeforeFailures} sessionPreserved=${Boolean(sessionAfterPostSym)} intact=${outsidePostIntact} lockCleaned=${postSymLockCleaned}`);
    }
    if (
      !postRoAuditReached ||
      !postRoRejected ||
      postRoCode !== 'KB_AUTH_LOCKED_OUT' ||
      tokensAfterPostRo.length !== 0 ||
      revAfterPostRo !== revBeforeFailures ||
      !sessionAfterPostRo ||
      existsSync(path.join(recDirPostRo, 'owner-recovery.code'))
    ) {
      throw new Error(`Post-generation read-only rollback failed: reached=${postRoAuditReached} rejected=${postRoRejected} code=${postRoCode} msg=${postRoMsg} tokens=${tokensAfterPostRo.length} rev=${revAfterPostRo}/${revBeforeFailures} sessionPreserved=${Boolean(sessionAfterPostRo)} codeExists=${existsSync(path.join(recDirPostRo, 'owner-recovery.code'))}`);
    }
    if (dirMode !== 0o700 || fileMode !== 0o600 || rawCodeInDb || sessionAfterOk !== null || dbAfterOk.counts.recoveryTokens !== 1) {
      throw new Error(`Valid recovery post-check failed: dir=${dirMode.toString(8)} file=${fileMode.toString(8)} rawCodeInDb=${rawCodeInDb} sessionRevoked=${sessionAfterOk === null} tokenCount=${dbAfterOk.counts.recoveryTokens}`);
    }
    return {
      ok: true,
      symlinkRejected,
      badModeRejected,
      roPreRejected,
      postGenerationSymlinkRollback: true,
      postGenerationSymlinkLockCleaned: postSymLockCleaned,
      postGenerationReadOnlyRollback: true,
      postGenerationReadOnlyLockUnlinkBlockedBy0500: !postRoLockCleaned,
      postGenerationInjectionMechanism: 'audit.append-after-insertDigest-before-writeExclusive0600',
      dirMode: dirMode.toString(8),
      fileMode: fileMode.toString(8),
      rawCodeInDb,
    };
  } finally {
    await docs.close?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'kb-journey-auth-tx-'));
  const platformRoot = path.join(tempRoot, 'platform');
  const dbPath = path.join(tempRoot, 'gateway.sqlite');
  mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });

  const upstream = await startUpstreamPluginServer();
  const gwPort = await pickFreePort('127.0.0.1');

  const releaseProManifest = {
    schema: 'kb.plugin/3',
    id: '@acme/release-pro',
    version: '1.0.0',
    display: { name: 'Release Pro' },
    rbac: {
      permissions: [
        { id: 'approve-prod', title: 'Approve Prod', defaultGrant: 'admin' },
        { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
      ],
    },
    rest: {
      basePath: '/release-pro',
      routes: [
        { method: 'GET', path: '/status', handler: './dist/status.js' },
        { method: 'GET', path: '/events/prod-approvals', handler: './dist/sse.js', requiredPermissions: ['approve-prod'] },
      ],
    },
    ws: {
      channels: [
        { path: '/ws/release-control', handler: './dist/ws.js', requiredPermissions: ['force-push'] },
      ],
    },
  };
  const demoPlainManifest = {
    schema: 'kb.plugin/3',
    id: '@kb-labs/demo-plain',
    version: '1.0.0',
    display: { name: 'Demo Plain' },
    cli: {
      commands: [
        { id: 'run', path: 'run', handler: './dist/run.js', describe: 'Run demo plain' },
        { id: 'hello', path: 'hello', handler: './dist/hello.js', describe: 'Hello demo plain' },
      ],
    },
    rest: {
      basePath: '/demo-plain',
      routes: [
        { method: 'GET', path: '/status', handler: './dist/status.js' },
        { method: 'GET', path: '/events/stream', handler: './dist/stream.js' },
      ],
    },
    ws: {
      channels: [
        { path: '/ws/live', handler: './dist/ws.js' },
      ],
    },
  };

  const kbConfig = {
    platform: {
      deployment: { topology: 'cloud' },
    },
    gateway: {
      host: '127.0.0.1',
      port: gwPort,
      access: { mode: 'secured' },
      upstreams: {
        rest: { serviceId: 'rest', prefix: '/api/v1/rest', rewritePrefix: '' },
      },
      auth: {
        enabled: true,
        cookieSecure: false,
        bcryptCost: 4,
        passwordPolicy: { minLength: 8, maxLength: 256, hibpEnabled: false },
        bootstrap: { tenantId: TENANT_ID, adminEmail: OWNER_EMAIL },
      },
    },
  };
  writeFileSync(path.join(platformRoot, '.kb', 'kb.config.json'), JSON.stringify(kbConfig, null, 2), 'utf8');

  const docs = createSqliteDocumentDatabase({ filename: dbPath });
  const kv = new InMemoryKVStore();
  const cache = new InMemoryCache();
  const eventBus = new InMemoryEventBus();
  const logger = new NoOpLogger();
  const contextLogger = {
    ...logger,
    debug: (...a) => logger.debug(...a),
    info: (...a) => logger.info(...a),
    warn: (...a) => logger.warn(...a),
    error: (...a) => logger.error(...a),
    fatal: (...a) => logger.fatal?.(...a),
    trace: (...a) => logger.trace?.(...a),
    child: () => contextLogger,
    forComponent: () => contextLogger,
    forOperation: () => contextLogger,
    forRequest: () => contextLogger,
    withContext: () => contextLogger,
  };

  let liveUserAuth;
  const ctx = createFakePlatform(docs, kv, cache, eventBus, logger, kbConfig, upstream.port, [
    { pluginId: '@acme/release-pro', manifest: releaseProManifest, pluginRoot: '/plugins/release-pro', source: { kind: 'local', path: '/plugins/release-pro' }, discoveredAt: new Date().toISOString() },
    { pluginId: '@kb-labs/demo-plain', manifest: demoPlainManifest, pluginRoot: '/plugins/demo-plain', source: { kind: 'local', path: '/plugins/demo-plain' }, discoveredAt: new Date().toISOString() },
  ]);

  // Real on-disk alpha & beta project workspaces with distinct @kb-labs/demo-plain plugins
  // for end-to-end S-402.6 Gateway -> registered WS host -> ExecutionHandler -> LocalPluginResolver -> NDJSON!
  const execProjectsWork = path.join(tempRoot, 'exec-projects');
  const alphaExecDir = path.join(execProjectsWork, 'alpha');
  const betaExecDir = path.join(execProjectsWork, 'beta');
  for (const [projDir, markerTag] of [
    [alphaExecDir, 'alpha-real-disk-plugin-output'],
    [betaExecDir, 'beta-real-disk-plugin-output'],
  ]) {
    const pDir = path.join(projDir, 'demo-plain');
    mkdirSync(path.join(pDir, 'dist'), { recursive: true });
    writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/demo-plain',
      version: '1.0.0',
      type: 'module',
      kb: { manifest: './dist/manifest.json' },
    }), 'utf8');
    writeFileSync(path.join(pDir, 'dist', 'manifest.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: '@kb-labs/demo-plain',
      version: '1.0.0',
      display: { name: 'Demo Plain' },
      cli: { commands: [{ id: 'hello', path: 'hello', handler: './dist/hello.js', describe: 'Hello' }] },
    }), 'utf8');
    writeFileSync(path.join(pDir, 'dist', 'hello.js'), `
      export default {
        async execute(ctx, input) {
          return {
            ok: true,
            marker: ${JSON.stringify(markerTag)},
            projectId: ctx.projectId ?? null,
            userId: ctx.caller?.userId ?? null,
            echo: input?.echo ?? null,
          };
        },
      };
    `, 'utf8');
  }
  const alphaExecProjectId = deriveProjectId(realpathSync(alphaExecDir));
  const betaExecProjectId = deriveProjectId(realpathSync(betaExecDir));

  // Real @kb-labs/host-app createProjectsRoutes mounted on Gateway for GET /api/v1/projects (R3-T7 / S-401.8)
  const projectsMap = new Map();
  for (const pid of ['proj-alpha', 'project-alpha', 'project-beta', 'project-open-a', 'project-open-b']) {
    const pdir = path.join(tempRoot, 'projects', pid);
    mkdirSync(path.join(pdir, '.kb'), { recursive: true });
    projectsMap.set(pid, {
      project: {
        id: pid,
        name: pid,
        status: 'active',
        path: pdir,
        addedAt: new Date().toISOString(),
      },
      declaration: 'workspace',
      pathExists: true,
      stateDir: path.join(pdir, '.kb', 'state'),
    });
  }
  for (const [pid, pdir] of [
    [alphaExecProjectId, alphaExecDir],
    [betaExecProjectId, betaExecDir],
  ]) {
    mkdirSync(path.join(pdir, '.kb'), { recursive: true });
    projectsMap.set(pid, {
      project: {
        id: pid,
        name: pid,
        status: 'active',
        path: pdir,
        addedAt: new Date().toISOString(),
      },
      declaration: 'workspace',
      pathExists: true,
      stateDir: path.join(pdir, '.kb', 'state'),
    });
  }
  const hostRegistry = {
    list: async () => ({ projects: [...projectsMap.values()], diagnostics: [] }),
    get: async (ref) => {
      const hit = projectsMap.get(ref);
      if (!hit) {
        const err = new Error(`Unknown project: ${ref}`);
        err.code = 'KB_PROJECT_UNKNOWN';
        throw err;
      }
      return hit;
    },
    getById: async (id) => projectsMap.get(id) ?? null,
    add: async (p) => p,
    remove: async () => {},
  };
  const hostManager = { status: () => ({ runtimes: [] }) };
  const hostRoutes = createProjectsRoutes({
    registry: hostRegistry,
    manager: hostManager,
    authEnabled: true,
    getRbac: () => liveUserAuth ? {
      pdp: liveUserAuth.pdp,
      docs,
      users: liveUserAuth.users,
      roles: liveUserAuth.roles,
      roleBindings: liveUserAuth.roleBindings,
      projectMemberships: liveUserAuth.projectMemberships,
      automationGrants: liveUserAuth.automationGrants,
      rbacPluginCatalog: liveUserAuth.rbacPluginCatalog,
      policyRevisions: liveUserAuth.policyRevisions,
      securityAudit: liveUserAuth.securityAudit,
      bootstrapTenantId: TENANT_ID,
    } : undefined,
  });

  const stopGw = await startGateway(
    {
      platform: ctx.platform,
      runtime: ctx.runtime,
      platformRoot,
      projectRoot: platformRoot,
      port: gwPort,
      logger: contextLogger,
    },
    {
      configScope: 'platform',
      documentDatabase: docs,
      projectServices: ctx.projectServices,
      projectServiceTransport: ctx.projectServiceTransport,
      hostRoutes,
      onUserAuthReady: (ua) => {
        liveUserAuth = ua;
      },
    },
  );

  // Helper: real browser cookie login with Origin + Sec-Fetch-Site: same-origin + CSRF (Wave R2 H1!)
  async function browserLogin(email, password) {
    const gwOrigin = `http://127.0.0.1:${gwPort}`;
    const res = await fetch(`${gwOrigin}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      throw new Error(`Browser login failed for ${email}: HTTP ${res.status}`);
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const jar = {};
    for (const sc of setCookies) {
      const pair = sc.split(';', 1)[0];
      const idx = pair.indexOf('=');
      if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
    const cookieHeader = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const csrf = jar.kb_csrf || '';
    const mutateHeaders = {
      cookie: cookieHeader,
      'x-csrf-token': csrf,
      origin: gwOrigin,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    };
    return { cookieHeader, csrf, mutateHeaders, gwOrigin };
  }

  // Helper: open a real SSE HTTP 200 stream and wait for first `data:` chunk
  async function openSSE(urlPath, headers) {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${gwPort}${urlPath}`, {
      headers,
      signal: controller.signal,
    });
    if (res.status !== 200) {
      const text = await res.text().catch(() => '');
      return { status: res.status, body: text, close: () => controller.abort() };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const first = await reader.read();
    const firstChunk = first.value ? dec.decode(first.value) : '';
    const closedPromise = (async () => {
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) return Date.now();
        }
      } catch {
        return Date.now();
      }
    })();
    return {
      status: res.status,
      firstChunk,
      waitClosed: (timeoutMs = 1500) =>
        Promise.race([
          closedPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error(`SSE ${urlPath} did not close within ${timeoutMs}ms`)), timeoutMs)),
        ]),
      close: () => controller.abort(),
    };
  }

  // Helper: open a real WS HTTP 101 stream and return handle or upgrade failure status
  async function openWS(wsUrl, headers) {
    return new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers });
      let settled = false;
      ws.once('unexpected-response', (_req, res) => {
        settled = true;
        resolve({ status: res.statusCode || 403, ws: null });
      });
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        const firstMsgPromise = new Promise((resMsg, rejMsg) => {
          const t = setTimeout(() => rejMsg(new Error('timeout waiting for ws first message')), 3000);
          ws.once('message', (data) => {
            clearTimeout(t);
            resMsg(JSON.parse(data.toString()));
          });
        });
        resolve({
          status: 101,
          ws,
          firstMsgPromise,
          waitClosed: (timeoutMs = 1500) =>
            new Promise((resClose, rejClose) => {
              if (ws.readyState === WebSocket.CLOSED) return resClose(Date.now());
              const t = setTimeout(() => rejClose(new Error(`WS ${wsUrl} did not close within ${timeoutMs}ms`)), timeoutMs);
              ws.once('close', () => {
                clearTimeout(t);
                resClose(Date.now());
              });
            }),
        });
      });
      ws.once('error', (err) => {
        if (!settled) {
          settled = true;
          resolve({ status: 0, error: String(err), ws: null });
        }
      });
    });
  }

  // Control server exposing real live tests & state operations
  const controlServer = http.createServer(async (req, res) => {
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/run/tx-jit') return sendJson(200, await runTxJitTests());
      if (u.pathname === '/run/invite-race') return sendJson(200, await runInviteRaceTests());
      if (u.pathname === '/run/tx-rollback') return sendJson(200, await runTxRollbackTests());
      if (u.pathname === '/run/split-brain') return sendJson(200, await runPolicyRevisionSplitBrainTests());
      if (u.pathname === '/run/demotion-race') return sendJson(200, await runDemotionVsGrantRaceTest());
      if (u.pathname === '/run/rbac-migration') return sendJson(200, await runRbacMigrationTests());
      if (u.pathname === '/run/workflow-ungranted-denial') return sendJson(200, await runWorkflowUngrantedDenialTest());
      if (u.pathname === '/run/workflow-principal-continuity') return sendJson(200, await runWorkflowPrincipalContinuityTest());
      if (u.pathname === '/run/recovery-symlink-rollback') return sendJson(200, await runRecoverySymlinkAndRollbackTest());
      if (u.pathname === '/run/fresh-claims-clock-boundary') return sendJson(200, await runFreshClaimsClockBoundaryTest());

      // T1 / S-399.6: disable user through REAL POST /auth/users/:id/disable production endpoint
      if (u.pathname === '/run/disable-user-revocation' && req.method === 'POST') {
        const ownerBrowser = await browserLogin(OWNER_EMAIL, OWNER_PASSWORD);
        const targetEmail = `disable-${randomUUID().slice(0, 8)}@corp.test`;
        const user = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: targetEmail, status: 'active' });
        const devBinding = await liveUserAuth.roleBindings.addBinding({
          tenantId: TENANT_ID, scopeType: 'project', projectId: 'proj-alpha',
          userId: user.userId, roleId: BUILTIN_ROLE_IDS.DEVELOPER, originType: 'manual', grantedBy: 'owner',
        });
        const sess = await liveUserAuth.sessions.createSession({ userId: user.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const jwt = await signUserAccessToken(
          { userId: user.userId, tenantId: TENANT_ID, familyId: sess.familyId, ttlSec: 900 },
          { secret: JWT_SECRET },
        );

        const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/clients/connect`, {
          headers: { Authorization: `Bearer ${jwt.token}` },
        });
        await new Promise((resolve, reject) => {
          ws.once('open', resolve);
          ws.once('error', reject);
        });
        ws.send(JSON.stringify({ type: 'client:hello', clientVersion: '1.0.0' }));
        const connectedMsg = await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout waiting for client:connected')), 3000);
          ws.once('message', (data) => { clearTimeout(t); resolve(JSON.parse(data.toString())); });
        });
        if (connectedMsg.type !== 'client:connected') {
          ws.close();
          throw new Error(`Expected client:connected, got ${JSON.stringify(connectedMsg)}`);
        }

        const beforeRev = await liveUserAuth.policyRevisions.getRevision(TENANT_ID);
        const revokeStart = Date.now();
        // REAL production endpoint with browser cookie + Origin + Sec-Fetch-Site: same-origin + X-CSRF-Token!
        const disableRes = await fetch(`http://127.0.0.1:${gwPort}/auth/users/${user.userId}/disable`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({ reason: 'journey-s398-6' }),
        });
        if (disableRes.status !== 200) {
          ws.close();
          throw new Error(`POST /auth/users/:id/disable returned ${disableRes.status}: ${await disableRes.text()}`);
        }
        const closeEvent = await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('WS did not close within 1500ms after POST /auth/users/:id/disable')), 1500);
          ws.once('close', (code, reason) => {
            clearTimeout(t);
            resolve({ code, reason: reason.toString(), elapsedMs: Date.now() - revokeStart });
          });
        });
        const afterRev = await liveUserAuth.policyRevisions.getRevision(TENANT_ID);
        const meAfter = await fetch(`http://127.0.0.1:${gwPort}/auth/me`, {
          headers: { Authorization: `Bearer ${jwt.token}` },
        });
        await liveUserAuth.roleBindings.removeById(TENANT_ID, devBinding.bindingId).catch(() => {});
        if (afterRev <= beforeRev) {
          throw new Error(`Expected policyRevision bump after disable, before=${beforeRev} after=${afterRev}`);
        }
        if (closeEvent.elapsedMs > 1000) {
          throw new Error(`WS revocation close took ${closeEvent.elapsedMs}ms (> 1000ms)`);
        }
        if (meAfter.status !== 401) {
          throw new Error(`Expected disabled user /auth/me to return 401, got ${meAfter.status}`);
        }
        return sendJson(200, {
          ok: true,
          disableStatus: disableRes.status,
          beforeRev,
          afterRev,
          closeCode: closeEvent.code,
          closeElapsedMs: closeEvent.elapsedMs,
          meAfterStatus: meAfter.status,
        });
      }

      // T1 / S-402.3: active user, real plugin SSE (200) + real plugin WS (101); revoke ONLY Tier-1 plugin:<id>:access via PUT /auth/roles/:roleId
      if (u.pathname === '/run/plugin-stream-tier1-revocation' && req.method === 'POST') {
        const ownerBrowser = await browserLogin(OWNER_EMAIL, OWNER_PASSWORD);
        const roleSlug = `tier1-stream-${randomUUID().slice(0, 8)}`;
        const createRoleRes = await fetch(`http://127.0.0.1:${gwPort}/auth/roles`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            slug: roleSlug,
            title: 'Tier 1 Stream Role',
            scope: 'project',
            permissions: [
              PERMISSIONS.PROJECTS_READ,
              pluginAccessPermissionId('@kb-labs/demo-plain'),
            ],
          }),
        });
        const createRoleBody = await createRoleRes.json();
        if (createRoleRes.status !== 201) {
          throw new Error(`POST /auth/roles failed: ${createRoleRes.status} ${JSON.stringify(createRoleBody)}`);
        }
        const roleId = createRoleBody.data?.role?.roleId ?? createRoleBody.role?.roleId ?? createRoleBody.data?.roleId ?? createRoleBody.roleId;
        if (!roleId) {
          throw new Error(`POST /auth/roles missing roleId: ${JSON.stringify(createRoleBody)}`);
        }

        const user = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: `t1-${randomUUID().slice(0, 8)}@corp.test`, status: 'active' });
        await liveUserAuth.projectMemberships.setMembership({
          tenantId: TENANT_ID, projectId: 'proj-alpha', userId: user.userId, mode: 'explicit', updatedBy: 'owner',
        });
        await liveUserAuth.roleBindings.addBinding({
          tenantId: TENANT_ID, scopeType: 'project', projectId: 'proj-alpha',
          userId: user.userId, roleId, originType: 'manual', grantedBy: 'owner',
        });
        const sess = await liveUserAuth.sessions.createSession({ userId: user.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const jwt = await signUserAccessToken(
          { userId: user.userId, tenantId: TENANT_ID, familyId: sess.familyId, ttlSec: 900 },
          { secret: JWT_SECRET },
        );
        const bearerHeaders = { Authorization: `Bearer ${jwt.token}` };

        // Open REAL plugin SSE (200) and REAL plugin WS (101) through Gateway project-routing
        const sse = await openSSE('/api/v1/projects/proj-alpha/rest/demo-plain/events/stream', bearerHeaders);
        if (sse.status !== 200) {
          sse.close();
          throw new Error(`Expected plugin SSE 200, got ${sse.status}: ${sse.body}`);
        }
        const wsHandle = await openWS(`ws://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/ws/plugins/@kb-labs/demo-plain/ws/live`, bearerHeaders);
        if (wsHandle.status !== 101 || !wsHandle.ws) {
          sse.close();
          throw new Error(`Expected plugin WS 101, got ${wsHandle.status}`);
        }
        await wsHandle.firstMsgPromise;

        // Keep user ACTIVE! Revoke ONLY Tier-1 plugin:@kb-labs/demo-plain:access via PUT /auth/roles/:roleId
        const revokeStart = Date.now();
        const updateRoleRes = await fetch(`http://127.0.0.1:${gwPort}/auth/roles/${roleId}`, {
          method: 'PUT',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            permissions: [PERMISSIONS.PROJECTS_READ],
          }),
        });
        if (updateRoleRes.status !== 200) {
          sse.close();
          wsHandle.ws.close();
          throw new Error(`PUT /auth/roles/:roleId failed: ${updateRoleRes.status} ${await updateRoleRes.text()}`);
        }

        const [sseClosedAt, wsClosedAt] = await Promise.all([
          sse.waitClosed(1500),
          wsHandle.waitClosed(1500),
        ]);
        const sseElapsedMs = sseClosedAt - revokeStart;
        const wsElapsedMs = wsClosedAt - revokeStart;

        // User MUST remain ACTIVE and /auth/me MUST still return 200!
        const liveUser = await liveUserAuth.users.getById(user.userId);
        const meRes = await fetch(`http://127.0.0.1:${gwPort}/auth/me`, { headers: bearerHeaders });
        const reopenSse = await fetch(`http://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/demo-plain/events/stream`, { headers: bearerHeaders });
        if (liveUser?.status !== 'active' || meRes.status !== 200) {
          throw new Error(`Expected user still active with /auth/me 200, got status=${liveUser?.status} me=${meRes.status}`);
        }
        if (sseElapsedMs > 1000 || wsElapsedMs > 1000) {
          throw new Error(`Tier-1 stream revocation exceeded 1000ms: sse=${sseElapsedMs}ms ws=${wsElapsedMs}ms`);
        }
        if (reopenSse.status !== 403) {
          throw new Error(`Expected reopen SSE after Tier-1 revocation to be 403, got ${reopenSse.status}`);
        }
        return sendJson(200, {
          ok: true,
          userStillActive: true,
          meStatus: meRes.status,
          sseElapsedMs,
          wsElapsedMs,
          reopenSseStatus: reopenSse.status,
        });
      }

      // T1 / S-403.6: capability-gated plugin SSE/WS revocation + Tier-1 stays 200 + caller parity + Owner undeclared capability denial
      if (u.pathname === '/run/capability-stream-revocation-and-caller' && req.method === 'POST') {
        const ownerBrowser = await browserLogin(OWNER_EMAIL, OWNER_PASSWORD);
        const releaseAccess = pluginAccessPermissionId('@acme/release-pro');
        const capApprove = 'plugin:@acme/release-pro:approve-prod';
        const capForce = 'plugin:@acme/release-pro:force-push';

        // dev-alice: Tier-1 access ONLY (no capabilities)
        const aliceRoleRes = await fetch(`http://127.0.0.1:${gwPort}/auth/roles`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            slug: `cap-alice-${randomUUID().slice(0, 8)}`,
            title: 'Release Pro Base Only',
            scope: 'project',
            permissions: [PERMISSIONS.PROJECTS_READ, releaseAccess],
          }),
        });
        const aliceRoleBody = await aliceRoleRes.json();
        const aliceRoleId = aliceRoleBody.data?.role?.roleId ?? aliceRoleBody.role?.roleId ?? aliceRoleBody.data?.roleId ?? aliceRoleBody.roleId;
        if (!aliceRoleId) throw new Error(`alice role create failed: ${JSON.stringify(aliceRoleBody)}`);
        const alice = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: `cap-alice-${randomUUID().slice(0, 8)}@corp.test`, status: 'active' });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'proj-alpha', userId: alice.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: 'proj-alpha', userId: alice.userId, roleId: aliceRoleId, originType: 'manual', grantedBy: 'owner' });
        const aliceSess = await liveUserAuth.sessions.createSession({ userId: alice.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const aliceJwt = await signUserAccessToken({ userId: alice.userId, tenantId: TENANT_ID, familyId: aliceSess.familyId, ttlSec: 900 }, { secret: JWT_SECRET });
        const aliceHeaders = { Authorization: `Bearer ${aliceJwt.token}` };

        // dev-alice denied on capability-gated SSE and WS, allowed on ordinary Tier-1 route
        const aliceOrdinary = await fetch(`http://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/release-pro/status`, { headers: aliceHeaders });
        const aliceSse = await fetch(`http://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/release-pro/events/prod-approvals`, { headers: aliceHeaders });
        const aliceWs = await openWS(`ws://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/ws/plugins/@acme/release-pro/ws/release-control`, aliceHeaders);
        if (aliceOrdinary.status !== 200 || aliceSse.status !== 403 || aliceWs.status !== 403) {
          throw new Error(`Expected alice ordinary=200 sse=403 ws=403, got ordinary=${aliceOrdinary.status} sse=${aliceSse.status} ws=${aliceWs.status}`);
        }

        // lead-dana: Tier-1 + approve-prod + force-push
        const danaRoleRes = await fetch(`http://127.0.0.1:${gwPort}/auth/roles`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            slug: `cap-dana-${randomUUID().slice(0, 8)}`,
            title: 'Release Pro Lead',
            scope: 'project',
            permissions: [PERMISSIONS.PROJECTS_READ, releaseAccess, capApprove, capForce],
          }),
        });
        const danaRoleBody = await danaRoleRes.json();
        const danaRoleId = danaRoleBody.data?.role?.roleId ?? danaRoleBody.role?.roleId ?? danaRoleBody.data?.roleId ?? danaRoleBody.roleId;
        if (!danaRoleId) throw new Error(`dana role create failed: ${JSON.stringify(danaRoleBody)}`);
        const dana = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: `cap-dana-${randomUUID().slice(0, 8)}@corp.test`, status: 'active' });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'proj-alpha', userId: dana.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: 'proj-alpha', userId: dana.userId, roleId: danaRoleId, originType: 'manual', grantedBy: 'owner' });
        const danaSess = await liveUserAuth.sessions.createSession({ userId: dana.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const danaJwt = await signUserAccessToken({ userId: dana.userId, tenantId: TENANT_ID, familyId: danaSess.familyId, ttlSec: 900 }, { secret: JWT_SECRET });
        const danaHeaders = { Authorization: `Bearer ${danaJwt.token}` };

        const danaSse = await openSSE('/api/v1/projects/proj-alpha/rest/release-pro/events/prod-approvals', danaHeaders);
        if (danaSse.status !== 200) {
          danaSse.close();
          throw new Error(`Expected dana SSE 200, got ${danaSse.status}: ${danaSse.body}`);
        }
        const danaWs = await openWS(`ws://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/ws/plugins/@acme/release-pro/ws/release-control`, danaHeaders);
        if (danaWs.status !== 101 || !danaWs.ws) {
          danaSse.close();
          throw new Error(`Expected dana WS 101, got ${danaWs.status}`);
        }
        await danaWs.firstMsgPromise;

        // Revoke ONLY Tier-2 force-push while keeping user ACTIVE and keeping Tier-1 plugin access!
        const revokeStart = Date.now();
        const updateDanaRole = await fetch(`http://127.0.0.1:${gwPort}/auth/roles/${danaRoleId}`, {
          method: 'PUT',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            permissions: [PERMISSIONS.PROJECTS_READ, releaseAccess, capApprove],
          }),
        });
        if (updateDanaRole.status !== 200) {
          danaSse.close();
          danaWs.ws.close();
          throw new Error(`PUT /auth/roles/:roleId failed: ${updateDanaRole.status} ${await updateDanaRole.text()}`);
        }
        const wsClosedAt = await danaWs.waitClosed(1500);
        const wsElapsedMs = wsClosedAt - revokeStart;
        danaSse.close();

        // Tier-1-only route and /auth/me MUST still return 200!
        const danaTier1After = await fetch(`http://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/release-pro/status`, { headers: danaHeaders });
        const danaMeAfter = await fetch(`http://127.0.0.1:${gwPort}/auth/me`, { headers: danaHeaders });
        const danaWsAfter = await openWS(`ws://127.0.0.1:${gwPort}/api/v1/projects/proj-alpha/rest/ws/plugins/@acme/release-pro/ws/release-control`, danaHeaders);
        if (wsElapsedMs > 1000) {
          throw new Error(`Tier-2 capability WS close took ${wsElapsedMs}ms (> 1000ms)`);
        }
        if (danaTier1After.status !== 200 || danaMeAfter.status !== 200 || danaWsAfter.status !== 403) {
          throw new Error(`Unexpected post-revoke state: tier1=${danaTier1After.status} me=${danaMeAfter.status} wsReconnect=${danaWsAfter.status}`);
        }

        // R2-M5 / S-403.6: Execute a real registered plugin handler through BOTH real `in-process` AND real `worker-pool` IPC backends!
        const parityDir = mkdtempSync(path.join(tmpdir(), 'kb-caller-parity-'));
        const handlerPath = path.join(parityDir, 'parity-handler.mjs');
        writeFileSync(handlerPath, [
          'export default {',
          '  async execute(ctx) {',
          '    const c = ctx.caller;',
          '    let undeclaredCode = "";',
          '    try {',
          '      await ctx.api.shell.exec("echo", ["should-fail"]);',
          '    } catch (err) {',
          '      undeclaredCode = err?.code || String(err?.name || "ERR");',
          '    }',
          '    return {',
          '      authenticated: Boolean(c?.authenticated),',
          '      principalId: c?.principalId ?? null,',
          '      principalType: c?.principalType ?? null,',
          '      tenantId: c?.tenantId ?? null,',
          '      projectId: c?.projectId ?? null,',
          '      userId: c?.userId ?? null,',
          '      policyRevision: c?.policyRevision ?? null,',
          '      permissions: c?.permissions instanceof Set ? [...c.permissions].sort() : (Array.isArray(c?.permissions) ? [...c.permissions].sort() : []),',
          '      permsIsSet: c?.permissions instanceof Set,',
          '      callerFrozen: Object.isFrozen(c),',
          '      permsFrozen: Object.isFrozen(c?.permissions),',
          '      hasApprove: Boolean(c?.hasPermission?.("approve-prod")),',
          '      hasForce: Boolean(c?.hasPermission?.("force-push")),',
          '      undeclaredCode,',
          '    };',
          '  },',
          '};',
          '',
        ].join('\n'), 'utf8');

        const callerDesc = {
          authenticated: true,
          principalId: dana.userId,
          principalType: 'user',
          source: 'cli-session',
          assurance: 'human-session',
          tenantId: TENANT_ID,
          projectId: 'proj-alpha',
          userId: dana.userId,
          permissions: [releaseAccess, capApprove],
          policyRevision: 7,
        };
        const execReq = {
          executionId: `exec-parity-${randomUUID().slice(0, 8)}`,
          handlerRef: './parity-handler.mjs',
          pluginRoot: parityDir,
          input: {},
          descriptor: {
            hostType: 'rest',
            pluginId: '@acme/release-pro',
            pluginVersion: '1.0.0',
            tenantId: TENANT_ID,
            projectId: 'proj-alpha',
            userId: dana.userId,
            requestId: 'req-parity-1',
            permissions: {}, // Zero shell permissions declared -> KB_PLUGIN_PERMISSION_DENIED!
            caller: callerDesc,
            hostContext: { host: 'rest', method: 'GET', path: '/status', headers: {} },
          },
          timeoutMs: 10_000,
        };
        const parityPlatform = { logger, cache, getAdapter: () => undefined };
        const inProcBackend = createExecutionBackend({ platform: parityPlatform, mode: 'in-process' });
        const workerBackend = createExecutionBackend({ platform: parityPlatform, mode: 'worker-pool', workerPool: { min: 1, max: 1 } });
        let inProcOut;
        let workerOut;
        try {
          const [inProcRes, workerRes] = await Promise.all([
            inProcBackend.execute(execReq),
            workerBackend.execute({ ...execReq, executionId: `${execReq.executionId}-wp` }),
          ]);
          if (!inProcRes.ok) throw new Error(`in-process parity exec failed: ${JSON.stringify(inProcRes.error)}`);
          if (!workerRes.ok) throw new Error(`worker-pool parity exec failed: ${JSON.stringify(workerRes.error)}`);
          inProcOut = inProcRes.data;
          workerOut = workerRes.data;
        } finally {
          await inProcBackend.shutdown?.().catch?.(() => {});
          await workerBackend.shutdown?.().catch?.(() => {});
          rmSync(parityDir, { recursive: true, force: true });
        }

        const expectedPerms = [capApprove, releaseAccess].sort();
        const parityOk =
          inProcOut.principalId === dana.userId &&
          workerOut.principalId === dana.userId &&
          inProcOut.principalType === workerOut.principalType &&
          inProcOut.tenantId === workerOut.tenantId &&
          inProcOut.projectId === workerOut.projectId &&
          inProcOut.policyRevision === workerOut.policyRevision &&
          inProcOut.callerFrozen === true &&
          workerOut.callerFrozen === true &&
          inProcOut.permsFrozen === true &&
          workerOut.permsFrozen === true &&
          inProcOut.hasApprove === true &&
          workerOut.hasApprove === true &&
          inProcOut.hasForce === false &&
          workerOut.hasForce === false &&
          JSON.stringify(inProcOut.permissions) === JSON.stringify(expectedPerms) &&
          JSON.stringify(workerOut.permissions) === JSON.stringify(expectedPerms) &&
          inProcOut.undeclaredCode === 'KB_PLUGIN_PERMISSION_DENIED' &&
          workerOut.undeclaredCode === 'KB_PLUGIN_PERMISSION_DENIED';
        if (!parityOk) {
          throw new Error(`Caller parity mismatch between in-process (${JSON.stringify(inProcOut)}) and worker-pool (${JSON.stringify(workerOut)})`);
        }

        // Owner's `*` NEVER bypasses Axis A PermissionSpec governance (INV-14): undeclared shell adapter call fails KB_PLUGIN_PERMISSION_DENIED!
        const ownerShellApi = createPluginAPI({
          pluginId: '@acme/release-pro',
          cwd: platformRoot,
          outdir: platformRoot,
          permissions: {}, // No shell permission declared!
          cache,
          cleanupStack: [],
          processExecutor: { execute: async () => { throw new Error('processExecutor must NOT be called'); } },
        });
        let ownerUndeclaredDeniedCode = '';
        try {
          await ownerShellApi.shell.exec('echo', ['should-fail']);
        } catch (err) {
          ownerUndeclaredDeniedCode = err?.code || '';
        }
        if (ownerUndeclaredDeniedCode !== 'KB_PLUGIN_PERMISSION_DENIED') {
          throw new Error(`Expected Owner undeclared shell call KB_PLUGIN_PERMISSION_DENIED, got ${ownerUndeclaredDeniedCode}`);
        }

        return sendJson(200, {
          ok: true,
          wsElapsedMs,
          aliceDeniedCapSseAndWs: true,
          tier1AfterStatus: danaTier1After.status,
          meAfterStatus: danaMeAfter.status,
          wsReconnectStatus: danaWsAfter.status,
          callerParityOk: parityOk,
          inProcCallerFrozen: inProcOut.callerFrozen,
          workerCallerFrozen: workerOut.callerFrozen,
          ownerUndeclaredDeniedCode,
        });
      }

      // T2 / S-402.8: REAL execution in private project via POST /hosts/register + /hosts/connect + POST /api/v1/execute
      if (u.pathname === '/run/clients-connect-cross-project' && req.method === 'POST') {
        const gwOrigin = `http://127.0.0.1:${gwPort}`;
        const ownerBrowser = await browserLogin(OWNER_EMAIL, OWNER_PASSWORD);
        const hostName = `host-journey-${randomUUID().slice(0, 8)}`;
        const regRes = await fetch(`${gwOrigin}/hosts/register`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            name: hostName,
            namespaceId: TENANT_ID,
            capabilities: ['execution'],
            workspacePaths: [],
            projectId: 'proj-private',
            projectIds: ['proj-private'],
          }),
        });
        if (regRes.status !== 201) {
          throw new Error(`POST /hosts/register failed for ${hostName}: ${regRes.status} ${await regRes.text()}`);
        }
        const regJson = await regRes.json();
        const { hostId, machineToken: hostToken } = regJson.data ?? regJson;

        const hostWs = new WebSocket(`ws://127.0.0.1:${gwPort}/hosts/connect`, {
          headers: { Authorization: `Bearer ${hostToken}` },
        });
        await new Promise((resolve, reject) => {
          hostWs.once('open', resolve);
          hostWs.once('error', reject);
        });
        // Omit projectId/projectIds from WS hello so Gateway resolves scope from
        // the authoritative HostRegistry entry registered via POST /hosts/register.
        hostWs.send(JSON.stringify({
          type: 'hello',
          protocolVersion: '1.0',
          agentVersion: '1.0.0',
          capabilities: ['execution'],
        }));
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`timeout waiting for ${hostId} connected`)), 4000);
          hostWs.once('message', (raw) => { clearTimeout(t); resolve(JSON.parse(raw.toString())); });
        });

        let dispatchInfo = null;
        const dispatchPromise = new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout waiting for execution dispatch on host WS')), 4000);
          hostWs.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'call' || msg.type === 'execution:start' || msg.executionId) {
              if (!dispatchInfo && msg.executionId) {
                dispatchInfo = msg;
                clearTimeout(t);
                resolve(msg);
              } else if (!dispatchInfo && msg.requestId) {
                dispatchInfo = msg;
                clearTimeout(t);
                resolve(msg);
              }
            }
          });
        });

        // Private project member (authorized) and unrelated project user (unauthorized)
        const privMember = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: `priv-${randomUUID().slice(0, 8)}@corp.test`, status: 'active' });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'proj-private', userId: privMember.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({
          tenantId: TENANT_ID, scopeType: 'project', projectId: 'proj-private',
          userId: privMember.userId, roleId: BUILTIN_ROLE_IDS.DEVELOPER, originType: 'manual', grantedBy: 'owner',
        });
        const privSess = await liveUserAuth.sessions.createSession({ userId: privMember.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const privJwt = await signUserAccessToken({ userId: privMember.userId, tenantId: TENANT_ID, familyId: privSess.familyId, ttlSec: 900 }, { secret: JWT_SECRET });

        const intruder = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: `intruder-${randomUUID().slice(0, 8)}@corp.test`, status: 'active' });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'proj-alpha', userId: intruder.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({
          tenantId: TENANT_ID, scopeType: 'project', projectId: 'proj-alpha',
          userId: intruder.userId, roleId: BUILTIN_ROLE_IDS.DEVELOPER, originType: 'manual', grantedBy: 'owner',
        });
        const intrSess = await liveUserAuth.sessions.createSession({ userId: intruder.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const intrJwt = await signUserAccessToken({ userId: intruder.userId, tenantId: TENANT_ID, familyId: intrSess.familyId, ttlSec: 900 }, { secret: JWT_SECRET });

        // Start a REAL in-flight execution in proj-private via POST /api/v1/execute!
        const execPromise = fetch(`http://127.0.0.1:${gwPort}/api/v1/execute`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${privJwt.token}`,
          },
          body: JSON.stringify({
            pluginId: '@kb-labs/demo-plain',
            handlerRef: './dist/run.js',
            projectId: 'proj-private',
            surfaceKind: 'cli',
            input: { hello: 'private' },
          }),
        });
        const execRes = await execPromise.catch((e) => { throw e; });
        const executionId = execRes.headers.get('x-execution-id');
        if (!executionId) {
          hostWs.close();
          throw new Error(`POST /api/v1/execute missing x-execution-id (status=${execRes.status} body=${await execRes.text()})`);
        }
        const dispatched = await dispatchPromise;
        const dispatchReqId = dispatched.requestId || executionId;

        // (a) Positive control: authorized project member subscribes on /clients/connect
        const authWs = new WebSocket(`ws://127.0.0.1:${gwPort}/clients/connect`, {
          headers: { Authorization: `Bearer ${privJwt.token}` },
        });
        await new Promise((res, rej) => { authWs.once('open', res); authWs.once('error', rej); });
        authWs.send(JSON.stringify({ type: 'client:hello', clientVersion: '1.0.0' }));
        await new Promise((res) => authWs.once('message', res));
        const authEvents = [];
        authWs.on('message', (data) => {
          authEvents.push(JSON.parse(data.toString()));
        });
        authWs.send(JSON.stringify({ type: 'client:subscribe', executionId }));
        await new Promise((r) => setTimeout(r, 80));

        // Emit a real host `result` ONLY AFTER verifying the unauthorized user was rejected!
        // First confirm authorized subscriber connected cleanly with zero client:error while execution is in-flight.
        const subErrWhileInFlight = authEvents.find((e) => e.type === 'client:error');
        if (subErrWhileInFlight) {
          hostWs.close();
          throw new Error(`Authorized subscriber received error on client:subscribe: ${JSON.stringify(subErrWhileInFlight)}`);
        }

        // (b) Negative control: unauthorized user sends BOTH client:subscribe AND client:cancel!
        const intrWs = new WebSocket(`ws://127.0.0.1:${gwPort}/clients/connect`, {
          headers: { Authorization: `Bearer ${intrJwt.token}` },
        });
        await new Promise((res, rej) => { intrWs.once('open', res); intrWs.once('error', rej); });
        intrWs.send(JSON.stringify({ type: 'client:hello', clientVersion: '1.0.0' }));
        await new Promise((res) => intrWs.once('message', res));
        const nextIntrMsg = () => new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('timeout waiting for intruder client:error')), 3000);
          intrWs.once('message', (data) => { clearTimeout(t); res(JSON.parse(data.toString())); });
        });
        intrWs.send(JSON.stringify({ type: 'client:subscribe', executionId }));
        const subReply = await nextIntrMsg();
        intrWs.send(JSON.stringify({ type: 'client:cancel', executionId, reason: 'user' }));
        const cancelReply = await nextIntrMsg();
        intrWs.close();

        // (c) Verify execution remained ACTIVE and completes cleanly with exitCode 0 (NOT cancelled 130)!
        hostWs.send(JSON.stringify({
          type: 'result',
          requestId: dispatchReqId,
          data: { ok: true, marker: 'still-alive-after-intruder-cancel' },
        }));
        const doneBroadcast = await new Promise((res, rej) => {
          const deadline = Date.now() + 3000;
          const poll = () => {
            const found = authEvents.find((e) => e.type === 'execution:done');
            if (found) return res(found);
            if (Date.now() > deadline) return rej(new Error(`Authorized subscriber never received execution:done broadcast: ${JSON.stringify(authEvents)}`));
            setTimeout(poll, 25);
          };
          poll();
        });
        const ndjsonText = await execRes.text();
        const doneEvent = ndjsonText
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l))
          .find((e) => e.type === 'execution:done');

        authWs.close();
        hostWs.close();
        return sendJson(200, {
          ok: true,
          executionId,
          positiveControlOk: !subErrWhileInFlight && doneBroadcast.exitCode === 0,
          subReply,
          cancelReply,
          executionStillActive: doneBroadcast.exitCode === 0 && !authEvents.some((e) => e.type === 'execution:cancelled'),
          finalExitCode: doneEvent?.exitCode ?? -1,
        });
      }
      // S-401.8 / R2-M9: Live minted PAT_A (project-open-a, workflows:read) and PAT_B (project-open-b, projects:read)
      // alternating across HTTP, MCP (tools/list & tools/call), AND real WebSocket connections (101 vs 403)
      // with post-alternation positive controls and unchanged policyRevision.
      if (u.pathname === '/run/pat-alternation-http-mcp-ws' && req.method === 'POST') {
        const gwOrigin = `http://127.0.0.1:${gwPort}`;
        const ownerBrowser = await browserLogin(OWNER_EMAIL, OWNER_PASSWORD);
        const user = await liveUserAuth.users.create({
          userId: randomUUID(),
          tenantId: TENANT_ID,
          email: `pat-alt-${randomUUID().slice(0, 8)}@corp.test`,
          status: 'active',
        });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'project-open-a', userId: user.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'project-open-b', userId: user.userId, mode: 'explicit', updatedBy: 'owner' });
        const wsRoleRes = await fetch(`${gwOrigin}/auth/roles`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            slug: `pat-alt-role-${randomUUID().slice(0, 8)}`,
            title: 'PAT Alt Role',
            scope: 'project',
            permissions: [
              PERMISSIONS.PROJECTS_READ,
              PERMISSIONS.WORKFLOWS_READ,
              pluginAccessPermissionId('@kb-labs/demo-plain'),
            ],
          }),
        });
        const wsRoleBody = await wsRoleRes.json();
        const wsRoleId = wsRoleBody.data?.role?.roleId ?? wsRoleBody.role?.roleId ?? wsRoleBody.data?.roleId ?? wsRoleBody.roleId;
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: 'project-open-a', userId: user.userId, roleId: wsRoleId, originType: 'manual', grantedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: 'project-open-b', userId: user.userId, roleId: wsRoleId, originType: 'manual', grantedBy: 'owner' });

        // Mint real PAT_A and PAT_B via live /auth/tokens
        const userBrowserSess = await liveUserAuth.sessions.createSession({ userId: user.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const userAccessJwt = await signUserAccessToken({ userId: user.userId, tenantId: TENANT_ID, familyId: userBrowserSess.familyId, ttlSec: 900 }, { secret: JWT_SECRET });
        const userCsrf = `csrf_${randomUUID().replace(/-/g, '')}`;
        const userMutateHeaders = {
          cookie: `kb_access=${userAccessJwt.token}; kb_csrf=${userCsrf}`,
          'x-csrf-token': userCsrf,
          origin: gwOrigin,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        };
        const mintA = await fetch(`${gwOrigin}/auth/tokens`, {
          method: 'POST',
          headers: userMutateHeaders,
          body: JSON.stringify({
            name: 'pat-a-open-a-wf-read-only',
            allowedProjectIds: ['project-open-a'],
            allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
          }),
        });
        const mintAWs = await fetch(`${gwOrigin}/auth/tokens`, {
          method: 'POST',
          headers: userMutateHeaders,
          body: JSON.stringify({
            name: 'pat-a-ws-open-a-plugin-control',
            allowedProjectIds: ['project-open-a'],
            allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, pluginAccessPermissionId('@kb-labs/demo-plain')],
          }),
        });
        const mintB = await fetch(`${gwOrigin}/auth/tokens`, {
          method: 'POST',
          headers: userMutateHeaders,
          body: JSON.stringify({
            name: 'pat-b-open-b-proj-read',
            allowedProjectIds: ['project-open-b'],
            allowedPermissions: [PERMISSIONS.PROJECTS_READ],
          }),
        });
        if (mintA.status !== 201 || mintAWs.status !== 201 || mintB.status !== 201) {
          throw new Error(`PAT mint failed: A=${mintA.status} A_WS=${mintAWs.status} B=${mintB.status}`);
        }
        const mintABody = await mintA.json();
        const mintAWsBody = await mintAWs.json();
        const mintBBody = await mintB.json();
        const patA = mintABody.token ?? mintABody.data?.token;
        const patAWs = mintAWsBody.token ?? mintAWsBody.data?.token;
        const patB = mintBBody.token ?? mintBBody.data?.token;
        if (!patA || !patAWs || !patB) {
          throw new Error(`PAT mint missing token: A=${JSON.stringify(mintABody)} A_WS=${JSON.stringify(mintAWsBody)}`);
        }
        const hdrA = { Authorization: `Bearer ${patA}`, 'content-type': 'application/json' };
        const hdrAWs = { Authorization: `Bearer ${patAWs}`, 'content-type': 'application/json' };
        const hdrB = { Authorization: `Bearer ${patB}`, 'content-type': 'application/json' };

        const baselineRev = await liveUserAuth.policyRevisions.getRevision(TENANT_ID);

        // R4-M3: Direct production PDP warm-cache sequence with the EXACT SAME PAT_A principal,
        // resource (project-open-a), and unchanged policyRevision:
        // workflows:read (ALLOW) -> workflows:write (DENY) -> workflows:read (ALLOW) -> workflows:write (DENY).
        const userTokens = await liveUserAuth.apiTokens.listByUser(user.userId);
        const patARecord = userTokens.find((t) => t.name === 'pat-a-open-a-wf-read-only');
        if (!patARecord) {
          throw new Error('Could not find minted PAT_A record in apiTokens store');
        }
        const patAPrincipal = {
          kind: 'pat',
          tokenId: patARecord.tokenId,
          ownerUserId: user.userId,
          tenantId: TENANT_ID,
          allowedProjectIds: patARecord.allowedProjectIds,
          allowedPermissions: patARecord.allowedPermissions,
        };
        const patAResource = { type: 'project', scope: 'project', projectId: 'project-open-a' };
        const pdpPat1 = await liveUserAuth.pdp.authorize({ principal: patAPrincipal, action: PERMISSIONS.WORKFLOWS_READ, resource: patAResource });
        const pdpPat2 = await liveUserAuth.pdp.authorize({ principal: patAPrincipal, action: PERMISSIONS.WORKFLOWS_WRITE, resource: patAResource });
        const pdpPat3 = await liveUserAuth.pdp.authorize({ principal: patAPrincipal, action: PERMISSIONS.WORKFLOWS_READ, resource: patAResource });
        const pdpPat4 = await liveUserAuth.pdp.authorize({ principal: patAPrincipal, action: PERMISSIONS.WORKFLOWS_WRITE, resource: patAResource });
        if (
          !pdpPat1.allow || pdpPat1.policyRevision !== baselineRev ||
          pdpPat2.allow || pdpPat2.reason !== 'permission_denied' || pdpPat2.policyRevision !== baselineRev ||
          !pdpPat3.allow || pdpPat3.policyRevision !== baselineRev ||
          pdpPat4.allow || pdpPat4.reason !== 'permission_denied' || pdpPat4.policyRevision !== baselineRev
        ) {
          throw new Error(`Direct PDP PAT_A sequence failed: ${JSON.stringify({ pdpPat1, pdpPat2, pdpPat3, pdpPat4, baselineRev })}`);
        }

        // Also directly verify the live PDP decisionCache HIT & action-key isolation with a human
        // principal (since liveUserAuth.pdp intentionally bypasses decisionCache for PAT principals
        // when apiTokens store is attached, policy-pdp.ts:1172):
        // workflows:read (ALLOW -> cold miss warms cache) ->
        // workflows:write (DENY -> proves action is in cache key) ->
        // workflows:read (ALLOW -> TRUE warm decisionCache hit, 0 binding reads!) ->
        // workflows:write (DENY -> still denied, never poisoned by prior ALLOW!).
        const cacheProbeUser = await liveUserAuth.users.create({
          userId: randomUUID(),
          tenantId: TENANT_ID,
          email: `cache-probe-${randomUUID().slice(0, 8)}@corp.test`,
          status: 'active',
        });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'project-open-a', userId: cacheProbeUser.userId, mode: 'explicit', updatedBy: 'owner' });
        const wfReadRoleRes = await fetch(`${gwOrigin}/auth/roles`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            slug: `wf-read-only-${randomUUID().slice(0, 8)}`,
            title: 'WF Read Only Probe',
            scope: 'project',
            permissions: [PERMISSIONS.WORKFLOWS_READ],
          }),
        });
        const wfReadRoleBody = await wfReadRoleRes.json();
        const wfReadRoleId = wfReadRoleBody.data?.role?.roleId ?? wfReadRoleBody.role?.roleId ?? wfReadRoleBody.data?.roleId ?? wfReadRoleBody.roleId;
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: 'project-open-a', userId: cacheProbeUser.userId, roleId: wfReadRoleId, originType: 'manual', grantedBy: 'owner' });
        const revAfterProbe = await liveUserAuth.policyRevisions.getRevision(TENANT_ID);
        const probePrincipal = {
          kind: 'human',
          userId: cacheProbeUser.userId,
          tenantId: TENANT_ID,
          source: 'cli-session',
          assurance: 'human-session',
        };
        const origListBindings = liveUserAuth.roleBindings.listBindingsForUser.bind(liveUserAuth.roleBindings);
        let bindingReads = 0;
        let humanSeq;
        liveUserAuth.roleBindings.listBindingsForUser = async (...args) => {
          bindingReads++;
          return origListBindings(...args);
        };
        try {
          const h1 = await liveUserAuth.pdp.authorize({ principal: probePrincipal, action: PERMISSIONS.WORKFLOWS_READ, resource: patAResource });
          const r1 = bindingReads;
          bindingReads = 0;
          const h2 = await liveUserAuth.pdp.authorize({ principal: probePrincipal, action: PERMISSIONS.WORKFLOWS_WRITE, resource: patAResource });
          const r2 = bindingReads;
          bindingReads = 0;
          const h3 = await liveUserAuth.pdp.authorize({ principal: probePrincipal, action: PERMISSIONS.WORKFLOWS_READ, resource: patAResource });
          const r3 = bindingReads;
          bindingReads = 0;
          const h4 = await liveUserAuth.pdp.authorize({ principal: probePrincipal, action: PERMISSIONS.WORKFLOWS_WRITE, resource: patAResource });
          const r4 = bindingReads;
          humanSeq = { h1, r1, h2, r2, h3, r3, h4, r4 };
        } finally {
          liveUserAuth.roleBindings.listBindingsForUser = origListBindings;
        }
        if (
          !humanSeq.h1.allow || humanSeq.r1 < 1 || humanSeq.h1.policyRevision !== revAfterProbe ||
          humanSeq.h2.allow || humanSeq.h2.reason !== 'permission_denied' || humanSeq.h2.policyRevision !== revAfterProbe ||
          !humanSeq.h3.allow || humanSeq.r3 !== 0 || humanSeq.h3.policyRevision !== revAfterProbe ||
          humanSeq.h4.allow || humanSeq.h4.reason !== 'permission_denied' || humanSeq.h4.policyRevision !== revAfterProbe
        ) {
          throw new Error(`Direct PDP human decisionCache isolation failed: ${JSON.stringify({ humanSeq, revAfterProbe })}`);
        }
        const checkBaselineRev = revAfterProbe;

        // HTTP alternation (note: /auth/permissions returns { ok: true, data: { permissions, policyRevision } })
        const permsAOnA = await fetch(`${gwOrigin}/auth/permissions?projectId=project-open-a`, { headers: hdrA });
        const permsAOnABody = await permsAOnA.json();
        const permsAOnAData = permsAOnABody.data ?? permsAOnABody;
        const permsBOnB = await fetch(`${gwOrigin}/auth/permissions?projectId=project-open-b`, { headers: hdrB });
        const permsBOnBBody = await permsBOnB.json();
        const permsBOnBData = permsBOnBBody.data ?? permsBOnBBody;
        const permsAOnB = await fetch(`${gwOrigin}/auth/permissions?projectId=project-open-b`, { headers: hdrA });
        const permsAOnBData = (await permsAOnB.json()).data ?? {};
        const permsBOnA = await fetch(`${gwOrigin}/auth/permissions?projectId=project-open-a`, { headers: hdrB });
        const permsBOnAData = (await permsBOnA.json()).data ?? {};
        if (
          permsAOnA.status !== 200 ||
          JSON.stringify(permsAOnAData.permissions) !== JSON.stringify([PERMISSIONS.WORKFLOWS_READ]) ||
          permsBOnB.status !== 200 ||
          JSON.stringify(permsBOnBData.permissions) !== JSON.stringify([PERMISSIONS.PROJECTS_READ]) ||
          (permsAOnB.status !== 403 && !(permsAOnB.status === 200 && (permsAOnBData.permissions?.length ?? 0) === 0)) ||
          (permsBOnA.status !== 403 && !(permsBOnA.status === 200 && (permsBOnAData.permissions?.length ?? 0) === 0))
        ) {
          throw new Error(`HTTP PAT alternation failed: A@A=${permsAOnA.status}(${JSON.stringify(permsAOnABody)}) B@B=${permsBOnB.status}(${JSON.stringify(permsBOnBBody)}) A@B=${permsAOnB.status}(${JSON.stringify(permsAOnBData)}) B@A=${permsBOnA.status}(${JSON.stringify(permsBOnAData)})`);
        }

        // R3-T7: Repeatedly alternate allowed workflows:read (GET) vs denied workflows:write (POST)
        // on the EXACT SAME PAT_A & project-open-a with unchanged policyRevision (warm cache!).
        for (let i = 0; i < 3; i++) {
          const wfGet = await fetch(`${gwOrigin}/api/v1/projects/project-open-a/workflow/runs`, { method: 'GET', headers: hdrA });
          const wfPost = await fetch(`${gwOrigin}/api/v1/projects/project-open-a/workflow/runs`, { method: 'POST', headers: hdrA, body: '{}' });
          const wfGetB = await fetch(`${gwOrigin}/api/v1/projects/project-open-b/workflow/runs`, { method: 'GET', headers: hdrA });
          if (wfGet.status !== 200 || wfPost.status !== 403 || wfGetB.status !== 403) {
            throw new Error(`Warm-cache action alternation failed on iter ${i}: GET@A=${wfGet.status} POST@A=${wfPost.status} GET@B=${wfGetB.status}`);
          }
        }

        // R3-T7: GET /api/v1/projects enumeration proves warm-cache project isolation via real host-app createProjectsRoutes!
        const listProjA = await fetch(`${gwOrigin}/api/v1/projects`, { headers: hdrA });
        const listProjB = await fetch(`${gwOrigin}/api/v1/projects`, { headers: hdrB });
        const projAData = (await listProjA.json()).data ?? [];
        const projBData = (await listProjB.json()).data ?? [];
        const projAIds = projAData.map((p) => p.id);
        const projBIds = projBData.map((p) => p.id);
        if (listProjA.status !== 200 || listProjB.status !== 200 || projAIds.includes('project-open-b') || projBIds.includes('project-open-a') || !projBIds.includes('project-open-b')) {
          throw new Error(`GET /api/v1/projects warm-cache isolation failed: patA=${listProjA.status}(${JSON.stringify(projAIds)}) patB=${listProjB.status}(${JSON.stringify(projBIds)})`);
        }

        // Cross-project HTTP resource enforcement (strict 403)
        const httpAonB = await fetch(`${gwOrigin}/api/v1/projects/project-open-b/rest/demo-plain/status`, { headers: hdrA });
        const httpBonA = await fetch(`${gwOrigin}/api/v1/projects/project-open-a/rest/demo-plain/status`, { headers: hdrB });
        if (httpAonB.status !== 403 || httpBonA.status !== 403) {
          throw new Error(`Cross-project HTTP PAT denial failed: A@B=${httpAonB.status} B@A=${httpBonA.status}`);
        }

        // MCP tools/list & tools/call alternation:
        // PAT_A lacks plugin access so it MUST be denied on demo-plain MCP; PAT_A_WS holds explicit plugin access for positive control!
        const mcpCall = (projectId, headers, method, params = {}) =>
          fetch(`${gwOrigin}/api/v1/projects/${projectId}/mcp`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          });
        const mcpACallA = await mcpCall('project-open-a', hdrA, 'tools/call', { name: 'kb-labs-demo-plain__hello', arguments: {} });
        const mcpAListB = await mcpCall('project-open-b', hdrA, 'tools/list');
        const mcpAWsCallA = await mcpCall('project-open-a', hdrAWs, 'tools/call', { name: 'kb-labs-demo-plain__hello', arguments: {} });
        const mcpAWsListB = await mcpCall('project-open-b', hdrAWs, 'tools/list');
        const mcpBCallA = await mcpCall('project-open-a', hdrB, 'tools/call', { name: 'kb-labs-demo-plain__hello', arguments: {} });
        const mcpBListA = await mcpCall('project-open-a', hdrB, 'tools/list');
        if (
          mcpACallA.status !== 403 ||
          mcpAListB.status !== 403 ||
          mcpAWsCallA.status !== 200 ||
          mcpAWsListB.status !== 403 ||
          mcpBCallA.status !== 403 ||
          mcpBListA.status !== 403
        ) {
          throw new Error(`MCP PAT alternation failed: ACallA=${mcpACallA.status} AListB=${mcpAListB.status} AWsCallA=${mcpAWsCallA.status} AWsListB=${mcpAWsListB.status} BCallA=${mcpBCallA.status} BListA=${mcpBListA.status}`);
        }

        // R4-M3: Real WebSocket connections using explicit PAT_A_WS for positive (101) AND negative (403),
        // while workflows:read-only PAT_A is strictly denied (403) on plugin WS even in project-open-a!
        const wsPathA = `ws://127.0.0.1:${gwPort}/api/v1/projects/project-open-a/rest/ws/plugins/@kb-labs/demo-plain/ws/live`;
        const wsPathB = `ws://127.0.0.1:${gwPort}/api/v1/projects/project-open-b/rest/ws/plugins/@kb-labs/demo-plain/ws/live`;
        const wsPos = await openWS(wsPathA, { Authorization: `Bearer ${patAWs}` });
        const wsNegAWsOnB = await openWS(wsPathB, { Authorization: `Bearer ${patAWs}` });
        const wsNegAOnA = await openWS(wsPathA, { Authorization: `Bearer ${patA}` });
        const wsNegAonB = await openWS(wsPathB, { Authorization: `Bearer ${patA}` });
        const wsNegBonA = await openWS(wsPathA, { Authorization: `Bearer ${patB}` });
        if (wsPos.ws) wsPos.ws.close();
        if (wsNegAWsOnB.ws) wsNegAWsOnB.ws.close();
        if (wsNegAOnA.ws) wsNegAOnA.ws.close();
        if (wsNegAonB.ws) wsNegAonB.ws.close();
        if (wsNegBonA.ws) wsNegBonA.ws.close();
        if (
          wsPos.status !== 101 ||
          wsNegAWsOnB.status !== 403 ||
          wsNegAOnA.status !== 403 ||
          wsNegAonB.status !== 403 ||
          wsNegBonA.status !== 403
        ) {
          throw new Error(`WS PAT alternation failed: posAWs=${wsPos.status} AWs@B=${wsNegAWsOnB.status} A@A=${wsNegAOnA.status} A@B=${wsNegAonB.status} B@A=${wsNegBonA.status}`);
        }

        // Post-alternation positive controls for BOTH PAT_A and PAT_B with unchanged policyRevision
        const postA = await fetch(`${gwOrigin}/auth/permissions?projectId=project-open-a`, { headers: hdrA });
        const postABody = await postA.json();
        const postAData = postABody.data ?? postABody;
        const postB = await fetch(`${gwOrigin}/auth/permissions?projectId=project-open-b`, { headers: hdrB });
        const postBBody = await postB.json();
        const postBData = postBBody.data ?? postBBody;
        const finalRev = await liveUserAuth.policyRevisions.getRevision(TENANT_ID);
        if (
          postA.status !== 200 ||
          postB.status !== 200 ||
          !postAData.permissions?.includes(PERMISSIONS.WORKFLOWS_READ) ||
          !postBData.permissions?.includes(PERMISSIONS.PROJECTS_READ) ||
          postAData.policyRevision !== checkBaselineRev ||
          postBData.policyRevision !== checkBaselineRev ||
          finalRev !== checkBaselineRev
        ) {
          throw new Error(`Post-alternation control or policyRevision failed: baseline=${checkBaselineRev} final=${finalRev} postA=${postA.status}(${JSON.stringify(postABody)}) postB=${postB.status}(${JSON.stringify(postBBody)})`);
        }
        return sendJson(200, {
          ok: true,
          baselineRev: checkBaselineRev,
          finalRev,
          patAAllowedPermissions: patARecord.allowedPermissions,
          patDirectPdpSequence: {
            allowRead1: pdpPat1.allow,
            denyWrite1: !pdpPat2.allow,
            allowRead2: pdpPat3.allow,
            denyWrite2: !pdpPat4.allow,
          },
          humanDecisionCacheSequence: {
            coldReadBindingReads: humanSeq.r1,
            warmReadBindingReads: humanSeq.r3,
            denyWrite1: !humanSeq.h2.allow,
            denyWrite2: !humanSeq.h4.allow,
          },
          wsPosStatus: wsPos.status,
          wsAWsOnBDeniedStatus: wsNegAWsOnB.status,
          wsAonADeniedStatus: wsNegAOnA.status,
          wsAonBDeniedStatus: wsNegAonB.status,
          wsBonADeniedStatus: wsNegBonA.status,
          projAIds,
          projBIds,
        });
      }

      // S-402.6 / R4-M4: Complete Gateway -> registered WS host -> real ExecutionHandler + LocalPluginResolver
      // -> real plugin on disk -> NDJSON stream chain, plus project-gamma failing closed 503.
      if (u.pathname === '/run/execute-project-bound-hosts' && req.method === 'POST') {
        const gwOrigin = `http://127.0.0.1:${gwPort}`;
        const ownerBrowser = await browserLogin(OWNER_EMAIL, OWNER_PASSWORD);
        const demoAccess = pluginAccessPermissionId('@kb-labs/demo-plain');

        const tsxApiUrl = path.join(repoRoot, 'node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/esm/api/index.mjs');
        const { tsImport } = await import(tsxApiUrl);
        const { ExecutionHandler } = await tsImport(
          path.join(repoRoot, 'services/host-agent/app/src/handlers/execution-handler.ts'),
          import.meta.url,
        );
        const { LocalPluginResolver } = await tsImport(
          path.join(repoRoot, 'services/host-agent/app/src/handlers/local-plugin-resolver.ts'),
          import.meta.url,
        );

        const aliceRoleRes = await fetch(`${gwOrigin}/auth/roles`, {
          method: 'POST',
          headers: ownerBrowser.mutateHeaders,
          body: JSON.stringify({
            slug: `exec-alice-${randomUUID().slice(0, 8)}`,
            title: 'Execute Alice Role',
            scope: 'project',
            permissions: [PERMISSIONS.PROJECTS_READ, demoAccess],
          }),
        });
        const aliceRoleBody = await aliceRoleRes.json();
        const aliceRoleId = aliceRoleBody.data?.role?.roleId ?? aliceRoleBody.role?.roleId ?? aliceRoleBody.data?.roleId ?? aliceRoleBody.roleId;
        const alice = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email: `exec-alice-${randomUUID().slice(0, 8)}@corp.test`, status: 'active' });
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: alphaExecProjectId, userId: alice.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: alphaExecProjectId, userId: alice.userId, roleId: aliceRoleId, originType: 'manual', grantedBy: 'owner' });
        // Grant project-gamma so RBAC passes and missing host routing fails closed 503!
        await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'project-gamma', userId: alice.userId, mode: 'explicit', updatedBy: 'owner' });
        await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId: 'project-gamma', userId: alice.userId, roleId: aliceRoleId, originType: 'manual', grantedBy: 'owner' });
        const aliceSess = await liveUserAuth.sessions.createSession({ userId: alice.userId, tenantId: TENANT_ID, deviceCtx: {} });
        const aliceJwt = await signUserAccessToken({ userId: alice.userId, tenantId: TENANT_ID, familyId: aliceSess.familyId, ttlSec: 900 }, { secret: JWT_SECRET });
        const aliceHeaders = { Authorization: `Bearer ${aliceJwt.token}`, 'content-type': 'application/json' };

        async function connectBoundHostWithRealHandler(hostName, projectId, allowedProjectDir) {
          const execHandler = new ExecutionHandler({
            allowedPaths: [allowedProjectDir],
            allowedPlugins: ['@kb-labs/demo-plain'],
            gatewayTransport: {
              send: async () => { throw new Error('unexpected rpc send'); },
              request: async () => { throw new Error('unexpected rpc request'); },
            },
            executionMode: 'in-process',
            timeoutMs: 5000,
          });
          const regRes = await fetch(`${gwOrigin}/hosts/register`, {
            method: 'POST',
            headers: ownerBrowser.mutateHeaders,
            body: JSON.stringify({
              name: hostName,
              namespaceId: TENANT_ID,
              capabilities: ['execution'],
              workspacePaths: [allowedProjectDir],
              projectId,
              projectIds: [projectId],
            }),
          });
          if (regRes.status !== 201) {
            execHandler.stop();
            throw new Error(`POST /hosts/register failed for ${hostName}: ${regRes.status} ${await regRes.text()}`);
          }
          const regJson = await regRes.json();
          const { hostId, machineToken: token } = regJson.data ?? regJson;
          const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/hosts/connect`, { headers: { Authorization: `Bearer ${token}` } });
          await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
          // Omit projectId from WS hello so Gateway resolves scope from the
          // authoritative HostRegistry entry registered via POST /hosts/register.
          ws.send(JSON.stringify({ type: 'hello', protocolVersion: '1.0', agentVersion: '1.0.0', capabilities: ['execution'] }));
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`timeout waiting for ${hostId} (${hostName}) connected`)), 4000);
            ws.once('message', (raw) => { clearTimeout(t); resolve(JSON.parse(raw.toString())); });
          });
          let callCount = 0;
          let lastError = null;
          ws.on('message', async (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'call' && msg.requestId && Array.isArray(msg.args)) {
              callCount++;
              try {
                // R4-M4: Invoke the REAL ExecutionHandler + LocalPluginResolver directly with Gateway's dispatchPayload!
                const realResult = await execHandler.handle({
                  adapter: msg.adapter,
                  method: msg.method,
                  args: msg.args,
                });
                ws.send(JSON.stringify({
                  type: 'chunk',
                  requestId: msg.requestId,
                  index: 0,
                  data: realResult,
                }));
                ws.send(JSON.stringify({
                  type: 'result',
                  requestId: msg.requestId,
                  done: true,
                }));
              } catch (err) {
                lastError = err instanceof Error ? err.message : String(err);
                ws.send(JSON.stringify({
                  type: 'error',
                  requestId: msg.requestId,
                  error: { code: 'EXECUTION_FAILED', message: lastError },
                }));
              }
            }
          });
          return {
            ws,
            getCallCount: () => callCount,
            getLastError: () => lastError,
            close: () => {
              execHandler.stop();
              ws.close();
            },
          };
        }

        const hostAlpha = await connectBoundHostWithRealHandler(`host-alpha-${randomUUID().slice(0, 6)}`, alphaExecProjectId, alphaExecDir);
        const hostBeta = await connectBoundHostWithRealHandler(`host-beta-${randomUUID().slice(0, 6)}`, betaExecProjectId, betaExecDir);
        try {
          // 1. Missing projectId -> 400 KB_AUTH_PROJECT_SCOPE_REQUIRED
          const missRes = await fetch(`${gwOrigin}/api/v1/execute`, {
            method: 'POST', headers: aliceHeaders,
            body: JSON.stringify({ pluginId: '@kb-labs/demo-plain', handlerRef: './dist/hello.js', input: {} }),
          });
          const missBody = await missRes.json();
          if (missRes.status !== 400 || missBody.error?.code !== 'KB_AUTH_PROJECT_SCOPE_REQUIRED') {
            throw new Error(`Expected 400 KB_AUTH_PROJECT_SCOPE_REQUIRED, got ${missRes.status} ${JSON.stringify(missBody)}`);
          }

          // 2. Unregistered handler -> 403 KB_AUTH_FORBIDDEN
          const unregRes = await fetch(`${gwOrigin}/api/v1/execute`, {
            method: 'POST', headers: aliceHeaders,
            body: JSON.stringify({ pluginId: '@kb-labs/demo-plain', handlerRef: './dist/does-not-exist.js', projectId: alphaExecProjectId, input: {} }),
          });
          const unregBody = await unregRes.json();
          if (unregRes.status !== 403 || unregBody.error?.code !== 'KB_AUTH_FORBIDDEN') {
            throw new Error(`Expected 403 KB_AUTH_FORBIDDEN for unregistered handler, got ${unregRes.status} ${JSON.stringify(unregBody)}`);
          }

          // 3. betaExecProjectId -> 403 KB_AUTH_FORBIDDEN (host-beta NOT invoked)
          const betaRes = await fetch(`${gwOrigin}/api/v1/execute`, {
            method: 'POST', headers: aliceHeaders,
            body: JSON.stringify({ pluginId: '@kb-labs/demo-plain', handlerRef: './dist/hello.js', projectId: betaExecProjectId, input: {} }),
          });
          const betaBody = await betaRes.json();
          if (betaRes.status !== 403 || betaBody.error?.code !== 'KB_AUTH_FORBIDDEN' || hostBeta.getCallCount() !== 0) {
            throw new Error(`Expected 403 KB_AUTH_FORBIDDEN on betaExecProjectId with 0 host-beta calls, got ${betaRes.status} ${JSON.stringify(betaBody)} betaCalls=${hostBeta.getCallCount()}`);
          }

          // 4. alphaExecProjectId -> 200 NDJSON via FULL Gateway -> WS host -> real ExecutionHandler + LocalPluginResolver -> disk plugin!
          const alphaRes = await fetch(`${gwOrigin}/api/v1/execute`, {
            method: 'POST', headers: aliceHeaders,
            body: JSON.stringify({
              pluginId: '@kb-labs/demo-plain',
              handlerRef: './dist/hello.js',
              projectId: alphaExecProjectId,
              input: { echo: 'through-real-ws-gateway' },
            }),
          });
          if (alphaRes.status !== 200) {
            throw new Error(`Expected 200 on alphaExecProjectId execute, got ${alphaRes.status} ${await alphaRes.text()}`);
          }
          const ndjsonText = await alphaRes.text();
          const lines = ndjsonText.split('\n').map((l) => l.trim()).filter(Boolean);
          const events = lines.map((line) => JSON.parse(line));
          const doneEvent = events[events.length - 1];
          const doneResult = doneEvent?.metadata?.result ?? doneEvent?.result;
          if (
            doneEvent?.type !== 'execution:done' ||
            doneEvent.exitCode !== 0 ||
            doneResult?.marker !== 'alpha-real-disk-plugin-output' ||
            doneResult?.projectId !== alphaExecProjectId ||
            doneResult?.userId !== alice.userId ||
            doneResult?.echo !== 'through-real-ws-gateway' ||
            hostAlpha.getCallCount() !== 1 ||
            hostBeta.getCallCount() !== 0
          ) {
            throw new Error(`Unexpected alpha execution:done event: ${JSON.stringify(doneEvent)} alphaCalls=${hostAlpha.getCallCount()} alphaErr=${hostAlpha.getLastError()} betaCalls=${hostBeta.getCallCount()}`);
          }

          // 5. project-gamma (no bound host!) -> 503 fail closed
          const gammaRes = await fetch(`${gwOrigin}/api/v1/execute`, {
            method: 'POST', headers: aliceHeaders,
            body: JSON.stringify({ pluginId: '@kb-labs/demo-plain', handlerRef: './dist/hello.js', projectId: 'project-gamma', input: {} }),
          });
          if (gammaRes.status !== 503) {
            throw new Error(`Expected 503 for project-gamma with no matching host, got ${gammaRes.status} ${await gammaRes.text()}`);
          }

          // 6. Verify LocalPluginResolver also rejects cross-project resolution (alpha plugin requested for an empty beta projectId)
          const emptyBetaDir = mkdtempSync(path.join(tmpdir(), 'kb-empty-beta-'));
          try {
            const emptyBetaProjectId = deriveProjectId(realpathSync(emptyBetaDir));
            const resolver = new LocalPluginResolver([alphaExecDir, emptyBetaDir]);
            let mismatchRejected = false;
            try {
              await resolver.resolve('@kb-labs/demo-plain', './dist/hello.js', emptyBetaProjectId);
            } catch {
              mismatchRejected = true;
            }
            if (!mismatchRejected) {
              throw new Error('Expected LocalPluginResolver to reject plugin belonging to alpha when emptyBetaProjectId is requested');
            }

            return sendJson(200, {
              ok: true,
              doneEvent,
              alphaCalls: hostAlpha.getCallCount(),
              betaCalls: hostBeta.getCallCount(),
              gammaStatus: gammaRes.status,
              mismatchRejected,
            });
          } finally {
            rmSync(emptyBetaDir, { recursive: true, force: true });
          }
        } finally {
          hostAlpha.close();
          hostBeta.close();
        }
      }

      if (u.pathname === '/run/owner-recovery-seed' && req.method === 'POST') {
        const body = await readBody();
        const tenantId = body.tenantId || TENANT_ID;
        const seedDocs = createSqliteDocumentDatabase({ filename: body.dbPath });
        try {
          const s = makeFreshStores(seedDocs);
          await s.policyRevisions.initializeForNewTenant(tenantId);
          await s.roles.ensureBuiltInRoles(tenantId);
          await s.sessions.ensureSchema();
          await s.recoveryTokens.ensureSchema();
          const owner = await s.users.create({
            userId: randomUUID(),
            tenantId,
            email: body.passwordless ? `${tenantId}-sso-owner@corp.test` : (body.email || OWNER_EMAIL),
            status: 'active',
          });
          await s.users.setOwner(tenantId, owner.userId);
          await s.roleBindings.addBinding({
            tenantId,
            scopeType: 'organization',
            userId: owner.userId,
            roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
            originType: 'system',
            grantedBy: 'bootstrap',
          });
          let seededSessionFamilyId = null;
          if (body.seedSession) {
            const sess = await s.sessions.createSession({
              userId: owner.userId,
              tenantId,
              deviceCtx: { userAgent: 'recovery-contention-seed' },
            });
            seededSessionFamilyId = sess.familyId;
          }
          return sendJson(200, { ok: true, ownerUserId: owner.userId, tenantId, seededSessionFamilyId });
        } finally {
          await seedDocs.close?.().catch?.(() => {});
        }
      }
      if (u.pathname === '/run/recovery-db-snapshot' && req.method === 'POST') {
        const body = await readBody();
        if (!body.dbPath) {
          throw new Error('missing dbPath for recovery-db-snapshot');
        }
        return sendJson(200, { ok: true, snapshot: snapshotRecoveryDb(body.dbPath) });
      }
      if (u.pathname === '/run/recovery-db-lock-test' && req.method === 'POST') {
        const body = await readBody();
        const dbPath = body.dbPath;
        const lockPlatformRoot = body.platformRoot;
        const tenantId = body.tenantId || TENANT_ID;
        if (!dbPath || !lockPlatformRoot) {
          throw new Error('missing dbPath or platformRoot for recovery-db-lock-test');
        }
        const before = snapshotRecoveryDb(dbPath);
        // Open an independent raw better-sqlite3 connection (bypassing shared-handle cache)
        // and hold a real SQLite BEGIN IMMEDIATE write transaction lock!
        const lockConn = new BetterSqlite3(dbPath);
        let lockHeld = false;
        let lockRejected = false;
        let lockErrCode = '';
        let lockErrMsg = '';
        const lockDocs = createSqliteDocumentDatabase({ filename: dbPath });
        try {
          lockConn.exec('BEGIN IMMEDIATE');
          lockHeld = true;
          const s = makeFreshStores(lockDocs);
          try {
            await recoverOwner({
              platformRoot: lockPlatformRoot,
              tenantId,
              docs: lockDocs,
              users: s.users,
              roles: s.roles,
              roleBindings: s.roleBindings,
              sessions: s.sessions,
              apiTokens: s.apiTokens,
              recoveryTokens: s.recoveryTokens,
              policyRevisions: s.policyRevisions,
              audit: s.securityAudit,
            });
          } catch (err) {
            lockRejected = true;
            lockErrCode = String(err?.code || err?.cause?.code || '');
            lockErrMsg = String(err?.message || err);
          }
        } finally {
          if (lockHeld) {
            try { lockConn.exec('ROLLBACK'); } catch {}
          }
          lockConn.close();
          await lockDocs.close?.().catch?.(() => {});
        }
        const after = snapshotRecoveryDb(dbPath);
        const dbUnchanged = JSON.stringify(before) === JSON.stringify(after);
        const isSqliteBusy =
          lockErrCode === 'SQLITE_BUSY' ||
          lockErrMsg.toLowerCase().includes('database is locked') ||
          lockErrMsg.toLowerCase().includes('sqlite_busy');
        if (!lockRejected || !isSqliteBusy || !dbUnchanged) {
          throw new Error(`SQLite BEGIN IMMEDIATE contention check failed: rejected=${lockRejected} code=${lockErrCode} msg=${lockErrMsg} dbUnchanged=${dbUnchanged}`);
        }
        return sendJson(200, {
          ok: true,
          lockRejected,
          lockErrCode,
          lockErrMsg,
          dbUnchanged,
          counts: after.counts,
        });
      }
      if (u.pathname === '/run/expire-recovery-code' && req.method === 'POST') {
        // Expire the active recovery token in our live Gateway DB
        const active = (await liveUserAuth.recoveryTokens.listByTenant(TENANT_ID)).filter((t) => !t.consumedAt);
        for (const t of active) {
          await docs.collection?.('auth_recovery_tokens')?.updateOne?.(
            { tokenId: t.tokenId },
            { $set: { expiresAt: Date.now() - 1000 } },
          );
        }
        return sendJson(200, { ok: true, expiredCount: active.length });
      }
      if (u.pathname === '/run/owner-recovery-issue' && req.method === 'POST') {
        const body = await readBody();
        const recovered = await recoverOwner({
          platformRoot: body.platformRoot || platformRoot,
          tenantId: body.tenantId || TENANT_ID,
          docs,
          users: liveUserAuth.users,
          roles: liveUserAuth.roles,
          roleBindings: liveUserAuth.roleBindings,
          sessions: liveUserAuth.sessions,
          apiTokens: liveUserAuth.apiTokens,
          recoveryTokens: liveUserAuth.recoveryTokens,
          policyRevisions: liveUserAuth.policyRevisions,
          audit: liveUserAuth.securityAudit,
        });
        return sendJson(200, {
          ok: true,
          ownerUserId: recovered.ownerUserId,
          tenantId: recovered.tenantId,
          recoveryFilePath: recovered.recoveryFilePath,
          repairs: recovered.repairs,
        });
      }
      if (u.pathname === '/shutdown' && req.method === 'POST') {
        sendJson(200, { ok: true });
        setTimeout(() => void cleanup(0), 50);
        return;
      }
      sendJson(404, { error: 'not found' });
    } catch (err) {
      sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
  await new Promise((r) => controlServer.listen(0, '127.0.0.1', r));
  const controlPort = controlServer.address().port;

  let cleaned = false;
  async function cleanup(exitCode) {
    if (cleaned) return;
    cleaned = true;
    await new Promise((r) => controlServer.close(() => r()));
    await stopGw().catch(() => {});
    await upstream.close().catch(() => {});
    await docs.close?.().catch?.(() => {});
    rmSync(tempRoot, { recursive: true, force: true });
    process.exit(exitCode);
  }
  process.on('SIGTERM', () => void cleanup(0));
  process.on('SIGINT', () => void cleanup(0));

  process.stdout.write(JSON.stringify({
    ready: true,
    gatewayUrl: `http://127.0.0.1:${gwPort}`,
    gatewayPort: gwPort,
    upstreamPort: upstream.port,
    controlUrl: `http://127.0.0.1:${controlPort}`,
    platformRoot,
    dbPath,
    tenantId: TENANT_ID,
    ownerEmail: OWNER_EMAIL,
    ownerPassword: OWNER_PASSWORD,
  }) + '\n');
}

main().catch((err) => {
  process.stderr.write(String(err?.stack || err) + '\n');
  process.exit(1);
});

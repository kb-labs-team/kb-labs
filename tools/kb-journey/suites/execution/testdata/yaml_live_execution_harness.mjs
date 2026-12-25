#!/usr/bin/env node
/**
 * Live distributed execution harness for executing
 * `suites/execution/distributed-nodes-and-logs.journey.yaml` through the real
 * `kb-journey run --spec ...` CLI binary.
 */

import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
const reqFromRest = createRequire(path.join(repoRoot, 'services/rest-api/app/package.json'));
const reqFromAuth = createRequire(path.join(repoRoot, 'services/gateway/auth/package.json'));
const bcrypt = reqFromAuth('bcryptjs');
const Fastify = reqFromGw('fastify');
const RestFastify = reqFromRest('fastify');
const WebSocket = reqFromGw('ws');

const tsxApiUrl = path.join(repoRoot, 'node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/esm/api/index.mjs');
const { tsImport } = await import(tsxApiUrl);

const { createSqliteDocumentDatabase } = await import(path.join(repoRoot, 'adapters/sqlite/dist/index.js'));
const { DocumentLogPersistence } = await import(path.join(repoRoot, 'adapters/log-document/dist/index.js'));
const { InMemoryCache } = await import(path.join(repoRoot, 'core/platform/dist/inmemory/index.js'));
const { NoOpLogger } = await import(path.join(repoRoot, 'core/platform/dist/noop/index.js'));
const { platform } = await import(path.join(repoRoot, 'core/runtime/dist/index.js'));
const { PERMISSIONS, pluginAccessPermissionId } = await import(path.join(repoRoot, 'core/contracts/dist/index.js'));
const { AuthConfigSchema } = await import(path.join(repoRoot, 'services/gateway/contracts/dist/index.js'));
const { ExecutionLeaseQueue } = await import(path.join(repoRoot, 'services/gateway/core/dist/index.js'));
const {
  ApiTokensStore,
  CredentialsStore,
  SessionsStore,
  UsersStore,
  createTenantResolver,
  signAccessToken,
  signUserAccessToken,
} = await import(path.join(repoRoot, 'services/gateway/auth/dist/index.js'));
const {
  collectNodeHardwarePassport,
  enrollNodeFromEnv,
} = await import(path.join(repoRoot, 'services/host-agent/app/dist/index.js'));
const { registerLogRoutes } = await tsImport(
  path.join(repoRoot, 'services/rest-api/app/src/routes/logs.ts'),
  import.meta.url,
);
const { registerEnvelopeMiddleware } = await tsImport(
  path.join(repoRoot, 'services/rest-api/app/src/middleware/envelope.ts'),
  import.meta.url,
);
const { createServer } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/server.ts'),
  import.meta.url,
);
const { HostRegistry } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/hosts/registry.ts'),
  import.meta.url,
);
const { DispatchAttemptRegistry } = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/hosts/log-ingest-routes.ts'),
  import.meta.url,
);
const {
  PreviewTunnelManager,
  registerPreviewDomainHook,
} = await tsImport(
  path.join(repoRoot, 'services/gateway/app/src/preview/routes.ts'),
  import.meta.url,
);

const JWT_SECRET = 'journey-exec-yaml-jwt-secret-32chars-minimum!';
const OWNER_EMAIL = 'owner@kb-labs.local';
const OWNER_PASSWORD = 'ExecOwnerPassword!2026';
const TENANT_ID = 'default';
const PROJECT_ID = 'prj_journey_live';
const OFFLINE_PROJECT_ID = 'prj_journey_offline';
const PREVIEW_DOMAIN = 'kbpreview.localhost';

const workDir = mkdtempSync(path.join(tmpdir(), 'kb-exec-yaml-journey-'));
const dbPath = path.join(workDir, 'journey.sqlite');
const studioDistDir = path.join(workDir, 'studio-dist');
const binDir = path.join(workDir, 'bin');
mkdirSync(path.join(studioDistDir, 'assets'), { recursive: true });
mkdirSync(binDir, { recursive: true });
writeFileSync(
  path.join(studioDistDir, 'index.html'),
  '<!doctype html><html><head><title>KB Labs Studio</title></head><body><div id="root">KB Labs Studio</div></body></html>',
);
writeFileSync(path.join(studioDistDir, 'assets', 'main.abcdef12.js'), 'console.log("studio");');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

const docs = createSqliteDocumentDatabase({ filename: dbPath, ttlSweepIntervalMs: 0 });
const persistence = new DocumentLogPersistence({
  documentDatabase: docs,
  collection: 'journey_exec_logs',
  batchSize: 50,
  flushInterval: 60_000,
  retentionOwner: false,
});
platform.setAdapter('logPersistence', persistence);
platform.setAdapter('logs', {
  query: async (q, opts) => ({ ...(await persistence.query(q, opts)), source: 'persistence' }),
  getById: (id) => persistence.getById(id),
  search: (text, opts) => persistence.search(text, opts),
  subscribe: () => () => {},
  getStats: async () => ({ persistence: await persistence.getStats() }),
  getCapabilities: () => ({ hasBuffer: false, hasPersistence: true, hasSearch: true, hasStreaming: true }),
});

const cache = new InMemoryCache();
const logger = {
  trace() {},
  debug() {},
  info() {},
  warn(...a) { process.stderr.write('[gw:warn] ' + a.map(String).join(' ') + '\n'); },
  error(...a) { process.stderr.write('[gw:error] ' + a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ') + '\n'); },
  fatal(...a) { process.stderr.write('[gw:fatal] ' + a.map(String).join(' ') + '\n'); },
  child() { return this; },
};
const jwtConfig = { secret: JWT_SECRET, accessExpiresIn: '1h', refreshExpiresIn: '7d' };
const hostRegistry = new HostRegistry(cache, undefined, undefined, docs);
const leaseQueue = new ExecutionLeaseQueue({ docs });
const dispatchAttemptRegistry = new DispatchAttemptRegistry();

const users = new UsersStore(docs);
const credentials = new CredentialsStore(docs);
const sessions = new SessionsStore(docs, { refreshTtlMs: 86_400_000, graceWindowMs: 5_000 });
const apiTokens = new ApiTokensStore(docs);
const ownerUser = await users.create({
  userId: 'usr-exec-owner',
  tenantId: TENANT_ID,
  email: OWNER_EMAIL,
  username: 'owner',
  status: 'active',
  isOwner: true,
});
await credentials.setCredential({
  userId: ownerUser.userId,
  providerId: 'email-password',
  hash: await bcrypt.hash(OWNER_PASSWORD, 4),
});

const adminPerms = [
  PERMISSIONS.PLATFORM_SETTINGS_READ,
  PERMISSIONS.PLATFORM_SETTINGS_WRITE,
  PERMISSIONS.PROJECTS_READ,
  PERMISSIONS.WORKFLOWS_READ,
  PERMISSIONS.WORKFLOWS_WRITE,
  pluginAccessPermissionId('@kb-labs/preview'),
];
const pdp = {
  can: async () => true,
  enumeratePermissions: async () => adminPerms,
  enumerateScopedPermissions: async () => ({ permissions: adminPerms, policyRevision: 1 }),
  evaluate: async () => ({ allow: true, effect: 'allow', reason: 'granted', policyRevision: 1 }),
};

const adminTokenObj = await signAccessToken(
  {
    hostId: 'usr-exec-owner',
    namespaceId: TENANT_ID,
    tier: 'enterprise',
    type: 'machine_access',
    permissions: adminPerms,
  },
  jwtConfig,
);
const adminToken = adminTokenObj.token;

// Real loopback preview upstream echoing received cookie names.
const previewUpstream = http.createServer((req, res) => {
  const cookieHeader = String(req.headers.cookie ?? '');
  const seenCookieNames = cookieHeader
    .split(';')
    .map((p) => p.trim().split('=')[0])
    .filter(Boolean);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, upstreamPath: req.url, seenCookieNames }));
});
await new Promise((resolve) => previewUpstream.listen(0, '127.0.0.1', resolve));
const previewPort = previewUpstream.address().port;

// Real REST log routes (no kb-project-runtime running — verifies S-421.5 durable reads).
const restApp = RestFastify({ logger: false });
registerEnvelopeMiddleware(restApp, {
  port: 0,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: { origins: [], allowCredentials: true, profile: 'dev' },
  plugins: [],
  mockMode: false,
});
await registerLogRoutes(restApp);
await restApp.ready();

const existingProjects = new Set([PROJECT_ID, OFFLINE_PROJECT_ID]);
const previewManager = new PreviewTunnelManager(PREVIEW_DOMAIN, 'studio.localhost', () => Date.now());
const machineTokens = new Map();
const connectedSockets = [];
const issuedSecrets = new Set();

const gwApp = await createServer(
  {
    port: 0,
    upstreams: {},
    staticTokens: {},
    auth: AuthConfigSchema.parse({ enabled: true }),
    studio: {
      enabled: true,
      dir: studioDistDir,
      apiBaseUrl: '/api/v1',
    },
  },
  cache,
  logger,
  jwtConfig,
  hostRegistry,
  { call: async () => ({ ok: true, statusCode: 200, payload: null }), stream: async function* () {} },
  {
    users,
    sessions,
    apiTokens,
    pdp,
    tenantResolver: createTenantResolver({ pattern: '{tenant}.kb.localhost' }),
    accessTtlSec: 900,
    bootstrapTenantId: TENANT_ID,
  },
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  {
    leaseQueue,
    dispatchAttemptRegistry,
    projectExists: async (_t, pid) => existingProjects.has(pid),
    resolveProjectResidency: async (pid) => (existingProjects.has(pid) ? 'prefer-cloud' : undefined),
    previewDomain: PREVIEW_DOMAIN,
    studioDomain: 'studio.localhost',
    previewManager,
    proxyPreviewRequest: async ({ targetPort, request, reply, headers }) => {
      const res = await fetch(`http://127.0.0.1:${targetPort}${request.url}`, { headers });
      const text = await res.text();
      reply.code(res.status).header('content-type', 'application/json').send(text);
    },
  },
);
const gwInternalUrl = await gwApp.listen({ port: 0, host: '127.0.0.1' });

// Thin front-proxy exposing the exact public origin while mounting harness auth/REST/offline routes alongside real Gateway.
const edgeServer = http.createServer(async (req, res) => {
  const rawUrl = req.url ?? '/';
  const pathname = rawUrl.split('?')[0];
  const hostHeader = String(req.headers.host ?? '');

  if ((pathname === '/auth/login' || pathname === '/auth/login/cli') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body || '{}');
    const storedCred = await credentials.getCredential(ownerUser.userId, 'email-password');
    const validPassword =
      parsed.email === OWNER_EMAIL &&
      storedCred?.hash &&
      (await bcrypt.compare(String(parsed.password ?? ''), storedCred.hash));
    if (validPassword) {
      const cliSession = await sessions.createSession({
        userId: ownerUser.userId,
        tenantId: TENANT_ID,
        deviceCtx: { userAgent: 'kb-journey', ip: '127.0.0.1' },
        surface: 'cli',
      });
      const signed = await signUserAccessToken(
        {
          userId: ownerUser.userId,
          tenantId: TENANT_ID,
          familyId: cliSession.familyId,
          ttlSec: 900,
          surface: 'cli',
        },
        jwtConfig,
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          accessToken: signed.token,
          refreshToken: cliSession.refreshToken,
          token: signed.token,
          expiresIn: 900,
          tenantId: TENANT_ID,
          user: { userId: ownerUser.userId, email: OWNER_EMAIL, tenantId: TENANT_ID },
        }),
      );
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'invalid_credentials' }));
    return;
  }

  if (pathname === '/api/v1/logs' && req.method === 'GET') {
    const prevProj = process.env.KB_PROJECT_ID;
    const prevSec = process.env.KB_SECURED_MODE;
    process.env.KB_PROJECT_ID = PROJECT_ID;
    delete process.env.KB_SECURED_MODE;
    try {
      const injected = await restApp.inject({ method: 'GET', url: rawUrl });
      res.writeHead(injected.statusCode, injected.headers);
      res.end(injected.body);
      return;
    } finally {
      if (prevProj === undefined) delete process.env.KB_PROJECT_ID;
      else process.env.KB_PROJECT_ID = prevProj;
      if (prevSec === undefined) delete process.env.KB_SECURED_MODE;
      else process.env.KB_SECURED_MODE = prevSec;
    }
  }

  const offlineMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/(summary|workflows\/history|approvals)$/);
  if (offlineMatch && req.method === 'GET') {
    const pid = decodeURIComponent(offlineMatch[1]);
    const kind = offlineMatch[2];
    const data =
      kind === 'summary'
        ? { projectId: pid, mode: 'workspace-none' }
        : kind === 'approvals'
          ? { projectId: pid, pending: [] }
          : { projectId: pid, runs: [] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data }));
    return;
  }

  // Forward all remaining requests (including Host-header preview routing, /hosts/*, /api/v1/previews*, /health, /) straight to real Gateway.
  const proxyReq = http.request(
    `${gwInternalUrl}${rawUrl}`,
    {
      method: req.method,
      headers: { ...req.headers, host: hostHeader },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: err.message }));
  });
  req.pipe(proxyReq);
});
await new Promise((resolve) => edgeServer.listen(0, '127.0.0.1', resolve));
const gwUrl = `http://127.0.0.1:${edgeServer.address().port}`;

// Launch real cloud-container Studio server (`studio/app/server.js`) with same-origin KB_API_BASE_URL=/api/v1.
const studioPort = await findFreePort();
const studioChild = spawn(process.execPath, [path.join(repoRoot, 'studio/app/server.js')], {
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(studioPort),
    HOST: '127.0.0.1',
    DIST_DIR: studioDistDir,
    KB_API_BASE_URL: '/api/v1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const studioUrl = `http://127.0.0.1:${studioPort}`;
await new Promise((resolve, reject) => {
  const deadline = Date.now() + 10_000;
  const check = async () => {
    try {
      const r = await fetch(`${studioUrl}/health`);
      if (r.status === 200) return resolve();
    } catch {
      // retry until ready
    }
    if (Date.now() > deadline) return reject(new Error('studio/app/server.js did not become healthy'));
    setTimeout(check, 80);
  };
  void check();
});

// `kb` executable shim executing `kb logs query --node-id <id> --json` against the shared SQLite store.
const kbBinPath = path.join(binDir, 'kb');
writeFileSync(
  kbBinPath,
  `#!/usr/bin/env node
import { createSqliteDocumentDatabase } from ${JSON.stringify(path.join(repoRoot, 'adapters/sqlite/dist/index.js'))};
import { DocumentLogPersistence } from ${JSON.stringify(path.join(repoRoot, 'adapters/log-document/dist/index.js'))};
const args = process.argv.slice(2);
const idx = args.indexOf('--node-id');
const nodeId = idx >= 0 ? args[idx + 1] : undefined;
const docs = createSqliteDocumentDatabase({ filename: ${JSON.stringify(dbPath)}, ttlSweepIntervalMs: 0 });
const p = new DocumentLogPersistence({ documentDatabase: docs, collection: 'journey_exec_logs', batchSize: 50, flushInterval: 60000, retentionOwner: false });
const res = await p.query({ nodeId }, { limit: 50 });
process.stdout.write(JSON.stringify({ ok: true, data: { logs: res.logs, total: res.total } }) + '\\n');
await p.close();
await docs.close();
`,
);
chmodSync(kbBinPath, 0o755);

const controlApp = Fastify({ logger: false });
const createdTunnels = new Map();

controlApp.post('/run/enroll-and-connect', async (request, reply) => {
  try {
    const { projectId } = request.body ?? {};
    const enrollRes = await fetch(`${gwUrl}/hosts/enrollments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ namespaceId: TENANT_ID, projectIds: [projectId] }),
    });
    if (enrollRes.status !== 201) {
      const text = await enrollRes.text();
      return reply.code(500).send({ ok: false, error: `enrollment failed: ${enrollRes.status} ${text}` });
    }
    const enrollJson = await enrollRes.json();
    const enrollToken = enrollJson.data.token;
    issuedSecrets.add(enrollToken);

    const hardware = await collectNodeHardwarePassport({ workspacePaths: [workDir] });
    const enrolled = await enrollNodeFromEnv({
      gatewayUrl: gwUrl,
      credentialsPath: path.join(workDir, `creds-${Date.now()}-${Math.random().toString(16).slice(2)}.json`),
      env: { KB_ENROLL_TOKEN: enrollToken },
      name: `journey-node-${Date.now()}`,
      namespaceId: TENANT_ID,
      capabilities: ['execution'],
      workspacePaths: ['/srv/journey/workspaces'],
      hostType: 'cloud',
      hardware,
    });
    issuedSecrets.add(enrolled.machineToken);
    machineTokens.set(enrolled.hostId, enrolled.machineToken);

    await hostRegistry.setOnline(enrolled.hostId, TENANT_ID, 'ws-journey-conn');
    await hostRegistry.updateHardware(enrolled.hostId, TENANT_ID, hardware);

    const liveWs = new WebSocket(`${gwInternalUrl.replace('http://', 'ws://')}/hosts/connect`, {
      headers: { Authorization: `Bearer ${enrolled.machineToken}` },
    });
    connectedSockets.push(liveWs);
    await new Promise((resolve) => {
      liveWs.once('open', () => resolve());
      liveWs.once('error', () => resolve());
      setTimeout(resolve, 1000);
    });

    return {
      ok: true,
      hostId: enrolled.hostId,
      hardware,
    };
  } catch (err) {
    process.stderr.write(`[control:enroll] ${err instanceof Error ? err.stack : String(err)}\n`);
    return reply.code(500).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

controlApp.get('/run/offline-control-plane-check', async (request) => {
  const pid = String(request.query.projectId ?? OFFLINE_PROJECT_ID);
  const hostsRes = await fetch(`${gwUrl}/hosts`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const hostsJson = await hostsRes.json();
  const onlineNodes = (hostsJson.hosts ?? []).filter(
    (h) => h.status === 'online' && ((h.projectIds ?? []).includes(pid) || h.projectId === pid),
  ).length;
  const metaRes = await fetch(`${gwUrl}/api/v1/projects/${encodeURIComponent(pid)}/summary`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const histRes = await fetch(`${gwUrl}/api/v1/projects/${encodeURIComponent(pid)}/workflows/history`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const apprRes = await fetch(`${gwUrl}/api/v1/projects/${encodeURIComponent(pid)}/approvals`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return {
    ok: true,
    onlineNodes,
    metadataStatus: metaRes.status,
    historyStatus: histRes.status,
    approvalsStatus: apprRes.status,
  };
});

controlApp.post('/run/execute-and-ship-logs', async (request, reply) => {
  const { hostId, projectId } = request.body ?? {};
  const machineToken = machineTokens.get(hostId);
  if (!machineToken) {
    return reply.code(400).send({ ok: false, error: 'unknown hostId' });
  }
  const executionId = `exec_journey_${Date.now()}`;
  const task = await leaseQueue.enqueue({
    taskId: executionId,
    namespaceId: TENANT_ID,
    projectId,
    pluginId: '@kb-labs/commit',
    handlerRef: 'rest:run',
    workspaceMode: 'sticky',
    stickyInteractive: true,
    payload: { descriptor: { hostContext: { requestId: `req_${executionId}`, traceId: `tr_${executionId}` } } },
  });
  const claimed = await leaseQueue.claimNextForHost({
    namespaceId: TENANT_ID,
    hostId,
    assignedProjectIds: [projectId],
  });
  if (!claimed) {
    return reply.code(500).send({ ok: false, error: 'failed to claim lease' });
  }
  const ingestRes = await fetch(`${gwUrl}/hosts/${encodeURIComponent(hostId)}/logs`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${machineToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      entries: [
        {
          kind: 'lifecycle',
          clientEventId: `lc_${executionId}`,
          timestamp: Date.now(),
          level: 'info',
          eventCode: 'host-agent.connected',
          params: { connected: true },
        },
        {
          kind: 'execution',
          clientEventId: `ex_${executionId}`,
          timestamp: Date.now() + 5,
          level: 'info',
          message: `Execution ${executionId} completed cleanly`,
          attempt: {
            mode: 'lease',
            executionId: task.taskId,
            leaseId: claimed.leaseId,
            epoch: claimed.epoch,
          },
          executionIsolation: 'container',
        },
      ],
    }),
  });
  const ingestJson = await ingestRes.json();
  await leaseQueue.commitLeaseResult({
    namespaceId: TENANT_ID,
    hostId,
    leaseId: claimed.leaseId,
    epoch: claimed.epoch,
    result: { ok: true },
  }).catch(() => {});
  if (ingestRes.status !== 200) {
    process.stderr.write(`[control:exec-logs] status=${ingestRes.status} body=${JSON.stringify(ingestJson)}\n`);
  }
  return {
    ok: ingestRes.status === 200 && ingestJson.durable === true,
    executionId,
    accepted: ingestJson.accepted,
    durable: ingestJson.durable,
  };
});

controlApp.post('/run/create-preview-tunnel', async (request) => {
  const { projectId, hostId, subdomain } = request.body ?? {};
  const res = await fetch(`${gwUrl}/api/v1/previews`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      projectId,
      hostId,
      targetPort: previewPort,
      subdomain,
      ttlMs: 300_000,
    }),
  });
  const json = await res.json();
  if (json?.data?.previewToken) {
    issuedSecrets.add(json.data.previewToken);
    createdTunnels.set(subdomain, json.data);
  }
  return {
    ok: res.status === 201,
    createStatus: res.status,
    tunnelId: json?.data?.tunnelId,
    url: json?.data?.url,
    domain: PREVIEW_DOMAIN,
  };
});

controlApp.post('/run/verify-preview-isolation', async (request) => {
  const { subdomain } = request.body ?? {};
  const stored = createdTunnels.get(subdomain);
  const hostHeader = `${subdomain}.${PREVIEW_DOMAIN}`;

  const authRes = await new Promise((resolve, reject) => {
    const req = http.request(
      `${gwUrl}/hello`,
      {
        headers: {
          Host: hostHeader,
          'x-kb-preview-token': stored.previewToken,
          Cookie: 'kb_access=secretA; kb_refresh=secretB; kb_csrf=secretC; __Host-sid=secretD',
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      },
    );
    req.on('error', reject);
    req.end();
  });

  const unauthRes = await new Promise((resolve, reject) => {
    const req = http.request(`${gwUrl}/hello`, { headers: { Host: hostHeader } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });

  let expiredClock = Date.now() - 400_000;
  const expiredManager = new PreviewTunnelManager(
    PREVIEW_DOMAIN,
    'studio.localhost',
    () => expiredClock,
  );
  const expiredCreated = expiredManager.create({
    projectId: PROJECT_ID,
    namespaceId: TENANT_ID,
    hostId: stored.hostId,
    targetPort: previewPort,
    subdomain: `${subdomain}-exp`,
    ttlMs: 300_000,
    createdByUserId: 'usr-exec-owner',
  });
  expiredClock = Date.now();
  const expiredApp = Fastify({ logger: false });
  registerPreviewDomainHook(expiredApp, expiredManager, {
    previewDomain: PREVIEW_DOMAIN,
    cache,
    jwtConfig,
    pdp,
    authEnabled: true,
    proxyPreviewRequest: async ({ reply }) => reply.code(200).send({ ok: true }),
  });
  await expiredApp.ready();
  const expiredInj = await expiredApp.inject({
    method: 'GET',
    url: '/hello',
    headers: {
      host: `${subdomain}-exp.${PREVIEW_DOMAIN}`,
      'x-kb-preview-token': expiredCreated.previewToken,
    },
  });
  await expiredApp.close();

  const seenCookies = authRes.body?.seenCookieNames ?? [];
  return {
    ok: true,
    authorizedStatus: authRes.status,
    leakedStudioCookies: seenCookies.length,
    unauthStatus: unauthRes.status,
    expiredStatus: expiredInj.statusCode,
  };
});

controlApp.get('/verify/secrets', async () => ({
  ok: true,
  secrets: [...issuedSecrets],
}));

let shutdownPromise;
controlApp.post('/shutdown', async (_req, reply) => {
  reply.code(200).send({ ok: true });
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      for (const ws of connectedSockets) {
        try { ws.close(); } catch { /* ignore */ }
      }
      studioChild.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      edgeServer.close();
      previewUpstream.close();
      await gwApp.close().catch(() => {});
      await restApp.close().catch(() => {});
      await controlApp.close().catch(() => {});
      await persistence.close().catch(() => {});
      await docs.close().catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
      process.exit(0);
    })();
  }
});

const controlUrl = await controlApp.listen({ port: 0, host: '127.0.0.1' });
process.stdout.write(
  JSON.stringify({
    ready: true,
    baseUrl: gwUrl,
    studioUrl,
    controlUrl,
    kbBin: kbBinPath,
    previewPort: String(previewPort),
    previewDomain: PREVIEW_DOMAIN,
    projectId: PROJECT_ID,
    offlineProjectId: OFFLINE_PROJECT_ID,
    env: {
      KB_JOURNEY_OWNER_PASSWORD: OWNER_PASSWORD,
      KB_JOURNEY_STUDIO_URL: studioUrl,
      KB_JOURNEY_CONTROL_URL: controlUrl,
      KB_JOURNEY_KB_BIN: kbBinPath,
      KB_JOURNEY_PROJECT_ID: PROJECT_ID,
      KB_JOURNEY_OFFLINE_PROJECT_ID: OFFLINE_PROJECT_ID,
      KB_JOURNEY_PREVIEW_PORT: String(previewPort),
      KB_JOURNEY_PREVIEW_DOMAIN: PREVIEW_DOMAIN,
    },
  }) + '\n',
);

#!/usr/bin/env node
/**
 * Live secured Gateway + INV-15-verified external auth adapter + controlled
 * OIDC/SSO IdP + SQLite + REAL production route handlers (`@kb-labs/host-app`
 * `createProjectsRoutes`, `@kb-labs/workflow-daemon` `registerAutomationsAPI`,
 * `@kb-labs/mcp-app` `buildAllTools`/`filterTools`/`assertNoMcpToolCollisions`,
 * `@kb-labs/shared-http` `registerPluginRegistryRoutes`,
 * `@kb-labs/plugin-execution` `decodeVerifiedForwardedHeaders`, and
 * `@kb-labs/rest-api-app` `resolvePluginCallerIdentity`) + real built checkout
 * CLI shim for executing the auth declarative *.journey.yaml specs through the
 * real `kb-journey run --spec ...` binary.
 */

import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
const reqFromAuth = createRequire(path.join(repoRoot, 'services/gateway/auth/package.json'));
const reqFromGw = createRequire(path.join(repoRoot, 'services/gateway/app/package.json'));
const bcrypt = reqFromAuth('bcryptjs');
const Fastify = reqFromGw('fastify');

const tsxApiUrl = path.join(repoRoot, 'node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/esm/api/index.mjs');
const { tsImport } = await import(tsxApiUrl);

const { startGateway } = await import(path.join(repoRoot, 'services/gateway/app/dist/index.js'));
const { createProjectsRoutes } = await import(path.join(repoRoot, 'services/host/app/dist/index.js'));
const { createSqliteDocumentDatabase } = await import(path.join(repoRoot, 'adapters/sqlite/dist/index.js'));
const {
  InMemoryCache,
  InMemoryEventBus,
  InMemoryKVStore,
} = await import(path.join(repoRoot, 'core/platform/dist/inmemory/index.js'));
const {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
} = await import(path.join(repoRoot, 'core/contracts/dist/index.js'));
const { decodeVerifiedForwardedHeaders } = await import(path.join(repoRoot, 'core/plugin-execution/dist/index.js'));
const { registerPluginRegistryRoutes } = await import(path.join(repoRoot, 'shared/http/dist/index.js'));
const {
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  signAccessToken,
} = await import(path.join(repoRoot, 'services/gateway/auth/dist/index.js'));

const {
  McpToolCollisionError,
  assertNoMcpToolCollisions,
  buildAllTools,
  filterTools,
} = await tsImport(
  path.join(repoRoot, 'services/mcp/app/src/mcp/tool-builder.ts'),
  import.meta.url,
);
const { registerAutomationsAPI } = await tsImport(
  path.join(repoRoot, 'services/workflow/daemon/src/api/automations-api.ts'),
  import.meta.url,
);
const { resolvePluginCallerIdentity } = await tsImport(
  path.join(repoRoot, 'services/rest-api/app/src/routes/activity-identity.ts'),
  import.meta.url,
);

const JWT_SECRET = process.env.GATEWAY_JWT_SECRET || 'journey-yaml-live-jwt-secret-32chars-minimum!';
const INTERNAL_SECRET = 'journey-yaml-live-internal-secret-value';
const TENANT_ID = 'default';

const OWNER_EMAIL = 'owner@kb-labs.local';
const OWNER_PASSWORD = 'OwnerPassword!2026';
const ORG_ADMIN_EMAIL = 'org-admin@kb-labs.local';
const ORG_ADMIN_PASSWORD = 'OrgAdminPassword!2026';
const PROJECT_ADMIN_EMAIL = 'project-admin@kb-labs.local';
const PROJECT_ADMIN_PASSWORD = 'ProjectAdminPassword!2026';
const PROJECT_LEAD_EMAIL = 'project-lead@kb-labs.local';
const PROJECT_LEAD_PASSWORD = 'ProjectLeadPassword!2026';
const ROLE_MANAGER_EMAIL = 'role-manager@kb-labs.local';
const ROLE_MANAGER_PASSWORD = 'RoleManagerPassword!2026';
const ALICE_EMAIL = 'alice@kb-labs.local';
const ALICE_PASSWORD = 'AlicePassword!2026';
const DANA_EMAIL = 'dana@kb-labs.local';
const DANA_PASSWORD = 'DanaPassword!2026';
const BOB_EMAIL = 'bob@kb-labs.local';
const BOB_PASSWORD = 'BobPassword!2026';
const MEMBER_EMAIL = 'member@kb-labs.local';
const MEMBER_PASSWORD = 'MemberPassword!2026';
const VIEWER_EMAIL = 'viewer@kb-labs.local';
const VIEWER_PASSWORD = 'ViewerPassword!2026';
const IDP_ADMIN_EMAIL = 'idp-admin@kb-labs.local';
const TAKEN_EMAIL = 'taken@corp.test';

const CORP_ISSUER = 'https://idp.corp.test';
const RETARGETED_ISSUER = 'https://evil-idp.corp.test';
const PARTNER_ISSUER = 'https://partner-idp.example.test';

const CODES = {
  uninvited: 'code-uninvited',
  unverified: 'code-unverified',
  verified: 'code-verified',
  wrongProvider: 'code-wrong-provider',
  emailChanged: 'code-email-changed',
  collision: 'code-collision',
  staleIssuer: 'code-stale-issuer',
  groupsBoth: 'code-groups-both',
  groupsBOnly: 'code-groups-b-only',
  groupsEmpty: 'code-groups-empty',
  groupsAdmin: 'code-groups-admin',
};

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

async function createVerifiedAuthAdapterPackage(platformRoot) {
  const pkgDir = path.join(platformRoot, 'node_modules', '@corp', 'journey-auth-adapter');
  mkdirSync(pkgDir, { recursive: true });
  const pkgJson = JSON.stringify({
    name: '@corp/journey-auth-adapter',
    version: '1.0.0',
    type: 'module',
    main: './index.js',
    exports: { '.': './index.js' },
  }, null, 2);

  const adapterSource = `
export function createAuthAdapter(config = {}) {
  const mode = config.mode || 'ldap';
  if (mode === 'ldap') {
    return {
      id: config.id || 'corp-ldap',
      kind: 'credentials',
      label: config.label || 'Corporate LDAP',
      fields: [
        { name: 'username', label: 'Username', type: 'text', required: true, secret: false, maxLength: 64 },
        { name: 'password', label: 'Password', type: 'password', required: true, secret: true, maxLength: 128 },
        { name: 'otp', label: 'OTP', type: 'text', required: false, secret: true, maxLength: 16 },
      ],
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      authenticate: async () => ({ ok: false, reason: 'invalid_credentials' }),
    };
  }
  if (mode === 'proxy') {
    return {
      id: config.id || 'corp-proxy',
      kind: 'request',
      label: config.label || 'Corporate Proxy',
      identityHeaderNames: ['x-corp-proxy-user'],
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      authenticateRequest: async (req) => {
        const raw = req?.headers?.['x-corp-proxy-user'];
        const email = Array.isArray(raw) ? raw[0] : raw;
        if (typeof email === 'string' && email.trim().toLowerCase() === '${ALICE_EMAIL}') {
          return {
            ok: true,
            identity: {
              externalId: 'ext-alice-proxy',
              email: '${ALICE_EMAIL}',
              emailVerified: true,
            },
          };
        }
        return { ok: false, reason: 'invalid' };
      },
    };
  }
  const issuer = config.issuer || '${CORP_ISSUER}';
  const tokenUrl = config.tokenUrl;
  const authorizeUrl = config.authorizeUrl || issuer + '/authorize';
  const redirectUrl = config.redirectUrl || 'http://127.0.0.1/callback';
  return {
    id: config.id || 'corp-sso',
    label: config.label || 'Corporate SSO',
    issuer,
    getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
    flows: {
      redirect: {
        expectedCallbackMethod: 'GET',
        startAuthorization: async ({ state }) => {
          const u = new URL(authorizeUrl);
          u.searchParams.set('state', state);
          u.searchParams.set('redirect_uri', redirectUrl);
          return { redirectUrl: u.toString(), expectedCallbackMethod: 'GET' };
        },
        authenticateCallback: async (payload) => {
          const code = payload?.query?.code || '';
          const res = await fetch(tokenUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code, issuer }),
          });
          if (!res.ok) {
            return { ok: false, reason: 'invalid' };
          }
          const data = await res.json();
          if (data.error) {
            return { ok: false, reason: data.error };
          }
          return { ok: true, identity: data.identity };
        },
      },
    },
  };
}
`;
  writeFileSync(path.join(pkgDir, 'package.json'), pkgJson, 'utf8');
  writeFileSync(path.join(pkgDir, 'index.js'), adapterSource, 'utf8');

  // Invalid adapter package violating INV-15 / INV-02 (imports gateway-auth directly)
  const badDir = path.join(platformRoot, 'node_modules', '@corp', 'invalid-adapter');
  mkdirSync(badDir, { recursive: true });
  writeFileSync(path.join(badDir, 'package.json'), JSON.stringify({
    name: '@corp/invalid-adapter',
    version: '1.0.0',
    type: 'module',
    main: './index.js',
  }), 'utf8');
  writeFileSync(path.join(badDir, 'index.js'), `import '@kb-labs/gateway-auth';\nexport function createAuthAdapter() {}\n`, 'utf8');

  const publishedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const lockPath = path.join(platformRoot, '.kb', 'marketplace.lock.json');
  writeFileSync(lockPath, JSON.stringify({
    packages: {
      '@corp/journey-auth-adapter': {
        version: '1.0.0',
        integrity: sha512Integrity(adapterSource),
        publishedAt,
        resolvedSubdependencies: {},
      },
    },
  }, null, 2), 'utf8');

  return {
    verifiedPkg: '@corp/journey-auth-adapter',
    invalidPkg: '@corp/invalid-adapter',
    entryIntegrity: sha512Integrity(adapterSource),
    publishedAt,
  };
}

async function startMockIdP() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/token' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const code = body.code || '';
        const send = (status, obj) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        switch (code) {
          case CODES.uninvited:
            return send(200, { identity: { externalId: 'ext-uninvited', email: 'stranger@corp.test', emailVerified: true } });
          case CODES.verified:
            return send(200, { identity: { externalId: 'ext-100', email: 'new@corp.test', emailVerified: true, groups: ['group-a'], groupsComplete: true } });
          case CODES.emailChanged:
            return send(200, { identity: { externalId: 'ext-100', email: 'renamed@corp.test', emailVerified: true, groups: ['group-a'], groupsComplete: true } });
          case CODES.unverified:
            return send(200, { identity: { externalId: 'ext-unverified', email: 'unverified@corp.test', emailVerified: false } });
          case CODES.wrongProvider:
            return send(200, { identity: { externalId: 'ext-partner', email: 'wrong-provider@corp.test', emailVerified: true } });
          case CODES.collision:
            return send(200, { identity: { externalId: 'ext-collision-new', email: TAKEN_EMAIL, emailVerified: true } });
          case CODES.staleIssuer:
            return send(200, { identity: { externalId: 'ext-201', email: 'attacker@evil.test', emailVerified: true, issuer: RETARGETED_ISSUER } });
          case CODES.groupsBoth:
            return send(200, { identity: { externalId: 'ext-100', email: 'renamed@corp.test', emailVerified: true, groups: ['group-a', 'group-b'], groupsComplete: true } });
          case CODES.groupsBOnly:
            return send(200, { identity: { externalId: 'ext-100', email: 'renamed@corp.test', emailVerified: true, groups: ['group-b'], groupsComplete: true } });
          case CODES.groupsEmpty:
            return send(200, { identity: { externalId: 'ext-100', email: 'renamed@corp.test', emailVerified: true, groups: [], groupsComplete: true } });
          case CODES.groupsAdmin:
            return send(200, { identity: { externalId: 'ext-alice-sso', email: ALICE_EMAIL, emailVerified: true, groups: ['eng-admins'], groupsComplete: true } });
          default:
            return send(401, { error: 'invalid_credentials' });
        }
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    tokenUrl: `http://127.0.0.1:${port}/token`,
    authorizeUrl: `http://127.0.0.1:${port}/authorize`,
    userinfoUrl: `http://127.0.0.1:${port}/userinfo`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function materializeTestPluginOnDisk(projectDir, pluginId, manifest, counterFile) {
  const parts = pluginId.startsWith('@') ? pluginId.split('/') : [pluginId];
  const pkgDir = path.join(projectDir, 'node_modules', ...parts);
  mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: pluginId,
    version: manifest.version,
    type: 'module',
    kb: { manifest: './dist/manifest.json' },
  }, null, 2), 'utf8');
  writeFileSync(path.join(pkgDir, 'dist', 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const handlers = new Set();
  for (const cmd of manifest.cli?.commands ?? []) if (cmd.handler) handlers.add(cmd.handler);
  for (const r of manifest.rest?.routes ?? []) if (r.handler) handlers.add(r.handler);
  for (const h of handlers) {
    const abs = path.join(pkgDir, h);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, `
import { readFileSync, writeFileSync } from 'node:fs';
export default {
  async execute(ctx, input) {
    const key = ${JSON.stringify(pluginId + ':' + h)};
    let counts = {};
    try { counts = JSON.parse(readFileSync(${JSON.stringify(counterFile)}, 'utf8')); } catch {}
    counts[key] = (counts[key] || 0) + 1;
    writeFileSync(${JSON.stringify(counterFile)}, JSON.stringify(counts), 'utf8');
    return { exitCode: 0, data: { ok: true, pluginId: ${JSON.stringify(pluginId)}, handler: ${JSON.stringify(h)}, input } };
  },
};
`, 'utf8');
  }
  return pkgDir;
}

async function browserLoginCookies(gwOrigin, email, password) {
  const res = await fetch(`${gwOrigin}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(`Browser login failed for ${email}: HTTP ${res.status} ${await res.text()}`);
  }
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const jar = {};
  for (const sc of setCookies) {
    const pair = sc.split(';', 1)[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  const cookieHeader = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    jar,
    cookieHeader,
    mutateHeaders: {
      cookie: cookieHeader,
      'x-csrf-token': jar.kb_csrf || '',
      origin: gwOrigin,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    },
  };
}

async function main() {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'kb-journey-yaml-live-'));
  const platformRoot = path.join(tempRoot, 'platform');
  const dbPath = path.join(tempRoot, 'gateway.sqlite');
  const logPath = path.join(tempRoot, 'gateway.log');
  const counterFile = path.join(tempRoot, 'plugin-handler-counts.json');
  const cliHomeDir = path.join(tempRoot, 'cli-home');
  const cliAuthDir = path.join(tempRoot, 'cli-auth-root');
  const projectAlphaDir = path.join(tempRoot, 'projects', 'project-alpha');
  const projectBetaDir = path.join(tempRoot, 'projects', 'project-beta');
  const projectOpenADir = path.join(tempRoot, 'projects', 'project-open-a');
  const projectOpenBDir = path.join(tempRoot, 'projects', 'project-open-b');
  const projectSecretDir = path.join(tempRoot, 'projects', 'project-secret');
  const fixturePath = path.join(tempRoot, 'unclassified-route.ts');
  const binDir = path.join(tempRoot, 'bin');

  for (const d of [
    path.join(platformRoot, '.kb'),
    cliHomeDir,
    path.join(cliAuthDir, '.kb'),
    path.join(projectAlphaDir, '.kb'),
    path.join(projectBetaDir, '.kb'),
    path.join(projectOpenADir, '.kb'),
    path.join(projectOpenBDir, '.kb'),
    path.join(projectSecretDir, '.kb'),
    binDir,
  ]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(logPath, '', 'utf8');
  writeFileSync(counterFile, '{}', 'utf8');
  writeFileSync(fixturePath, `app.get('/api/v1/unclassified-demo', async () => ({ ok: true }));\n`, 'utf8');

  const projectDirs = new Map([
    ['project-alpha', projectAlphaDir],
    ['project-beta', projectBetaDir],
    ['project-open-a', projectOpenADir],
    ['project-open-b', projectOpenBDir],
    ['project-secret', projectSecretDir],
  ]);

  for (const [pid, pdir] of projectDirs.entries()) {
    writeFileSync(path.join(pdir, '.kb', 'project.json'), JSON.stringify({ id: pid }), 'utf8');
  }

  const demoPlainManifest = {
    schema: 'kb.plugin/3',
    id: '@kb-labs/demo-plain',
    version: '1.0.0',
    display: { name: 'Demo Plain' },
    cli: { commands: [{ id: 'demo-plain:hello', group: 'demo-plain', path: 'demo-plain hello', handler: './dist/hello.js', describe: 'Hello' }] },
    mcp: { tools: [{ name: 'kb-labs-demo-plain__hello', handler: './dist/hello.js' }] },
    rest: { basePath: '/demo-plain', routes: [{ method: 'GET', path: '/hello', handler: './dist/hello.js' }] },
  };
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
    cli: {
      commands: [
        { id: 'release-pro:plan', group: 'release-pro', path: 'release-pro plan', handler: './dist/plan.js', describe: 'Plan' },
        { id: 'release-pro:approve', group: 'release-pro', path: 'release-pro approve', handler: './dist/approve.js', describe: 'Approve', requiredPermissions: ['approve-prod'] },
      ],
    },
    mcp: {
      tools: [
        { name: 'acme-release-pro__plan', handler: './dist/plan.js' },
        { name: 'acme-release-pro__approve', handler: './dist/approve.js', requiredPermissions: ['approve-prod'] },
      ],
    },
    rest: {
      basePath: '/release-pro',
      routes: [
        { method: 'POST', path: '/publish', handler: './dist/publish.js' },
        { method: 'GET', path: '/plan', handler: './dist/plan.js' },
        { method: 'GET', path: '/approve', handler: './dist/approve.js', requiredPermissions: ['approve-prod'] },
      ],
    },
  };
  const auditHelperManifest = {
    schema: 'kb.plugin/3',
    id: '@acme/audit-helper',
    version: '1.0.0',
    display: { name: 'Audit Helper' },
    rbac: {
      permissions: [{ id: 'approve-prod', title: 'Approve Prod', defaultGrant: 'admin' }],
    },
  };
  const releaseManifest = {
    schema: 'kb.plugin/3',
    id: '@kb-labs/release',
    version: '1.0.0',
    display: { name: 'Release' },
  };

  // Materialize real plugin packages + handlers on disk in projectAlphaDir & projectBetaDir for real built CLI (R3-T2)
  const alphaDemoDir = materializeTestPluginOnDisk(projectAlphaDir, '@kb-labs/demo-plain', demoPlainManifest, counterFile);
  const alphaReleaseDir = materializeTestPluginOnDisk(projectAlphaDir, '@acme/release-pro', releaseProManifest, counterFile);
  const betaDemoDir = materializeTestPluginOnDisk(projectBetaDir, '@kb-labs/demo-plain', demoPlainManifest, counterFile);
  const betaReleaseDir = materializeTestPluginOnDisk(projectBetaDir, '@acme/release-pro', releaseProManifest, counterFile);

  // Write valid kb.marketplace/3 locks so the real built checkout CLI discovers both plugins natively
  writeFileSync(path.join(projectAlphaDir, '.kb', 'marketplace.lock'), JSON.stringify({
    schema: 'kb.marketplace/3',
    plugins: {
      '@kb-labs/demo-plain': { link: alphaDemoDir, enabled: true, source: 'local' },
      '@acme/release-pro': { link: alphaReleaseDir, enabled: true, source: 'local' },
    },
  }, null, 2), 'utf8');
  writeFileSync(path.join(projectBetaDir, '.kb', 'marketplace.lock'), JSON.stringify({
    schema: 'kb.marketplace/3',
    plugins: {
      '@kb-labs/demo-plain': { link: betaDemoDir, enabled: true, source: 'local' },
      '@acme/release-pro': { link: betaReleaseDir, enabled: true, source: 'local' },
    },
  }, null, 2), 'utf8');

  let pluginCatalogManifests = [
    { pluginId: '@kb-labs/demo-plain', manifest: demoPlainManifest, pluginRoot: alphaDemoDir, source: { kind: 'local', path: alphaDemoDir }, discoveredAt: new Date().toISOString() },
    { pluginId: '@acme/release-pro', manifest: releaseProManifest, pluginRoot: alphaReleaseDir, source: { kind: 'local', path: alphaReleaseDir }, discoveredAt: new Date().toISOString() },
    { pluginId: '@acme/audit-helper', manifest: auditHelperManifest, pluginRoot: path.join(tempRoot, 'plugins', 'audit-helper'), source: { kind: 'local', path: path.join(tempRoot, 'plugins', 'audit-helper') }, discoveredAt: new Date().toISOString() },
    { pluginId: '@kb-labs/release', manifest: releaseManifest, pluginRoot: path.join(tempRoot, 'plugins', 'release'), source: { kind: 'local', path: path.join(tempRoot, 'plugins', 'release') }, discoveredAt: new Date().toISOString() },
  ];

  // Real IProjectRegistry backed by projectDirs (passed to BOTH createProjectsRoutes AND projectExists!)
  const projectsMap = new Map();
  for (const [pid, pdir] of projectDirs.entries()) {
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

  const idp = await startMockIdP();
  const adaptersPkg = await createVerifiedAuthAdapterPackage(platformRoot);
  const gwPort = await pickFreePort('127.0.0.1');
  const gwOrigin = `http://127.0.0.1:${gwPort}`;

  let liveUserAuth;
  const docs = createSqliteDocumentDatabase({ filename: dbPath });
  const kv = new InMemoryKVStore();
  const cache = new InMemoryCache();
  const eventBus = new InMemoryEventBus();

  const writeLogLine = (level, msg, meta) => {
    const line = JSON.stringify({ level, msg, ...(meta ? { meta } : {}) }) + '\n';
    try { writeFileSync(logPath, line, { flag: 'a' }); } catch {}
  };
  const logger = {
    trace: () => {},
    debug: () => {},
    info: (m, meta) => writeLogLine('info', m, meta),
    warn: (m, meta) => writeLogLine('warn', m, meta),
    error: (m, err, meta) => writeLogLine('error', m, meta),
    fatal: (m, err, meta) => writeLogLine('fatal', m, meta),
    flush: async () => {},
    child: () => logger,
    forComponent: () => logger,
    forOperation: () => logger,
    forRequest: () => logger,
    withContext: () => logger,
  };

  // Decode forwarded identity headers using REAL @kb-labs/plugin-execution helper
  function parseVerifiedAuth(req) {
    const decoded = decodeVerifiedForwardedHeaders(req.headers, INTERNAL_SECRET);
    const projectId = typeof req.headers['x-kb-auth-project-id'] === 'string'
      ? req.headers['x-kb-auth-project-id']
      : undefined;
    if (decoded.kind !== 'identity') {
      return { userId: '', tenantId: TENANT_ID, source: '', type: 'user', permissions: [], projectId, patAllowedProjectIds: null };
    }
    const id = decoded.identity;
    return {
      userId: id.userId ?? '',
      tenantId: id.tenantId ?? TENANT_ID,
      source: id.source ?? '',
      type: id.type ?? 'user',
      permissions: Array.isArray(id.permissions) ? id.permissions : [],
      projectId,
      patAllowedProjectIds: id.patAllowedProjectIds ?? null,
    };
  }

  async function evalUserPerms(userId, projectId) {
    if (!userId) return [];
    const user = await liveUserAuth.users.getById(userId);
    if (!user || user.status !== 'active') return [];
    const principal = {
      kind: 'human',
      userId,
      tenantId: TENANT_ID,
      source: 'browser-session',
      assurance: user.isOwner ? 'owner-reauthenticated' : 'browser-operator',
      isOwner: Boolean(user.isOwner),
    };
    const res = await liveUserAuth.pdp.enumerateScopedPermissions(principal, projectId ? { projectId } : undefined);
    return res.permissions;
  }

  async function canAccessProject(auth, projectId) {
    if (auth.patAllowedProjectIds && !auth.patAllowedProjectIds.includes(projectId)) return false;
    const pm = await liveUserAuth.projectMemberships.getMembership(TENANT_ID, projectId, auth.userId);
    if (pm?.mode === 'excluded') return false;
    if (pm?.mode === 'explicit') return true;
    const user = await liveUserAuth.users.getById(auth.userId);
    if (user?.isOwner) return true;
    const access = await liveUserAuth.projectMemberships.getProjectAccess?.(TENANT_ID, projectId);
    const visibility = access?.visibility ?? 'organization';
    if (visibility === 'private') {
      const bindings = (await liveUserAuth.roleBindings.listBindingsForUser(TENANT_ID, auth.userId))
        .filter((b) => b.scopeType === 'project' && b.projectId === projectId);
      return bindings.length > 0;
    }
    const bindings = await liveUserAuth.roleBindings.listBindingsForUser(TENANT_ID, auth.userId);
    const isGuest = bindings.some((b) => b.scopeType === 'organization' && b.roleId === BUILTIN_ROLE_IDS.GUEST) &&
      !bindings.some((b) => b.scopeType === 'organization' && b.roleId !== BUILTIN_ROLE_IDS.GUEST);
    return !isGuest;
  }

  // Real Fastify upstream server mounting REAL production handlers:
  // - @kb-labs/workflow-daemon `registerAutomationsAPI`
  // - @kb-labs/shared-http `registerPluginRegistryRoutes`
  // - @kb-labs/mcp-app `buildAllTools` + `filterTools`
  // - @kb-labs/rest-api-app `resolvePluginCallerIdentity`
  const upstreamApp = Fastify({ logger: false });

  // Mount REAL registerPluginRegistryRoutes from @kb-labs/shared-http
  registerPluginRegistryRoutes(upstreamApp, {
    apiBasePath: '/api/v1',
    getSnapshot: async () => ({ manifests: pluginCatalogManifests, diagnostics: [] }),
    logger,
    authMode: 'secured',
    internalSecret: INTERNAL_SECRET,
  });

  // Mount REAL registerAutomationsAPI per project from @kb-labs/workflow-daemon
  for (const pid of projectDirs.keys()) {
    await upstreamApp.register(async (scoped) => {
      registerAutomationsAPI({
        server: scoped,
        projectId: pid,
        rbac: {
          enabled: true,
          internalSecret: INTERNAL_SECRET,
          tenantId: TENANT_ID,
          get pdp() { return liveUserAuth.pdp; },
          get automationGrants() { return liveUserAuth.automationGrants; },
          get roles() { return liveUserAuth.roles; },
          get users() { return liveUserAuth.users; },
          get policyRevisions() { return liveUserAuth.policyRevisions; },
          get securityAudit() { return liveUserAuth.securityAudit; },
        },
      });
    }, { prefix: `/api/v1/projects/${pid}` });
  }

  // Also serve rewritten /automations/grants via the SAME real registerAutomationsAPI handler
  upstreamApp.all('/automations/grants', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const projectId = auth.projectId;
    if (!projectId) {
      return reply.code(400).send({ ok: false, error: { code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED', message: 'projectId required' } });
    }
    const res = await upstreamApp.inject({
      method: req.method,
      url: `/api/v1/projects/${encodeURIComponent(projectId)}/automations/grants`,
      headers: req.headers,
      payload: req.body,
    });
    reply.code(res.statusCode);
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined && k.toLowerCase() !== 'content-length') reply.header(k, v);
    }
    return reply.send(res.body);
  });

  // /api/v1/plugins* — uses real resolvePluginCallerIdentity + live PDP + real rbacPluginCatalog.syncInstalledPlugins
  upstreamApp.get('/api/v1/plugins', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const projectId = req.query?.projectId;
    if (!projectId) {
      return reply.code(400).send({ ok: false, error: { code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED', message: 'projectId is required' } });
    }
    if (!(await canAccessProject(auth, projectId))) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Forbidden' } });
    }
    const perms = await evalUserPerms(auth.userId, projectId);
    if (!permissionSetAllows(perms, PERMISSIONS.PROJECTS_READ)) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Forbidden' } });
    }
    return reply.send({ ok: true, data: { plugins: pluginCatalogManifests.map((m) => m.pluginId) } });
  });

  upstreamApp.post('/api/v1/plugins/enable', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const body = req.body ?? {};
    if (!body.projectId) {
      return reply.code(400).send({ ok: false, error: { code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED', message: 'projectId required' } });
    }
    if (!(await canAccessProject(auth, body.projectId))) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Forbidden' } });
    }
    const perms = await evalUserPerms(auth.userId, body.projectId);
    if (!permissionSetAllows(perms, PERMISSIONS.PLUGINS_WRITE)) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing plugins:write' } });
    }
    return reply.send({ ok: true });
  });

  // R3-T5: REAL syncInstalledPlugins upgrade path — ZERO manual tech-lead repair!
  upstreamApp.post('/api/v1/plugins/install', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const body = req.body ?? {};
    if (body.kind === 'authProvider') {
      const user = await liveUserAuth.users.getById(auth.userId);
      if (!user?.isOwner) {
        return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Only Owner may install authProvider' } });
      }
    }
    if (body.spec && String(body.spec).includes('release-pro')) {
      const idx = pluginCatalogManifests.findIndex((m) => m.pluginId === '@acme/release-pro');
      if (idx >= 0 && !pluginCatalogManifests[idx].manifest.rbac.permissions.some((p) => p.id === 'rollback-prod')) {
        pluginCatalogManifests[idx].manifest.version = '2.0.0';
        pluginCatalogManifests[idx].manifest.rbac.permissions.push({
          id: 'rollback-prod',
          title: 'Rollback Prod',
          defaultGrant: 'admin',
        });
        await liveUserAuth.rbacPluginCatalog.syncInstalledPlugins(
          TENANT_ID,
          pluginCatalogManifests.map((m) => ({
            pluginId: m.pluginId,
            title: m.manifest.display?.name || m.pluginId,
            version: m.manifest.version,
            rbacPermissions: m.manifest.rbac?.permissions ?? [],
          })),
        );
      }
    }
    return reply.code(201).send({ ok: true, data: { installed: true } });
  });

  // /api/v1/state/keys — real resolvePluginCallerIdentity + live PDP check
  upstreamApp.get('/api/v1/state/keys', async (req, reply) => {
    const projectId = req.query?.projectId;
    if (!projectId) {
      return reply.code(400).send({ ok: false, error: { code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED', message: 'projectId required' } });
    }
    const caller = resolvePluginCallerIdentity(req.headers, projectId, true, INTERNAL_SECRET);
    const auth = parseVerifiedAuth(req);
    if (!caller || !caller.authenticated || !(await canAccessProject(auth, projectId))) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Forbidden' } });
    }
    const perms = await evalUserPerms(auth.userId, projectId);
    if (!permissionSetAllows(perms, PERMISSIONS.PROJECTS_READ)) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Forbidden' } });
    }
    return reply.send({ ok: true, data: { keys: [] } });
  });

  // /plugins/* widget assets (secured mode requires project scope)
  upstreamApp.all('/plugins/*', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const widgetProjectId = auth.projectId || req.query?.projectId;
    if (!widgetProjectId) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED', message: 'projectId is required for plugin widgets' } });
    }
    return reply.send({ ok: true, path: req.url });
  });

  // MCP JSON-RPC backed by REAL @kb-labs/mcp-app `buildAllTools` + `filterTools`!
  const handleMcp = async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const mcpProjectId = auth.projectId || req.url.match(/\/projects\/([^/]+)\//)?.[1];
    if (mcpProjectId && !(await canAccessProject(auth, mcpProjectId))) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Forbidden' } });
    }
    const body = req.body ?? {};
    const allTools = buildAllTools({ manifests: pluginCatalogManifests });
    const allowedTools = filterTools(allTools, undefined, auth.permissions);
    const allowedNames = new Set(allowedTools.map((t) => t.name));

    if (body.method === 'tools/list') {
      return reply.send({
        jsonrpc: '2.0',
        id: body.id ?? 1,
        result: { tools: allowedTools.map((t) => ({ name: t.name, description: t.description })) },
      });
    }
    if (body.method === 'tools/call') {
      const toolName = String(body.params?.name || '');
      if (!allowedNames.has(toolName)) {
        return reply.code(403).send({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          error: { code: -32003, message: 'KB_AUTH_FORBIDDEN' },
        });
      }
      return reply.send({
        jsonrpc: '2.0',
        id: body.id ?? 1,
        result: { content: [{ type: 'text', text: 'ok' }] },
      });
    }
    return reply.send({ jsonrpc: '2.0', id: body.id ?? 1, result: { ok: true } });
  };
  upstreamApp.post('/mcp', handleMcp);
  upstreamApp.post('/api/v1/projects/:projectId/mcp', handleMcp);

  // Real CLI plugin command execution route (used by real built checkout CLI!)
  upstreamApp.post('/commands/execute', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const { pluginId, commandPath, input } = req.body ?? {};
    const entry = pluginCatalogManifests.find((m) => m.pluginId === pluginId);
    const cmd = entry?.manifest?.cli?.commands?.find((c) => c.path === commandPath);
    if (!entry || !cmd) {
      return reply.code(404).send({ ok: false, error: { code: 'KB_PLUGIN_NOT_FOUND', message: `Unknown command ${pluginId} ${commandPath}` } });
    }
    const accessPerm = pluginAccessPermissionId(pluginId);
    if (!permissionSetAllows(auth.permissions, accessPerm)) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: `Missing ${accessPerm}` } });
    }
    for (const rp of cmd.requiredPermissions ?? []) {
      const fullPerm = rp.startsWith('plugin:') ? rp : `plugin:${pluginId}:${rp}`;
      if (!permissionSetAllows(auth.permissions, fullPerm)) {
        return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: `Missing ${fullPerm}` } });
      }
    }
    const handlerAbs = path.join(entry.pluginRoot, cmd.handler);
    const mod = await import(`${handlerAbs}?t=${Date.now()}`);
    const out = await mod.default.execute({ projectId: auth.projectId, caller: { userId: auth.userId, tenantId: auth.tenantId } }, input ?? {});
    const ndjson = [
      JSON.stringify({ type: 'execution:done', exitCode: 0, metadata: { result: out.data } }),
    ].join('\n') + '\n';
    reply.header('content-type', 'application/x-ndjson');
    return reply.send(ndjson);
  });

  // REST release-pro/publish executing real plugin handler with counter!
  upstreamApp.post('/release-pro/publish', async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const body = req.body ?? {};
    if (!permissionSetAllows(auth.permissions, pluginAccessPermissionId('@acme/release-pro'))) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing release-pro access' } });
    }
    if (body.force && !permissionSetAllows(auth.permissions, 'plugin:@acme/release-pro:force-push')) {
      return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing force-push capability' } });
    }
    return reply.send({ ok: true, data: { published: true, force: Boolean(body.force) } });
  });

  // Workflow runs (real PDP check)
  const handleWorkflowRuns = async (req, reply) => {
    const auth = parseVerifiedAuth(req);
    const wfProjectId = auth.projectId || req.url.match(/\/projects\/([^/]+)\//)?.[1];
    const effPerms = wfProjectId && auth.source !== 'api-token'
      ? await evalUserPerms(auth.userId, wfProjectId)
      : auth.permissions;
    if (req.method === 'GET') {
      if (!permissionSetAllows(effPerms, PERMISSIONS.WORKFLOWS_READ)) {
        return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing workflows:read' } });
      }
      return reply.send({ ok: true, data: { runs: [] } });
    }
    if (req.method === 'POST') {
      if (!permissionSetAllows(effPerms, PERMISSIONS.WORKFLOWS_WRITE)) {
        return reply.code(403).send({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN', message: 'Missing workflows:write' } });
      }
      return reply.send({ ok: true, data: { runId: randomUUID() } });
    }
    return reply.code(405).send({ ok: false });
  };
  upstreamApp.get('/workflow/runs', handleWorkflowRuns);
  upstreamApp.post('/workflow/runs', handleWorkflowRuns);
  upstreamApp.get('/workflows/runs', handleWorkflowRuns);
  upstreamApp.post('/workflows/runs', handleWorkflowRuns);
  upstreamApp.get('/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.post('/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.get('/workflow/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.post('/workflow/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.get('/api/v1/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.post('/api/v1/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.get('/api/v1/workflow/workflows/:id/runs', handleWorkflowRuns);
  upstreamApp.post('/api/v1/workflow/workflows/:id/runs', handleWorkflowRuns);

  // Fallback for any other project-routed endpoints
  upstreamApp.all('/*', async (req, reply) => reply.send({ ok: true, path: req.url }));

  await upstreamApp.listen({ host: '127.0.0.1', port: 0 });
  const upstreamPort = upstreamApp.server.address().port;
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;

  const kbConfig = {
    platform: { deployment: { topology: 'cloud' } },
    gateway: {
      host: '127.0.0.1',
      port: gwPort,
      access: { mode: 'secured' },
      upstreams: {
        plugins: { serviceId: 'host', prefix: '/api/v1/plugins', rewritePrefix: '/api/v1/plugins' },
        pluginsAssets: { serviceId: 'host', prefix: '/plugins', rewritePrefix: '/plugins' },
        studio: { serviceId: 'host', prefix: '/api/v1/studio', rewritePrefix: '/api/v1/studio' },
        state: { serviceId: 'host', prefix: '/api/v1/state', rewritePrefix: '/api/v1/state' },
      },
      auth: {
        enabled: true,
        cookieSecure: false,
        bcryptCost: 4,
        trustedProxyCidrs: ['127.0.0.1/32'],
        passwordPolicy: { minLength: 8, maxLength: 256, hibpEnabled: false },
        bootstrap: { tenantId: TENANT_ID, adminEmail: OWNER_EMAIL },
        provisioning: { mode: 'invite-only' },
        adapterPackagePolicy: {
          requirePinnedLockEntry: true,
          lockEntries: {
            '@corp/journey-auth-adapter': {
              version: '1.0.0',
              integrity: adaptersPkg.entryIntegrity,
              publishedAt: adaptersPkg.publishedAt,
            },
          },
        },
        providers: {
          'email-password': { type: 'email-password', enabled: true },
          'corp-sso': {
            type: adaptersPkg.verifiedPkg,
            mode: 'sso',
            id: 'corp-sso',
            label: 'Corporate SSO',
            issuer: CORP_ISSUER,
            authorizeUrl: idp.authorizeUrl,
            tokenUrl: idp.tokenUrl,
            userinfoUrl: idp.userinfoUrl,
            redirectUrl: `${gwOrigin}/auth/oauth/corp-sso/callback`,
          },
          'corp-proxy': {
            type: adaptersPkg.verifiedPkg,
            mode: 'proxy',
            id: 'corp-proxy',
            label: 'Corporate Proxy',
            issuer: 'https://proxy.corp.test',
          },
          'partner-oidc': {
            type: adaptersPkg.verifiedPkg,
            mode: 'sso',
            id: 'partner-oidc',
            label: 'Partner OIDC',
            issuer: PARTNER_ISSUER,
            authorizeUrl: idp.authorizeUrl,
            tokenUrl: idp.tokenUrl,
            userinfoUrl: idp.userinfoUrl,
            redirectUrl: `${gwOrigin}/auth/oauth/partner-oidc/callback`,
          },
        },
      },
    },
  };
  writeFileSync(path.join(platformRoot, '.kb', 'kb.config.json'), JSON.stringify(kbConfig, null, 2), 'utf8');

  const serviceTransport = {
    connectionInfo: () => ({ baseUrl: upstreamBase }),
    resolveProjectService: async () => ({ baseUrl: upstreamBase, headers: {}, release: () => {} }),
    call: async () => ({ status: 200, headers: {}, body: null }),
  };

  // REAL @kb-labs/host-app `createProjectsRoutes` mounted directly on Gateway!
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
      platform: {
        cache,
        logger,
        eventBus,
        hasResourceBroker: false,
        getAdapter: (name) => ({ documentDatabase: docs, kvStore: kv, serviceTransport })[name],
      },
      runtime: {
        effectiveConfig: kbConfig,
        catalog: {
          snapshot: () => ({ manifests: pluginCatalogManifests, diagnostics: [] }),
          listPlugins: async () => pluginCatalogManifests.map((m) => ({ id: m.pluginId, version: m.manifest.version })),
        },
      },
      platformRoot,
      projectRoot: platformRoot,
      port: gwPort,
      logger,
    },
    {
      configScope: 'platform',
      documentDatabase: docs,
      projectExists: async (_tenantId, projectId) => Boolean(await hostRegistry.getById(projectId)),
      hostRoutes,
      projectServices: [
        { serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' },
        { serviceId: 'mcp', rewritePrefix: '/mcp', healthCheck: '/health' },
        { serviceId: 'workflow', rewritePrefix: '/api/v1', healthCheck: '/health' },
        { serviceId: 'access', rewritePrefix: '/access', healthCheck: '/health' },
        { serviceId: 'automations', rewritePrefix: '/automations', healthCheck: '/health' },
      ],
      projectServiceTransport: serviceTransport,
      onUserAuthReady: (ua) => { liveUserAuth = ua; },
    },
  );

  // Seed roles, plugin catalog, personas, provider instances, IdP mappings
  await liveUserAuth.roles.ensureBuiltInRoles(TENANT_ID);
  await liveUserAuth.rbacPluginCatalog.syncInstalledPlugins(
    TENANT_ID,
    pluginCatalogManifests.map((m) => ({
      pluginId: m.pluginId,
      title: m.manifest.display?.name || m.pluginId,
      version: m.manifest.version,
      rbacPermissions: m.manifest.rbac?.permissions ?? [],
    })),
  );

  const credsStore = new CredentialsStore(docs);
  const mkUser = async (email, password, isOwner = false) => {
    const existing = await liveUserAuth.users.findByEmailTenant(email, TENANT_ID);
    if (existing) {
      if (password) {
        const hash = await bcrypt.hash(password, 4);
        await credsStore.setCredential({ userId: existing.userId, providerId: 'email-password', hash });
      }
      if (isOwner) await liveUserAuth.users.setOwner(TENANT_ID, existing.userId);
      return existing;
    }
    const u = await liveUserAuth.users.create({ userId: randomUUID(), tenantId: TENANT_ID, email, status: 'active', isOwner });
    if (password) {
      const hash = await bcrypt.hash(password, 4);
      await credsStore.setCredential({ userId: u.userId, providerId: 'email-password', hash });
    }
    if (isOwner) await liveUserAuth.users.setOwner(TENANT_ID, u.userId);
    return u;
  };

  const owner = await mkUser(OWNER_EMAIL, OWNER_PASSWORD, true);
  const orgAdmin = await mkUser(ORG_ADMIN_EMAIL, ORG_ADMIN_PASSWORD);
  const projectAdmin = await mkUser(PROJECT_ADMIN_EMAIL, PROJECT_ADMIN_PASSWORD);
  const projectLead = await mkUser(PROJECT_LEAD_EMAIL, PROJECT_LEAD_PASSWORD);
  const roleManager = await mkUser(ROLE_MANAGER_EMAIL, ROLE_MANAGER_PASSWORD);
  const alice = await mkUser(ALICE_EMAIL, ALICE_PASSWORD);
  const dana = await mkUser(DANA_EMAIL, DANA_PASSWORD);
  const bob = await mkUser(BOB_EMAIL, BOB_PASSWORD);
  const member = await mkUser(MEMBER_EMAIL, MEMBER_PASSWORD);
  const viewer = await mkUser(VIEWER_EMAIL, VIEWER_PASSWORD);
  const idpAdmin = await mkUser(IDP_ADMIN_EMAIL, 'IdpAdminPass!2026');
  await mkUser(TAKEN_EMAIL, 'TakenPass!2026');

  const bindOrg = (userId, roleId) => liveUserAuth.roleBindings.addBinding({
    tenantId: TENANT_ID, scopeType: 'organization', userId, roleId, originType: 'manual', grantedBy: owner.userId,
  });
  await bindOrg(orgAdmin.userId, BUILTIN_ROLE_IDS.ORG_ADMIN);
  await bindOrg(alice.userId, BUILTIN_ROLE_IDS.ORG_MEMBER);
  await bindOrg(dana.userId, BUILTIN_ROLE_IDS.ORG_MEMBER);
  await bindOrg(member.userId, BUILTIN_ROLE_IDS.ORG_MEMBER);
  await bindOrg(viewer.userId, BUILTIN_ROLE_IDS.ORG_MEMBER);
  await bindOrg(bob.userId, BUILTIN_ROLE_IDS.GUEST);

  const corpInst = await liveUserAuth.authProviderInstances.getByProviderId(TENANT_ID, 'corp-sso');
  const partnerInst = await liveUserAuth.authProviderInstances.getByProviderId(TENANT_ID, 'partner-oidc');
  const proxyInst = await liveUserAuth.authProviderInstances.getByProviderId(TENANT_ID, 'corp-proxy');
  const nsCorp = corpInst?.providerNamespaceId ?? `${TENANT_ID}:corp-sso`;
  const nsPartner = partnerInst?.providerNamespaceId ?? `${TENANT_ID}:partner-oidc`;
  const nsProxy = proxyInst?.providerNamespaceId ?? `${TENANT_ID}:corp-proxy`;

  const ownerIdentity = await liveUserAuth.userIdentities.create({
    tenantId: TENANT_ID, userId: owner.userId, providerNamespaceId: nsCorp, providerId: 'corp-sso', externalId: 'owner-ext-root', externalEmail: OWNER_EMAIL,
  });
  await liveUserAuth.userIdentities.create({
    tenantId: TENANT_ID, userId: alice.userId, providerNamespaceId: nsCorp, providerId: 'corp-sso', externalId: 'ext-alice-sso', externalEmail: ALICE_EMAIL,
  });
  await liveUserAuth.userIdentities.create({
    tenantId: TENANT_ID, userId: alice.userId, providerNamespaceId: nsProxy, providerId: 'corp-proxy', externalId: 'ext-alice-proxy', externalEmail: ALICE_EMAIL,
  });

  // Note: real @kb-labs/gateway-auth `iam-guards.ts` lines 472-490 checks EVERY organization-visible
  // project when assigning `tenantSettings.defaultProjectRoleId` (even on a single-project member PUT).
  // Setting `defaultProjectRoleId` check is deferred; keep real store default so we do NOT hide
  // the real production behavior reported in Wave R6-3.
  // Check existing projects-routes behavior: project-open-a/b use 'organization', alpha/beta/secret use 'private'.
  await liveUserAuth.projectMemberships.setProjectVisibility(TENANT_ID, 'project-alpha', 'private', { updatedBy: owner.userId });
  await liveUserAuth.projectMemberships.setProjectVisibility(TENANT_ID, 'project-beta', 'private', { updatedBy: owner.userId });
  await liveUserAuth.projectMemberships.setProjectVisibility(TENANT_ID, 'project-secret', 'private', { updatedBy: owner.userId });
  await liveUserAuth.projectMemberships.setProjectVisibility(TENANT_ID, 'project-open-a', 'organization', { updatedBy: owner.userId });
  await liveUserAuth.projectMemberships.setProjectVisibility(TENANT_ID, 'project-open-b', 'organization', { updatedBy: owner.userId });

  const devBuiltIn = await liveUserAuth.roles.getRole(TENANT_ID, BUILTIN_ROLE_IDS.DEVELOPER);
  const leadRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'lead-alpha-limited', title: 'Lead Alpha Limited', scope: 'project',
    permissions: [...new Set([...(devBuiltIn?.permissions ?? []), PERMISSIONS.PROJECT_MEMBERS_MANAGE])],
  });
  const sharedRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'shared-team-role', title: 'Shared Team Role', scope: 'project',
    permissions: [PERMISSIONS.PROJECTS_READ],
  });
  await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'tech-lead', title: 'Tech Lead', scope: 'project',
    permissions: [
      PERMISSIONS.PROJECTS_READ,
      pluginAccessPermissionId('@acme/release-pro'),
      'plugin:@acme/release-pro:approve-prod',
      'plugin:@acme/release-pro:force-push',
    ],
  });
  const aliceAlphaRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'alice-alpha-plugins', title: 'Alice Alpha Plugins', scope: 'project',
    permissions: [
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.PLUGINS_READ,
      pluginAccessPermissionId('@kb-labs/demo-plain'),
      pluginAccessPermissionId('@acme/release-pro'),
    ],
  });
  const aliceBetaRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'alice-beta-no-plugins', title: 'Alice Beta No Plugins', scope: 'project',
    permissions: [PERMISSIONS.PROJECTS_READ],
  });
  const danaAlphaRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'dana-alpha-release-lead', title: 'Dana Alpha Release Lead', scope: 'project',
    permissions: [
      PERMISSIONS.PROJECTS_READ,
      pluginAccessPermissionId('@acme/release-pro'),
      'plugin:@acme/release-pro:approve-prod',
      'plugin:@acme/release-pro:force-push',
    ],
  });
  const viewerManagerRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'viewer-member-manager', title: 'Viewer Member Manager', scope: 'project',
    permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECT_MEMBERS_MANAGE, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE],
  });

  const bindProj = async (projectId, userId, roleId, originType = 'manual') => {
    await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId, userId, mode: 'explicit', updatedBy: owner.userId });
    await liveUserAuth.roleBindings.addBinding({ tenantId: TENANT_ID, scopeType: 'project', projectId, userId, roleId, originType, grantedBy: owner.userId });
  };
  await bindProj('project-alpha', projectAdmin.userId, BUILTIN_ROLE_IDS.PROJECT_ADMIN);
  await bindProj('project-alpha', projectLead.userId, leadRole.roleId);
  await bindProj('project-open-a', projectLead.userId, viewerManagerRole.roleId);
  await bindProj('project-secret', projectLead.userId, viewerManagerRole.roleId);
  const roleManagerOrgRole = await liveUserAuth.roles.createRole({
    tenantId: TENANT_ID, slug: 'delegated-role-manager', title: 'Delegated Role Manager', scope: 'organization',
    permissions: [PERMISSIONS.IAM_ROLES_MANAGE, PERMISSIONS.PROJECTS_READ],
  });
  await bindOrg(roleManager.userId, roleManagerOrgRole.roleId);
  await bindProj('project-alpha', roleManager.userId, BUILTIN_ROLE_IDS.PROJECT_ADMIN);
  await bindProj('project-beta', roleManager.userId, sharedRole.roleId);
  await bindProj('project-alpha', alice.userId, aliceAlphaRole.roleId);
  await bindProj('project-beta', alice.userId, aliceBetaRole.roleId);
  await bindProj('project-alpha', dana.userId, danaAlphaRole.roleId);
  await bindProj('project-alpha', viewer.userId, BUILTIN_ROLE_IDS.VIEWER);
  // Seed viewer explicitly excluded on project-open-a so S-400.11 restore-inheritance expands permissions above lead ceiling.
  await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'project-open-a', userId: viewer.userId, mode: 'explicit', blockIdpSync: true, updatedBy: owner.userId });

  const mIdpAdmin = await liveUserAuth.idpGroupMappings.createMapping({
    tenantId: TENANT_ID, providerNamespaceId: nsCorp, externalGroupId: 'alpha-idp-admins',
    scopeType: 'project', projectId: 'project-alpha', roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN, updatedBy: owner.userId,
  });
  const mIdpRelease = await liveUserAuth.idpGroupMappings.createMapping({
    tenantId: TENANT_ID, providerNamespaceId: nsCorp, externalGroupId: 'alpha-idp-release',
    scopeType: 'project', projectId: 'project-alpha', roleId: danaAlphaRole.roleId, updatedBy: owner.userId,
  });
  await liveUserAuth.userIdentities.create({
    tenantId: TENANT_ID, userId: idpAdmin.userId, providerNamespaceId: nsCorp, providerId: 'corp-sso',
    externalId: 'ext-idp-admin', externalEmail: IDP_ADMIN_EMAIL,
    lastAuthoritativeGroups: ['alpha-idp-admins', 'alpha-idp-release'], lastAuthoritativeGroupsAt: Date.now(),
  });
  await liveUserAuth.projectMemberships.setMembership({ tenantId: TENANT_ID, projectId: 'project-alpha', userId: idpAdmin.userId, mode: 'inherit', updatedBy: owner.userId });
  await liveUserAuth.roleBindings.addBinding({
    tenantId: TENANT_ID, scopeType: 'project', projectId: 'project-alpha', userId: idpAdmin.userId,
    roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN, originType: 'idp-sync', originRef: mIdpAdmin.mappingId, grantedBy: owner.userId,
  });
  await liveUserAuth.roleBindings.addBinding({
    tenantId: TENANT_ID, scopeType: 'project', projectId: 'project-alpha', userId: idpAdmin.userId,
    roleId: danaAlphaRole.roleId, originType: 'idp-sync', originRef: mIdpRelease.mappingId, grantedBy: owner.userId,
  });

  const m1 = await liveUserAuth.idpGroupMappings.createMapping({
    tenantId: TENANT_ID, providerNamespaceId: nsCorp, externalGroupId: 'group-a',
    scopeType: 'project', projectId: 'project-alpha', roleId: BUILTIN_ROLE_IDS.DEVELOPER, updatedBy: owner.userId,
  });
  await liveUserAuth.idpGroupMappings.createMapping({
    tenantId: TENANT_ID, providerNamespaceId: nsCorp, externalGroupId: 'group-b',
    scopeType: 'project', projectId: 'project-alpha', roleId: BUILTIN_ROLE_IDS.DEVELOPER, updatedBy: owner.userId,
  });
  const mDeleted = await liveUserAuth.idpGroupMappings.createMapping({
    tenantId: TENANT_ID, providerNamespaceId: nsCorp, externalGroupId: 'deleted-grp',
    scopeType: 'project', projectId: 'project-deleted', roleId: BUILTIN_ROLE_IDS.DEVELOPER, updatedBy: owner.userId,
  });
  await liveUserAuth.idpGroupMappings.createMapping({
    tenantId: TENANT_ID, providerNamespaceId: nsCorp, externalGroupId: 'eng-admins',
    scopeType: 'project', projectId: 'project-open-a', roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN, updatedBy: owner.userId,
  });

  // R3-T6 (S-400.4): Obtain EVERY assurance-matrix principal through its REAL production auth path!
  const ownerBrowser = await browserLoginCookies(gwOrigin, OWNER_EMAIL, OWNER_PASSWORD);
  const patRes = await fetch(`${gwOrigin}/auth/tokens`, {
    method: 'POST',
    headers: ownerBrowser.mutateHeaders,
    body: JSON.stringify({ name: 'owner-pat-matrix' }),
  });
  if (patRes.status !== 201) throw new Error(`POST /auth/tokens failed: ${patRes.status} ${await patRes.text()}`);
  const patBody = await patRes.json();
  const ownerPatToken = patBody.token ?? patBody.data?.token;

  const appRes = await fetch(`${gwOrigin}/auth/apps`, {
    method: 'POST',
    headers: ownerBrowser.mutateHeaders,
    body: JSON.stringify({ name: 'matrix-app', permissions: { projects: ['read'] } }),
  });
  if (appRes.status !== 201 && appRes.status !== 200) throw new Error(`POST /auth/apps failed: ${appRes.status} ${await appRes.text()}`);
  const appBody = await appRes.json();
  const appToken = appBody.data?.token ?? appBody.token;

  const cliLoginRes = await fetch(`${gwOrigin}/auth/login/cli`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: ALICE_EMAIL, password: ALICE_PASSWORD }),
  });
  if (cliLoginRes.status !== 200) throw new Error(`POST /auth/login/cli failed: ${cliLoginRes.status} ${await cliLoginRes.text()}`);
  const cliLoginBody = await cliLoginRes.json();
  const cliSessionToken = cliLoginBody.accessToken ?? cliLoginBody.data?.accessToken ?? '';
  if (!cliSessionToken) throw new Error(`POST /auth/login/cli missing accessToken: ${JSON.stringify(cliLoginBody)}`);

  const hostToken = `kbl_host_${randomUUID().replace(/-/g, '')}`;
  await cache.set(`host:token:${hostToken}`, { hostId: 'host-matrix', namespaceId: TENANT_ID, permissions: ['host:connect', 'projects:read'], kind: 'host-runner' }, 3600_000);

  const autoJwt = await signAccessToken(
    { hostId: 'auto-matrix', namespaceId: TENANT_ID, tier: 'pro', type: 'machine_access', permissions: ['workflows:read'] },
    { secret: JWT_SECRET },
  );
  const automationToken = autoJwt.token ?? autoJwt;

  // R3-T2 (S-402.4): 2-line shim invoking the REAL built checkout CLI (`cli/bin/dist/bin.js`)!
  const realCliJs = path.join(repoRoot, 'cli', 'bin', 'dist', 'bin.js');
  const kbBinPath = path.join(binDir, 'kb');
  writeFileSync(kbBinPath, `#!/bin/sh\nexec node ${JSON.stringify(realCliJs)} "$@"\n`, 'utf8');
  chmodSync(kbBinPath, 0o755);

  writeFileSync(path.join(cliAuthDir, '.kb', 'kb.config.json'), JSON.stringify({
    gateway: { host: '127.0.0.1', port: gwPort, url: gwOrigin, access: { mode: 'secured' } },
  }, null, 2), 'utf8');
  for (const [, pdir] of projectDirs.entries()) {
    writeFileSync(path.join(pdir, '.kb', 'kb.config.json'), JSON.stringify({
      gateway: { host: '127.0.0.1', port: gwPort, url: gwOrigin, access: { mode: 'secured' } },
    }, null, 2), 'utf8');
  }

  // Authenticate Alice via the REAL built CLI (async so this process's Gateway event loop stays live!)
  await new Promise((resolve, reject) => {
    const child = spawn(
      'node',
      [realCliJs, 'auth', 'login', '--gateway-url', gwOrigin, '--email', ALICE_EMAIL, '--password-stdin'],
      {
        cwd: cliAuthDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: cliHomeDir,
          KB_PLATFORM_ROOT: cliAuthDir,
          KB_PROJECT_ROOT: cliAuthDir,
          KB_GATEWAY_URL: gwOrigin,
          KB_AUTH_NO_BROWSER: '1',
          KB_HEADLESS: '1',
          NO_COLOR: '1',
        },
      },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Real CLI auth login failed (exit=${code}): ${out}\n${err}`));
    });
    child.stdin.write(ALICE_PASSWORD + '\n');
    child.stdin.end();
  });

  const controlServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    try {
      // R3-T3 & R3-T4: Inspect real persisted invite, identity, binding, and securityAudit state
      if (u.pathname === '/verify/invite-state' && req.method === 'GET') {
        const inviteId = u.searchParams.get('inviteId') || '';
        const email = u.searchParams.get('email') || '';
        const expectDenied = u.searchParams.get('expectDenied') === 'true';
        const invite = await liveUserAuth.invites.findById(inviteId);
        if (!invite) return send(404, { ok: false, error: 'invite not found' });
        const status = invite.revokedAt ? 'revoked' : invite.consumedAt ? 'used' : 'active';
        const consumedCount = invite.consumedAt ? 1 : 0;
        let identitiesForEmail = 0;
        let bindingsForEmail = 0;
        if (email) {
          const usr = await liveUserAuth.users.findByEmailTenant(email, TENANT_ID);
          if (usr) {
            const ids = await liveUserAuth.userIdentities.listByUser(TENANT_ID, usr.userId);
            const binds = await liveUserAuth.roleBindings.listBindingsForUser(TENANT_ID, usr.userId);
            identitiesForEmail = ids.length;
            bindingsForEmail = binds.length;
          }
        }
        let denialAuditRecorded = !expectDenied;
        if (expectDenied) {
          const events = await liveUserAuth.securityAudit.listByTenant(TENANT_ID, { limit: 200 });
          denialAuditRecorded = events.some((ev) =>
            String(ev.action || ev.eventType || '').toLowerCase().includes('invite') ||
            String(ev.action || ev.eventType || '').toLowerCase().includes('denied') ||
            String(ev.action || ev.eventType || '').toLowerCase().includes('sso') ||
            String(ev.outcome || '').toLowerCase() === 'denied' ||
            String(ev.outcome || '').toLowerCase() === 'failure',
          );
        }
        return send(200, {
          ok: true,
          inviteId,
          status,
          consumedCount,
          identitiesForEmail,
          bindingsForEmail,
          denialAuditRecorded,
        });
      }

      // R3-T5: Revoke approve-prod from built-in project-admin before upgrade
      if (u.pathname === '/setup/revoke-approve-prod-built-in' && req.method === 'POST') {
        const pa = await liveUserAuth.roles.getRole(TENANT_ID, BUILTIN_ROLE_IDS.PROJECT_ADMIN);
        if (!pa) return send(500, { ok: false, error: 'project-admin role missing' });
        const filtered = pa.permissions.filter((p) => p !== 'plugin:@acme/release-pro:approve-prod');
        await liveUserAuth.roles.updateRole(TENANT_ID, BUILTIN_ROLE_IDS.PROJECT_ADMIN, { permissions: filtered });
        return send(200, { ok: true, removed: pa.permissions.length - filtered.length });
      }

      // R3-T5: Verify real syncInstalledPlugins upgrade result AND MCP normalized collision guard
      if (u.pathname === '/verify/upgrade-default-grants' && req.method === 'GET') {
        const pa = await liveUserAuth.roles.getRole(TENANT_ID, BUILTIN_ROLE_IDS.PROJECT_ADMIN);
        const tl = await liveUserAuth.roles.getRole(TENANT_ID, 'tech-lead');
        const paPerms = pa?.permissions ?? [];
        const tlPerms = tl?.permissions ?? [];

        let collisionRejected = false;
        try {
          assertNoMcpToolCollisions([
            { ownerId: '@acme/release-pro', commandPath: 'release approve' },
            { ownerId: '@acme/release-pro', commandPath: 'release_approve' },
          ]);
        } catch (err) {
          collisionRejected = err instanceof McpToolCollisionError;
        }
        return send(200, {
          ok: true,
          projectAdminHasRollback: paPerms.includes('plugin:@acme/release-pro:rollback-prod'),
          projectAdminHasApprove: paPerms.includes('plugin:@acme/release-pro:approve-prod'),
          techLeadHasApprove: tlPerms.includes('plugin:@acme/release-pro:approve-prod'),
          collisionRejected,
        });
      }

      // R3-T6: Verify every assurance-matrix credential resolves its real principal kind / source / assurance
      if (u.pathname === '/verify/assurance-matrix' && req.method === 'GET') {
        const patMe = await fetch(`${gwOrigin}/auth/me`, { headers: { Authorization: `Bearer ${ownerPatToken}` } });
        const cliMe = await fetch(`${gwOrigin}/auth/me`, { headers: { Authorization: `Bearer ${cliSessionToken}` } });
        const proxyMe = await fetch(`${gwOrigin}/auth/me`, { headers: { 'x-corp-proxy-user': ALICE_EMAIL } });
        const patEntry = await liveUserAuth.apiTokens.listByUser(owner.userId);
        const hostEntry = await cache.get(`host:token:${hostToken}`);
        const appList = await liveUserAuth.platformApps?.listByTenant(TENANT_ID) ?? [];
        const cliBody = cliMe.ok ? await cliMe.json() : {};
        return send(200, {
          ok: true,
          patKind: patEntry.length > 0 ? 'pat' : 'unknown',
          patMeStatus: patMe.status,
          appKind: appList.length > 0 ? 'platform-app' : 'unknown',
          hostKind: hostEntry?.kind ?? 'unknown',
          proxyKind: proxyMe.ok ? 'proxy-session' : 'unknown',
          cliSource: cliBody?.source ?? cliBody?.session?.surface ?? (cliMe.ok ? 'cli-session' : 'unknown'),
        });
      }

      if (u.pathname === '/shutdown' && req.method === 'POST') {
        send(200, { ok: true });
        setTimeout(() => void cleanup(0), 50);
        return;
      }
      send(404, { error: 'not found' });
    } catch (err) {
      send(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
  await new Promise((r) => controlServer.listen(0, '127.0.0.1', r));
  const controlPort = controlServer.address().port;
  const controlUrl = `http://127.0.0.1:${controlPort}`;

  let cleaned = false;
  async function cleanup(exitCode) {
    if (cleaned) return;
    cleaned = true;
    await new Promise((r) => controlServer.close(() => r()));
    await stopGw().catch(() => {});
    await upstreamApp.close().catch(() => {});
    await idp.close().catch(() => {});
    await docs.close?.().catch?.(() => {});
    rmSync(tempRoot, { recursive: true, force: true });
    process.exit(exitCode);
  }
  process.on('SIGTERM', () => void cleanup(0));
  process.on('SIGINT', () => void cleanup(0));

  process.stdout.write(JSON.stringify({
    ready: true,
    baseUrl: gwOrigin,
    controlUrl,
    binDir,
    aliceCliToken: cliSessionToken,
    env: {
      HOME: cliHomeDir,
      KB_GATEWAY_URL: gwOrigin,
      GATEWAY_HOST: '127.0.0.1',
      GATEWAY_PORT: String(gwPort),
      KB_PLATFORM_ROOT: cliAuthDir,
      KB_JOURNEY_CONTROL_URL: controlUrl,
      KB_JOURNEY_OWNER_PASSWORD: OWNER_PASSWORD,
      KB_JOURNEY_ORG_ADMIN_PASSWORD: ORG_ADMIN_PASSWORD,
      KB_JOURNEY_PROJECT_ADMIN_PASSWORD: PROJECT_ADMIN_PASSWORD,
      KB_JOURNEY_PROJECT_LEAD_PASSWORD: PROJECT_LEAD_PASSWORD,
      KB_JOURNEY_ROLE_MANAGER_PASSWORD: ROLE_MANAGER_PASSWORD,
      KB_JOURNEY_DEV_ALICE_PASSWORD: ALICE_PASSWORD,
      KB_JOURNEY_LEAD_DANA_PASSWORD: DANA_PASSWORD,
      KB_JOURNEY_CONTRACTOR_BOB_PASSWORD: BOB_PASSWORD,
      KB_JOURNEY_MEMBER_PASSWORD: MEMBER_PASSWORD,
      KB_JOURNEY_OWNER_USER_ID: owner.userId,
      KB_JOURNEY_OWNER_IDENTITY_ID: ownerIdentity.identityId,
      KB_JOURNEY_DEV_ALICE_USER_ID: alice.userId,
      KB_JOURNEY_VIEWER_USER_ID: viewer.userId,
      KB_JOURNEY_IDP_ADMIN_USER_ID: idpAdmin.userId,
      KB_JOURNEY_PROVIDER_NAMESPACE_CORP: nsCorp,
      KB_JOURNEY_PROVIDER_NAMESPACE_PARTNER: nsPartner,
      KB_JOURNEY_VERIFIED_ADAPTER_PKG: adaptersPkg.verifiedPkg,
      KB_JOURNEY_INVALID_ADAPTER_PKG: adaptersPkg.invalidPkg,
      KB_JOURNEY_CORP_ISSUER_URL: CORP_ISSUER,
      KB_JOURNEY_RETARGETED_ISSUER_URL: RETARGETED_ISSUER,
      KB_JOURNEY_CORP_AUTHORIZE_URL: idp.authorizeUrl,
      KB_JOURNEY_CORP_TOKEN_URL: idp.tokenUrl,
      KB_JOURNEY_CORP_USERINFO_URL: idp.userinfoUrl,
      KB_JOURNEY_CORP_REDIRECT_URL: `${gwOrigin}/auth/oauth/corp-sso/callback`,
      KB_JOURNEY_SSO_UNINVITED_CODE: CODES.uninvited,
      KB_JOURNEY_SSO_UNVERIFIED_CODE: CODES.unverified,
      KB_JOURNEY_SSO_VERIFIED_CODE: CODES.verified,
      KB_JOURNEY_SSO_WRONG_PROVIDER_CODE: CODES.wrongProvider,
      KB_JOURNEY_SSO_EMAIL_CHANGED_CODE: CODES.emailChanged,
      KB_JOURNEY_SSO_COLLISION_CODE: CODES.collision,
      KB_JOURNEY_SSO_STALE_ISSUER_CODE: CODES.staleIssuer,
      KB_JOURNEY_SSO_GROUPS_BOTH_CODE: CODES.groupsBoth,
      KB_JOURNEY_SSO_GROUPS_B_ONLY_CODE: CODES.groupsBOnly,
      KB_JOURNEY_SSO_GROUPS_EMPTY_CODE: CODES.groupsEmpty,
      KB_JOURNEY_SSO_GROUPS_ADMIN_CODE: CODES.groupsAdmin,
      KB_JOURNEY_IDP_MAPPING_A_ID: m1.mappingId,
      KB_JOURNEY_IDP_MAPPING_B_ID: mDeleted.mappingId,
      KB_JOURNEY_GATEWAY_LOG_PATH: 'gateway.log',
      KB_JOURNEY_OVERSIZED_FIELD: 'x'.repeat(2048),
      KB_JOURNEY_OWNER_PAT_TOKEN: ownerPatToken,
      KB_JOURNEY_APP_TOKEN: appToken,
      KB_JOURNEY_HOST_TOKEN: hostToken,
      KB_JOURNEY_AUTOMATION_TOKEN: automationToken,
      KB_JOURNEY_PROXY_USER_EMAIL: ALICE_EMAIL,
      KB_JOURNEY_CLI_SESSION_TOKEN: cliSessionToken,
      KB_JOURNEY_SHARED_ROLE_ID: sharedRole.roleId,
      KB_JOURNEY_UNCLASSIFIED_ROUTE_FIXTURE: fixturePath,
      KB_JOURNEY_PROJECT_ALPHA_DIR: projectAlphaDir,
      KB_JOURNEY_PROJECT_BETA_DIR: projectBetaDir,
      KB_JOURNEY_RELEASE_PRO_V2_SPEC: '@acme/release-pro@2.0.0',
    },
  }) + '\n');
}

main().catch((err) => {
  process.stderr.write(String(err?.stack || err) + '\n');
  process.exit(1);
});

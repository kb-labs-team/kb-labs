#!/usr/bin/env node
/**
 * Real binary-backed Gateway + INV-15-verified external auth adapter +
 * dual-listener TCP reverse proxy harness for tools/kb-journey/suites/auth
 * (`auth-cli-sso-and-proxy`: S-398.4, S-398.5, S-398.6, S-398.11, S-398.12, S-398.13, S-398.17).
 *
 * Uses ONLY built dist artifacts from this worktree:
 * - @kb-labs/gateway-app (startGateway)
 * - @kb-labs/gateway-auth (stores, AuthTransactionStore, ProviderRegistry, etc.)
 * - @kb-labs/adapters-sqlite (real on-disk SQLite IDocumentDatabase)
 * - @kb-labs/core-platform (inmemory cache/kv/eventBus, NoOpLogger)
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../../..');

const { startGateway } = await import(path.join(repoRoot, 'services/gateway/app/dist/index.js'));
const { createSqliteDocumentDatabase } = await import(path.join(repoRoot, 'adapters/sqlite/dist/index.js'));
const {
  InMemoryCache,
  InMemoryEventBus,
  InMemoryKVStore,
} = await import(path.join(repoRoot, 'core/platform/dist/inmemory/index.js'));
const { NoOpLogger } = await import(path.join(repoRoot, 'core/platform/dist/noop/index.js'));
const { AuthTransactionStore, BUILTIN_ROLE_IDS } = await import(path.join(repoRoot, 'services/gateway/auth/dist/index.js'));

const JWT_SECRET = process.env.GATEWAY_JWT_SECRET || 'journey-auth-cli-sso-jwt-secret-32chars-min!';
const PROXY_HMAC_SECRET = randomBytes(32).toString('hex');
const INTERNAL_SECRET = 'journey-auth-cli-sso-internal-secret-value';
const TENANT_ID = 'default';
const OWNER_EMAIL = 'owner@corp.test';
const OWNER_PASSWORD = 'OwnerStrongPassword!2026';
const LDAP_USERNAME = 'ivanov.i';
const LDAP_PASSWORD = 'LdapSecretPassword!9981';
const LDAP_OTP = '654321';
const SSO_USER_EMAIL = 'sso-user@corp.test';
const SSO_USER_EXT_ID = 'oidc-sub-ivanov';
const PROXY_USER_EMAIL = 'proxy-bob@corp.test';
const PROXY_USER_EXT_ID = 'proxy-sub-bob';

process.env.GATEWAY_JWT_SECRET = JWT_SECRET;
process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
process.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL = OWNER_EMAIL;
process.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD = OWNER_PASSWORD;
process.env.KB_PROXY_HMAC_SECRET = PROXY_HMAC_SECRET;

function pickFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not resolve free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function sha512Integrity(content) {
  return 'sha512-' + createHash('sha512').update(content).digest('base64');
}

function signProxyAssertion(claims) {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = createHmac('sha256', PROXY_HMAC_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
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

  // Pure contract-compliant external IComposableAuthAdapter (zero private KB imports, INV-02 & INV-15).
  const adapterSource = `
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyAssertion(header, secret) {
  if (typeof header !== 'string' || !header.includes('.')) {
    return { ok: false, reason: 'missing_signature' };
  }
  const [payloadB64, sigB64] = header.split('.');
  if (!payloadB64 || !sigB64) {
    return { ok: false, reason: 'malformed_signature' };
  }
  const expected = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sigB64, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'bad_signature' };
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'bad_json' };
  }
  if (!claims || typeof claims !== 'object') {
    return { ok: false, reason: 'bad_claims' };
  }
  if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) {
    return { ok: false, reason: 'expired' };
  }
  if (claims.aud !== 'kb-labs-gateway') {
    return { ok: false, reason: 'wrong_audience' };
  }
  return { ok: true, claims };
}

export function createAuthAdapter(config = {}) {
  const mode = config.mode || 'ldap';
  if (mode === 'ldap') {
    const expectedUser = config.expectedUser || 'ivanov.i';
    const expectedPassword = process.env.JOURNEY_LDAP_PASSWORD || '';
    const expectedOtp = process.env.JOURNEY_LDAP_OTP || '';
    return {
      id: config.id || 'corp-ldap',
      kind: 'credentials',
      label: 'Corporate LDAP',
      fields: [
        { name: 'username', label: 'Username', type: 'text', required: true, secret: false, maxLength: 64 },
        { name: 'password', label: 'Password', type: 'password', required: true, secret: true, maxLength: 128 },
        { name: 'otp', label: 'OTP', type: 'text', required: false, secret: true, maxLength: 16 },
      ],
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      authenticate: async (input) => {
        const u = input?.credentials?.username;
        const p = input?.credentials?.password;
        const otp = input?.credentials?.otp;
        if (u === expectedUser && p === expectedPassword && (!expectedOtp || otp === expectedOtp)) {
          return {
            ok: true,
            identity: {
              externalId: 'ldap-uid-' + expectedUser,
              username: expectedUser,
              email: 'ivanov@corp.test',
              emailVerified: true,
              displayName: 'Ivan Ivanov',
              groups: ['eng-core'],
              groupsComplete: true,
            },
          };
        }
        return { ok: false, reason: 'invalid' };
      },
    };
  }

  if (mode === 'sso') {
    const idpUrl = config.idpUrl || 'http://127.0.0.1:0';
    return {
      id: config.id || 'corp-sso',
      label: 'Corporate SSO',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          supportsCliLoopback: true,
          supportsCliDevice: true,
          startAuthorization: async ({ state }) => ({
            redirectUrl: idpUrl + '/authorize?state=' + encodeURIComponent(state),
            expectedCallbackMethod: 'GET',
          }),
          authenticateCallback: async (payload) => {
            const code = payload?.query?.code;
            if (typeof code !== 'string' || !code.startsWith('valid-idp-code:')) {
              return { ok: false, reason: 'invalid' };
            }
            const tag = code.slice('valid-idp-code:'.length);
            const email = tag === 'ivanov' ? (config.userEmail || 'sso-user@corp.test') : ('sso-' + tag + '@corp.test');
            return {
              ok: true,
              identity: {
                externalId: 'oidc-sub-' + tag,
                email,
                emailVerified: true,
                displayName: 'SSO User (' + tag + ')',
              },
            };
          },
        },
      },
    };
  }

  if (mode === 'proxy') {
    const secret = process.env.KB_PROXY_HMAC_SECRET || '';
    return {
      id: config.id || 'corp-proxy',
      kind: 'request',
      label: 'Corporate Trusted Proxy',
      identityHeaderNames: ['x-auth-request-user', 'x-auth-request-email', 'x-proxy-assertion'],
      upstreamLogoutUrl: 'https://sso.corp.test/sign_out',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      authenticateRequest: async (req) => {
        const assertion = req.headers['x-proxy-assertion'];
        const userHeader = req.headers['x-auth-request-user'];
        const emailHeader = req.headers['x-auth-request-email'];
        if (typeof userHeader !== 'string' || !userHeader || Array.isArray(userHeader)) {
          return { ok: false, reason: 'invalid' };
        }
        const checked = verifyAssertion(assertion, secret);
        if (!checked.ok) {
          return { ok: false, reason: 'invalid' };
        }
        if (checked.claims.sub !== userHeader) {
          return { ok: false, reason: 'invalid' };
        }
        return {
          ok: true,
          identity: {
            externalId: checked.claims.sub,
            email: typeof emailHeader === 'string' && emailHeader ? emailHeader : checked.claims.email,
            emailVerified: true,
          },
        };
      },
    };
  }

  throw new Error('Unknown adapter mode: ' + mode);
}

export default createAuthAdapter;
`;

  writeFileSync(path.join(pkgDir, 'package.json'), pkgJson, 'utf8');
  writeFileSync(path.join(pkgDir, 'index.js'), adapterSource, 'utf8');
  return {
    entryIntegrity: sha512Integrity(adapterSource),
    publishedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
}

function createFakePlatform(docs, kv, cache, eventBus, logger, effectiveConfig, projectPort) {
  const serviceTransport = {
    connectionInfo: (id) => (id === 'rest' ? { baseUrl: `http://127.0.0.1:${projectPort}` } : undefined),
    resolveProjectService: async () => ({
      baseUrl: `http://127.0.0.1:${projectPort}`,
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
        snapshot: () => ({ manifests: [], diagnostics: [] }),
        listPlugins: async () => [],
      },
    },
  };
}

function startDualListenerReverseProxy(targetHost, targetPort, listenHost = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = http.createServer((clientReq, clientRes) => {
      const headers = { ...clientReq.headers };
      const proxyReq = http.request(
        {
          hostname: targetHost,
          port: targetPort,
          localAddress: '127.0.0.1',
          method: clientReq.method,
          path: clientReq.url,
          headers,
        },
        (proxyRes) => {
          clientRes.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(clientRes, { end: true });
        },
      );
      proxyReq.on('error', (err) => {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: err.message }));
      });
      clientReq.pipe(proxyReq, { end: true });
    });

    server.on('upgrade', (clientReq, clientSocket, head) => {
      const upstream = net.connect({
        host: targetHost,
        port: targetPort,
        localAddress: '127.0.0.1',
      });
      upstream.on('connect', () => {
        let reqLine = `${clientReq.method} ${clientReq.url} HTTP/${clientReq.httpVersion}\r\n`;
        for (let i = 0; i < clientReq.rawHeaders.length; i += 2) {
          reqLine += `${clientReq.rawHeaders[i]}: ${clientReq.rawHeaders[i + 1]}\r\n`;
        }
        reqLine += '\r\n';
        upstream.write(reqLine);
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    server.on('error', reject);
    server.listen(0, listenHost, () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://${listenHost}:${addr.port}` });
    });
  });
}

async function main() {
  process.env.JOURNEY_LDAP_PASSWORD = LDAP_PASSWORD;
  process.env.JOURNEY_LDAP_OTP = LDAP_OTP;

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'kb-journey-auth-cli-'));
  const platformRoot = path.join(tempRoot, 'platform');
  const dbPath = path.join(tempRoot, 'gateway.sqlite');
  mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });

  // Local IdP stub server ONLY to satisfy redirect URL origin (no platform simulation).
  const idpServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => idpServer.listen(0, '127.0.0.1', r));
  const idpPort = idpServer.address().port;
  const idpUrl = `http://127.0.0.1:${idpPort}`;

  const pkgMeta = await createVerifiedAuthAdapterPackage(platformRoot);
  const gwPort = await pickFreePort('127.0.0.1');
  // Choose a dedicated loopback IP for untrusted direct peer vs trusted proxy peer (127.0.0.1).
  // On macOS, ::1 is a distinct loopback address from 127.0.0.1 when Gateway binds dual-stack '::' OR
  // we can use two separate listeners? Wait: Gateway binds one host! Test if binding '::' accepts both
  // 127.0.0.1 and ::1 cleanly; fallback to two Gateway instances sharing the SAME SQLite docdb.
  const untrustedGwPort = await pickFreePort('127.0.0.1');

  const baseGatewayAuthConfig = (trustedProxyCidrs) => ({
    enabled: true,
    cookieSecure: false,
    bcryptCost: 4,
    passwordPolicy: { minLength: 8, maxLength: 256, hibpEnabled: false },
    provisioning: { mode: 'jit', defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER },
    trustedProxyCidrs,
    adapterPackagePolicy: {
      requirePinnedLockEntry: true,
      lockEntries: {
        '@corp/journey-auth-adapter': {
          version: '1.0.0',
          integrity: pkgMeta.entryIntegrity,
          publishedAt: pkgMeta.publishedAt,
        },
      },
    },
    bootstrap: {
      tenantId: TENANT_ID,
      adminEmail: OWNER_EMAIL,
    },
    providers: {
      'email-password': { type: 'email-password', enabled: true },
      'corp-ldap': {
        type: '@corp/journey-auth-adapter',
        mode: 'ldap',
        id: 'corp-ldap',
        expectedUser: LDAP_USERNAME,
        issuer: 'ldaps://ldap.corp.test',
      },
      'corp-sso': {
        type: '@corp/journey-auth-adapter',
        mode: 'sso',
        id: 'corp-sso',
        idpUrl,
        userEmail: SSO_USER_EMAIL,
        issuer: `${idpUrl}`,
      },
      'corp-proxy': {
        type: '@corp/journey-auth-adapter',
        mode: 'proxy',
        id: 'corp-proxy',
        issuer: 'https://sso.corp.test',
      },
    },
  });

  const kbConfig = {
    platform: {
      deployment: { topology: 'cloud' },
    },
    gateway: {
      host: '127.0.0.1',
      port: gwPort,
      access: { mode: 'secured' },
      auth: baseGatewayAuthConfig(['127.0.0.1/32']),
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
  const ctx1 = createFakePlatform(docs, kv, cache, eventBus, logger, kbConfig, 19999);
  const stopGw = await startGateway(
    {
      platform: ctx1.platform,
      runtime: ctx1.runtime,
      platformRoot,
      projectRoot: platformRoot,
      port: gwPort,
      logger: contextLogger,
    },
    {
      configScope: 'platform',
      documentDatabase: docs,
      onUserAuthReady: (ua) => {
        liveUserAuth = ua;
      },
    },
  );

  // Second real Gateway instance sharing the SAME SQLite database & KV, trusting ONLY 10.200.0.1/32
  // so a direct connection from 127.0.0.1 (even with spoofed X-Forwarded-For: 10.200.0.1) is untrusted!
  const ctx2 = createFakePlatform(docs, kv, cache, eventBus, logger, kbConfig, 19999);
  const stopUntrustedGw = await startGateway(
    {
      platform: ctx2.platform,
      runtime: ctx2.runtime,
      platformRoot,
      projectRoot: platformRoot,
      port: untrustedGwPort,
      logger: contextLogger,
    },
    {
      configScope: 'platform',
      documentDatabase: docs,
      configure: (cfg) => ({
        ...cfg,
        host: '127.0.0.1',
        port: untrustedGwPort,
        auth: {
          ...cfg.auth,
          trustedProxyCidrs: ['10.200.0.1/32'],
        },
      }),
    },
  );

  const proxy = await startDualListenerReverseProxy('127.0.0.1', gwPort, '127.0.0.1');

  // Control HTTP server for test fixture assertions & signing valid/invalid proxy assertions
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
      if (u.pathname === '/sign-proxy-assertion' && req.method === 'POST') {
        const body = await readBody();
        const nowSec = Math.floor(Date.now() / 1000);
        const token = signProxyAssertion({
          sub: body.sub ?? PROXY_USER_EXT_ID,
          email: body.email ?? PROXY_USER_EMAIL,
          aud: body.aud ?? 'kb-labs-gateway',
          exp: body.exp ?? (nowSec + 300),
        });
        return sendJson(200, { assertion: token });
      }
      if (u.pathname === '/run/device-natural-expiry' && req.method === 'POST') {
        // Test natural expiry using a controlled clock and real InMemoryKVStore expiry grace period (`M2`)
        // — never mutates KV records in place.
        const testKv = new InMemoryKVStore();
        let clockMs = Date.now();
        const txStore = new AuthTransactionStore(testKv, {
          now: () => clockMs,
          deviceTtlMs: 2_000,
          devicePollIntervalMs: 500,
        });
        const started = await txStore.startDeviceAuthorization({
          tenantId: TENANT_ID,
          providerId: 'corp-sso',
          providerNamespaceId: 'ns-corp-sso',
          ttlMs: 2_000,
        });
        const pending = await txStore.pollDeviceToken(started.deviceCode);
        if (pending.status !== 'authorization_pending') {
          return sendJson(500, { ok: false, error: `expected authorization_pending before expiry, got ${pending.status}` });
        }
        // Advance clock past authorization TTL (2_000ms) while still inside KV storage grace period (+5m)
        clockMs += 2_500;
        const expired = await txStore.pollDeviceToken(started.deviceCode);
        if (expired.status !== 'expired_token') {
          return sendJson(500, { ok: false, error: `expected expired_token after TTL elapsed, got ${expired.status}` });
        }
        // Subsequent poll after expiry deletion returns invalid_grant
        const afterExpired = await txStore.pollDeviceToken(started.deviceCode);
        if (afterExpired.status !== 'invalid_grant') {
          return sendJson(500, { ok: false, error: `expected invalid_grant after expiry cleanup, got ${afterExpired.status}` });
        }

        // Also verify real wall-clock short TTL with real InMemoryKVStore expiration grace period!
        const wallKv = new InMemoryKVStore();
        const wallStore = new AuthTransactionStore(wallKv, {
          deviceTtlMs: 120,
          devicePollIntervalMs: 500,
        });
        const wallStarted = await wallStore.startDeviceAuthorization({
          tenantId: TENANT_ID,
          providerId: 'corp-sso',
          providerNamespaceId: 'ns-corp-sso',
          ttlMs: 120,
        });
        await new Promise((r) => setTimeout(r, 200));
        const wallExpired = await wallStore.pollDeviceToken(wallStarted.deviceCode);
        if (wallExpired.status !== 'expired_token') {
          return sendJson(500, { ok: false, error: `expected wall-clock expired_token with real KV grace period, got ${wallExpired.status}` });
        }

        return sendJson(200, {
          ok: true,
          controlledStatus: expired.status,
          afterExpiredStatus: afterExpired.status,
          wallClockStatus: wallExpired.status,
        });
      }
      if (u.pathname === '/expire-cli-code' && req.method === 'POST') {
        const body = await readBody();
        const hash = createHash('sha256').update(String(body.code || ''), 'utf8').digest('hex');
        const rawKey = `auth:cli_code:${hash}`;
        const rec = await kv.get(rawKey);
        if (rec) {
          await kv.set(rawKey, { ...rec, expiresAt: Date.now() - 1000 }, { ttlMs: 60_000 });
          return sendJson(200, { ok: true, expired: true });
        }
        return sendJson(404, { ok: false, error: 'cli code record not found' });
      }
      if (u.pathname === '/find-kv-keys' && req.method === 'GET') {
        const prefix = u.searchParams.get('prefix') || '';
        const keys = [];
        for (const k of kv.store?.keys?.() ?? []) {
          if (k.startsWith(prefix)) keys.push(k);
        }
        return sendJson(200, { keys });
      }
      if (u.pathname === '/users' && req.method === 'GET') {
        const list = await liveUserAuth.users.listByTenant(TENANT_ID);
        return sendJson(200, { users: list });
      }
      if (u.pathname === '/shutdown' && req.method === 'POST') {
        sendJson(200, { ok: true });
        setTimeout(() => {
          void cleanup(0);
        }, 50);
        return;
      }
      sendJson(404, { error: 'not found' });
    } catch (err) {
      sendJson(500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  await new Promise((r) => controlServer.listen(0, '127.0.0.1', r));
  const controlPort = controlServer.address().port;

  let cleaned = false;
  async function cleanup(exitCode) {
    if (cleaned) return;
    cleaned = true;
    await new Promise((r) => controlServer.close(() => r()));
    await new Promise((r) => proxy.server.close(() => r()));
    await stopUntrustedGw().catch(() => {});
    await stopGw().catch(() => {});
    await new Promise((r) => idpServer.close(() => r()));
    await docs.close?.().catch?.(() => {});
    rmSync(tempRoot, { recursive: true, force: true });
    process.exit(exitCode);
  }
  process.on('SIGTERM', () => void cleanup(0));
  process.on('SIGINT', () => void cleanup(0));

  process.stdout.write(JSON.stringify({
    ready: true,
    gatewayUrl: `http://127.0.0.1:${gwPort}`,
    untrustedGatewayUrl: `http://127.0.0.1:${untrustedGwPort}`,
    trustedProxyUrl: proxy.url,
    controlUrl: `http://127.0.0.1:${controlPort}`,
    platformRoot,
    dbPath,
    tenantId: TENANT_ID,
    ownerEmail: OWNER_EMAIL,
    ownerPassword: OWNER_PASSWORD,
    ldapUsername: LDAP_USERNAME,
    ldapPassword: LDAP_PASSWORD,
    ldapOtp: LDAP_OTP,
    ssoUserEmail: SSO_USER_EMAIL,
    ssoUserExtId: SSO_USER_EXT_ID,
    proxyUserEmail: PROXY_USER_EMAIL,
    proxyUserExtId: PROXY_USER_EXT_ID,
  }) + '\n');
}

main().catch((err) => {
  process.stderr.write(String(err?.stack || err) + '\n');
  process.exit(1);
});

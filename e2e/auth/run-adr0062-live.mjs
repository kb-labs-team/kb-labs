#!/usr/bin/env node
/**
 * Self-contained live unmocked E2E runner for ADR-0063 (S-398..S-403, 14 UI/browser steps).
 *
 * Boots:
 *   1. Ephemeral self-signed X.509 cert via openssl in a temp directory (zero committed secrets).
 *   2. Real ProjectRegistry with project-alpha, project-beta (organization) and project-secret (private).
 *   3. Real local HTTPS IdP server (https://idp.example.test) supporting OIDC GET, cross-site
 *      SAML HTTPS form POST, and partner OIDC (for unverified email linking refusal).
 *   4. Real per-project Fastify REST servers using real `@kb-labs/shared-http`
 *      `registerPluginRegistryRoutes` and real `@kb-labs/plugin-execution` `mountRoutes`
 *      (@kb-labs/demo-plain and @acme/release-pro manifests + real MF v2 `var` containers on disk),
 *      enforcing Gateway forwarded identity headers natively with zero workaround headers.
 *   5. Real built `startGateway` (secured mode) with real Studio static bundle, real Host
 *      `createProjectsRoutes`, real ADR-0063 stores, and real adapters (email-password, corp-ldap,
 *      corp-sso, corp-oidc, partner-oidc, corp-proxy).
 *   6. Real built `startGateway` (local mode) with live `localSimulatePermissions` toggle.
 *   7. Real HTTPS TLS reverse proxies for acme/other/proxy/local origins (with controllable
 *      ambient proxy headers and real server-side /api/auth/permissions latency for S-403.4).
 *   8. Spawns Playwright against `e2e/auth/playwright.adr0062.config.ts` and tears down cleanly.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { permissionSetAllows } from '../../core/contracts/dist/index.js'
import { createErrorEnvelope } from '../../core/platform/dist/index.js'
import {
  InMemoryCache,
  InMemoryEventBus,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '../../core/platform/dist/inmemory/index.js'
import { NoOpLogger } from '../../core/platform/dist/noop/index.js'
import { decodeVerifiedForwardedHeaders } from '../../core/plugin-execution/dist/index.js'
import { mountRoutes } from '../../core/plugin-execution/dist/http/index.js'
import { createProjectRegistry } from '../../core/project-registry/dist/index.js'
import { startGateway } from '../../services/gateway/app/dist/index.js'
import {
  BUILTIN_ROLE_IDS,
  ProviderRegistry,
  createEmailPasswordProvider,
  recoverOwner,
} from '../../services/gateway/auth/dist/index.js'
import { createProjectsRoutes } from '../../services/host/app/dist/index.js'
import { registerPluginRegistryRoutes } from '../../shared/http/dist/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')
const STUDIO_DIST_DIR = path.join(REPO_ROOT, 'studio/app/dist')
const requireFromSharedHttp = createRequire(path.join(REPO_ROOT, 'shared/http/package.json'))
const Fastify = requireFromSharedHttp('fastify')

const TENANT_ID = 'acme'
const INTERNAL_SECRET = randomBytes(24).toString('hex')
const JWT_SECRET = randomBytes(32).toString('hex')
const SAML_HMAC_KEY = randomBytes(32).toString('hex')
const SAML_ISSUER = 'https://idp.example.test/saml'
const SAML_AUDIENCE = 'https://acme.kblabs.test'

const OWNER_EMAIL = 'owner@acme.test'
const OWNER_PASSWORD = 'OwnerPass123!'
const VICTIM_EMAIL = 'victim@corp.test'
const VICTIM_PASSWORD = 'VictimPass123!'
const ALICE_EMAIL = 'alice@corp.test'
const ALICE_PASSWORD = 'AlicePass123!'
const DANA_EMAIL = 'dana@corp.test'
const DANA_PASSWORD = 'DanaPass123!'
const BOB_EMAIL = 'bob@corp.test'
const BOB_PASSWORD = 'BobPass123!'
const LDAP_USERNAME = 'ivanov'
const LDAP_PASSWORD = 'LdapPass123!'
const LDAP_OTP = '123456'

const DEMO_PLAIN_ID = '@kb-labs/demo-plain'
const RELEASE_PRO_ID = '@acme/release-pro'

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function listenServer(server, host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : port)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve()
    server.close(() => resolve())
  })
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const buf = await readRawBody(req)
  if (!buf.length) return {}
  return JSON.parse(buf.toString('utf8'))
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function generateTlsCert(certDir) {
  const keyPath = path.join(certDir, 'server.key')
  const certPath = path.join(certDir, 'server.crt')
  const extPath = path.join(certDir, 'ext.cnf')
  writeFileSync(
    extPath,
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=v3_req',
      'prompt=no',
      '[dn]',
      'CN=acme.kblabs.test',
      '[v3_req]',
      'subjectAltName=DNS:acme.kblabs.test,DNS:other.kblabs.test,DNS:proxy.kblabs.test,DNS:local.kblabs.test,DNS:idp.example.test,DNS:localhost,IP:127.0.0.1',
    ].join('\n'),
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '2',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-config',
      extPath,
    ],
    { stdio: 'pipe' },
  )
  return {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  }
}

function signSamlAssertion(claims) {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const sig = createHmac('sha256', SAML_HMAC_KEY).update(payload).digest('base64url')
  return `${payload}.${sig}`
}

function verifySamlAssertion(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid' }
  const dot = raw.indexOf('.')
  if (dot <= 0) return { ok: false, reason: 'invalid' }
  const payload = raw.slice(0, dot)
  const sig = raw.slice(dot + 1)
  const expected = createHmac('sha256', SAML_HMAC_KEY).update(payload).digest('base64url')
  const sigBuf = Buffer.from(sig, 'utf8')
  const expBuf = Buffer.from(expected, 'utf8')
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, reason: 'invalid_signature' }
  }
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return { ok: true, claims }
  } catch {
    return { ok: false, reason: 'invalid_payload' }
  }
}

function createPlatformBundle() {
  const docs = createInMemoryDocumentDatabase()
  const kv = createInMemoryKVStore()
  const cache = new InMemoryCache()
  const eventBus = new InMemoryEventBus()
  const baseLogger = new NoOpLogger()
  const logger = Object.assign(Object.create(baseLogger), {
    forComponent() { return logger },
    forOperation() { return logger },
    child() { return logger },
  })
  const serviceTransport = {
    async request() {
      throw new Error('Static service transport not configured in ADR-0063 live runner')
    },
    async resolveProjectService() {
      return undefined
    },
  }
  const adapters = new Map([
    ['documentDatabase', docs],
    ['kvStore', kv],
    ['cache', cache],
    ['eventBus', eventBus],
    ['serviceTransport', serviceTransport],
  ])
  const platform = {
    logger,
    cache,
    eventBus,
    documentDatabase: docs,
    hasResourceBroker: false,
    getAdapter(name) {
      return adapters.get(name)
    },
    isConfigured(name) {
      return adapters.has(name)
    },
  }
  return { platform, docs, kv, cache, eventBus, logger }
}

function createMinimalRuntime(effectiveConfig, manifests = []) {
  const catalog = {
    snapshot() {
      return {
        manifests,
        plugins: manifests,
      }
    },
    list() {
      return manifests
    },
  }
  return {
    effectiveConfig,
    catalog,
  }
}

function buildDemoPlainRemoteJs(projectId) {
  const safeProject = JSON.stringify(projectId)
  return `var demoPlain = {
  _shareScope: null,
  init: function(shareScope) { this._shareScope = shareScope; },
  get: async function() {
    var shareScope = this._shareScope || {};
    var getShared = async function(name) {
      var versions = shareScope[name];
      if (!versions) throw new Error('Missing shared module: ' + name);
      var key = Object.keys(versions)[0];
      var factory = await versions[key].get();
      return factory();
    };
    var React = await getShared('react');
    var DemoPlainPage = function() {
      var projectId = ${safeProject};
      var state = React.useState('idle');
      var status = state[0];
      var setStatus = state[1];
      React.useEffect(function() {
        var cancelled = false;
        var base = '/api/v1/projects/' + encodeURIComponent(projectId) + '/rest/plugins/@kb-labs/demo-plain/ping';
        Promise.all([
          fetch(base, { credentials: 'include' }).then(function(r) { return r.status; }),
          fetch(base, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(function(r) { return r.status; }),
        ]).then(function(results) {
          if (!cancelled) {
            setStatus('GET:' + results[0] + ' POST:' + results[1]);
          }
        }).catch(function(err) {
          if (!cancelled) setStatus('ERR:' + String(err));
        });
        return function() { cancelled = true; };
      }, []);
      return React.createElement(
        'div',
        { 'data-testid': 'demo-plain-page' },
        React.createElement('h1', null, 'Demo Plain'),
        React.createElement('div', { 'data-testid': 'demo-plain-status' }, status)
      );
    };
    return function() { return { __esModule: true, default: DemoPlainPage }; };
  }
};`
}

function buildReleaseProRemoteJs() {
  return `var releasePro = {
  _shareScope: null,
  init: function(shareScope) { this._shareScope = shareScope; },
  get: async function() {
    var shareScope = this._shareScope || {};
    var getShared = async function(name) {
      var versions = shareScope[name];
      if (!versions) throw new Error('Missing shared module: ' + name);
      var key = Object.keys(versions)[0];
      var factory = await versions[key].get();
      return factory();
    };
    var React = await getShared('react');
    var studioHooks = await getShared('@kb-labs/studio-hooks');
    var usePermissions = studioHooks.usePermissions;
    var ReleaseProPage = function() {
      var perm = usePermissions();
      var canApprove = perm.hasPermission('approve-prod');
      var canForcePush = perm.hasPermission('force-push');
      return React.createElement(
        'div',
        { 'data-testid': 'release-pro-page' },
        React.createElement('h1', null, 'Release Pro'),
        React.createElement('div', { 'data-testid': 'release-pro-perms' }, JSON.stringify(perm.permissions || [])),
        canApprove
          ? React.createElement('button', { type: 'button', 'data-testid': 'approve-button' }, 'Approve Production')
          : null,
        canForcePush
          ? React.createElement('label', { 'data-testid': 'force-push-toggle' }, 'ForcePushToggle')
          : null
      );
    };
    return function() { return { __esModule: true, default: ReleaseProPage }; };
  }
};`
}

function resolveVerifiedProjectIdentity(headers, fallbackProjectId) {
  const decoded = decodeVerifiedForwardedHeaders(headers, INTERNAL_SECRET)
  if (decoded.kind !== 'identity') {
    return undefined
  }
  const hasExplicitProject = typeof headers['x-kb-auth-project-id'] === 'string' && headers['x-kb-auth-project-id'].length > 0
  return hasExplicitProject
    ? decoded.identity
    : { ...decoded.identity, projectId: fallbackProjectId }
}

function materializeProjectPlugins(tempRoot, projectKey, projectId) {
  const baseDir = path.join(tempRoot, 'project-plugins', projectKey)
  const demoRoot = path.join(baseDir, 'demo-plain')
  const releaseRoot = path.join(baseDir, 'release-pro')
  mkdirSync(path.join(demoRoot, 'dist', 'widgets'), { recursive: true })
  mkdirSync(path.join(releaseRoot, 'dist', 'widgets'), { recursive: true })

  writeFileSync(path.join(demoRoot, 'dist', 'widgets', 'remoteEntry.js'), buildDemoPlainRemoteJs(projectId))
  writeFileSync(path.join(releaseRoot, 'dist', 'widgets', 'remoteEntry.js'), buildReleaseProRemoteJs())

  const demoManifest = {
    schema: 'kb.plugin/3',
    id: DEMO_PLAIN_ID,
    version: '1.0.0',
    display: { name: 'Demo Plain' },
    studio: {
      version: 2,
      remoteName: 'demoPlain',
      pages: [
        {
          id: 'demo-plain.home',
          title: 'Demo Plain',
          route: '/p/demo-plain',
          entry: './Home',
        },
      ],
      menus: [
        {
          id: 'demo-plain.menu',
          label: 'Demo Plain',
          target: 'demo-plain.home',
          section: 'apps',
        },
      ],
    },
    rest: {
      routes: [
        { method: 'GET', path: '/ping', handler: 'ping' },
        { method: 'POST', path: '/ping', handler: 'ping' },
      ],
    },
  }

  const releaseManifest = {
    schema: 'kb.plugin/3',
    id: RELEASE_PRO_ID,
    version: '1.0.0',
    display: { name: 'Release Pro' },
    studio: {
      version: 2,
      remoteName: 'releasePro',
      pages: [
        {
          id: 'release-pro.home',
          title: 'Release Pro',
          route: '/p/release-pro',
          entry: './Home',
        },
      ],
      menus: [
        {
          id: 'release-pro.menu',
          label: 'Release Pro',
          target: 'release-pro.home',
          section: 'apps',
        },
      ],
    },
    rest: {
      routes: [
        { method: 'POST', path: '/publish', handler: 'publish' },
        {
          method: 'POST',
          path: '/force-publish',
          handler: 'force-publish',
          requiredPermissions: ['force-push'],
        },
      ],
    },
  }

  writeFileSync(path.join(demoRoot, 'package.json'), JSON.stringify({ name: DEMO_PLAIN_ID, version: '1.0.0' }))
  writeFileSync(path.join(releaseRoot, 'package.json'), JSON.stringify({ name: RELEASE_PRO_ID, version: '1.0.0' }))

  return [
    {
      pluginId: DEMO_PLAIN_ID,
      manifest: demoManifest,
      pluginRoot: demoRoot,
      source: { kind: 'local', path: demoRoot },
    },
    {
      pluginId: RELEASE_PRO_ID,
      manifest: releaseManifest,
      pluginRoot: releaseRoot,
      source: { kind: 'local', path: releaseRoot },
    },
  ]
}

async function createProjectRestServer(tempRoot, projectKey, projectId, workspaceRoot) {
  const entries = materializeProjectPlugins(tempRoot, projectKey, projectId)
  const app = Fastify({ logger: false })

  app.get('/api/v1/health', async () => ({ ok: true }))
  app.get('/health', async () => ({ ok: true }))

  await registerPluginRegistryRoutes(app, {
    apiBasePath: '/api/v1',
    widgetsBasePath: '/api/v1/plugins',
    widgetsPublicBasePath: `/api/v1/projects/${encodeURIComponent(projectId)}/rest/plugins`,
    includePluginDocs: false,
    sendSuccess: (_reply, value) => ({ ok: true, data: value }),
    resolveCaller: (request) => {
      const identity = resolveVerifiedProjectIdentity(request.headers, projectId)
      if (!identity) {
        return {
          authenticated: false,
          mode: 'secured',
          securedMode: true,
          permissions: [],
        }
      }
      return {
        authenticated: true,
        mode: identity.mode,
        securedMode: identity.securedMode,
        permissions: identity.permissions,
        ...(identity.localSimulatePermissions !== undefined
          ? { localSimulatePermissions: identity.localSimulatePermissions }
          : {}),
      }
    },
    getSnapshot: () => ({
      schema: 'kb.registry/1',
      rev: 1,
      generatedAt: new Date().toISOString(),
      partial: false,
      stale: false,
      manifests: entries,
      plugins: entries.map((e) => ({
        id: e.pluginId,
        version: e.manifest.version,
        root: e.pluginRoot,
        source: e.source,
      })),
      diagnostics: [],
    }),
    validateManifest: () => ({ valid: true, errors: [] }),
  })

  const backend = {
    async execute(req) {
      const caller = req.descriptor?.caller
      if (!caller) {
        return {
          ok: false,
          executionTimeMs: 1,
          error: createErrorEnvelope('KB_AUTH_REQUIRED', {
            correlationId: req.descriptor?.requestId ?? 'missing',
            message: 'Missing caller descriptor at backend boundary',
          }),
        }
      }

      if (req.handlerRef === 'ping') {
        return {
          ok: true,
          executionTimeMs: 1,
          data: {
            pluginId: DEMO_PLAIN_ID,
            projectId: req.descriptor.projectId ?? projectId,
            caller,
          },
        }
      }

      if (req.handlerRef === 'publish') {
        const body = req.input?.body && typeof req.input.body === 'object' ? req.input.body : {}
        const force = body.force === true
        if (force && !permissionSetAllows(caller.permissions, `plugin:${RELEASE_PRO_ID}:force-push`)) {
          return {
            ok: false,
            executionTimeMs: 1,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              correlationId: req.descriptor.requestId,
              details: { permission: `plugin:${RELEASE_PRO_ID}:force-push` },
            }),
          }
        }
        return {
          ok: true,
          executionTimeMs: 1,
          data: {
            published: true,
            force,
            projectId: req.descriptor.projectId ?? projectId,
            caller,
          },
        }
      }

      if (req.handlerRef === 'force-publish') {
        return {
          ok: true,
          executionTimeMs: 1,
          data: {
            published: true,
            force: true,
            projectId: req.descriptor.projectId ?? projectId,
            caller,
          },
        }
      }

      return {
        ok: false,
        executionTimeMs: 1,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          correlationId: req.descriptor.requestId,
          message: `Unknown handler: ${req.handlerRef}`,
        }),
      }
    },
  }

  for (const entry of entries) {
    await mountRoutes(app, entry.manifest, {
      backend,
      pluginRoot: entry.pluginRoot,
      workspaceRoot,
      basePath: `/api/v1/plugins/${entry.pluginId}`,
      internalSecret: INTERNAL_SECRET,
      resolveIdentity: (req) => resolveVerifiedProjectIdentity(req.headers, projectId),
    })
  }

  // Minimal Studio shell background endpoints (not authorization-bearing).
  app.get('/api/v1/events/registry', (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    reply.raw.write(': connected\n\n')
    const keepAlive = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(': ping\n\n')
    }, 15_000)
    request.raw.on('close', () => clearInterval(keepAlive))
    reply.hijack()
  })

  app.get('/api/v1/observability/notifications', async () => ({
    ok: true,
    data: { items: [], unreadCount: 0 },
  }))

  await app.listen({ host: '127.0.0.1', port: 0 })
  const addr = app.server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return { app, port, entries, close: () => app.close() }
}

function createIdpHttpsServer(tlsCreds) {
  const oidcCodes = new Map()
  const state = {
    samlNextClaimsOverride: null,
  }

  const server = https.createServer(tlsCreds, async (req, res) => {
    const parsed = new URL(req.url || '/', 'https://idp.example.test')
    const pathname = parsed.pathname

    if (pathname === '/__idp/issue-saml' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const assertionId = body.assertionId || `asrt-${randomUUID()}`
      const claims = {
        assertionId,
        issuer: body.issuer ?? SAML_ISSUER,
        audience: body.audience ?? SAML_AUDIENCE,
        inResponseTo: body.inResponseTo ?? body.relayState ?? '',
        expiresAt: body.expiresAt ?? Date.now() + 300_000,
        externalId: body.externalId ?? 'sso-alice-ext',
        email: body.email ?? 'sso-alice@corp.test',
        emailVerified: body.emailVerified ?? true,
        displayName: body.displayName ?? 'SSO Alice',
        ...(body.groups !== undefined ? { groups: body.groups } : {}),
        ...(body.groupsComplete !== undefined ? { groupsComplete: body.groupsComplete } : {}),
      }
      const token = body.tamperSignature
        ? `${signSamlAssertion(claims)}x`
        : signSamlAssertion(claims)
      return sendJson(res, 200, { samlResponse: token, assertionId, claims })
    }

    if (pathname === '/__idp/set-saml-override' && req.method === 'POST') {
      state.samlNextClaimsOverride = await readJsonBody(req)
      return sendJson(res, 200, { ok: true })
    }

    if (pathname === '/oidc/authorize' && req.method === 'GET') {
      const txState = parsed.searchParams.get('state') || ''
      const redirectUri = parsed.searchParams.get('redirect_uri') || ''
      const html = `<!doctype html><html><body>
        <form id="idp-login" method="POST" action="/oidc/authorize">
          <input type="hidden" name="state" value="${escapeHtml(txState)}" />
          <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
          <input id="idp-email" name="email" type="email" value="sso-alice@corp.test" />
          <input id="idp-external-id" name="externalId" type="text" value="sso-alice-ext" />
          <input id="idp-verified" name="emailVerified" type="text" value="true" />
          <input id="idp-groups" name="groups" type="text" value="" />
          <button id="idp-submit" type="submit">Continue</button>
        </form>
      </body></html>`
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(html)
    }

    if (pathname === '/oidc/authorize' && req.method === 'POST') {
      const form = new URLSearchParams((await readRawBody(req)).toString('utf8'))
      const txState = form.get('state') || ''
      const redirectUri = form.get('redirect_uri') || ''
      const code = `oidc-${randomUUID()}`
      const rawGroups = (form.get('groups') || '').trim()
      oidcCodes.set(code, {
        externalId: form.get('externalId') || 'sso-alice-ext',
        email: form.get('email') || 'sso-alice@corp.test',
        emailVerified: form.get('emailVerified') !== 'false',
        groups: rawGroups ? rawGroups.split(',').map((g) => g.trim()).filter(Boolean) : [],
        groupsComplete: true,
      })
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      target.searchParams.set('state', txState)
      res.writeHead(302, { Location: target.toString() })
      return res.end()
    }

    if (pathname === '/partner/authorize' && req.method === 'GET') {
      const txState = parsed.searchParams.get('state') || ''
      const redirectUri = parsed.searchParams.get('redirect_uri') || ''
      const html = `<!doctype html><html><body>
        <form id="partner-login" method="POST" action="/partner/authorize">
          <input type="hidden" name="state" value="${escapeHtml(txState)}" />
          <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
          <input id="partner-email" name="email" type="email" value="${escapeHtml(VICTIM_EMAIL)}" />
          <input id="partner-external-id" name="externalId" type="text" value="ext-999" />
          <input id="partner-verified" name="emailVerified" type="text" value="false" />
          <button id="partner-submit" type="submit">Continue</button>
        </form>
      </body></html>`
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(html)
    }

    if (pathname === '/partner/authorize' && req.method === 'POST') {
      const form = new URLSearchParams((await readRawBody(req)).toString('utf8'))
      const txState = form.get('state') || ''
      const redirectUri = form.get('redirect_uri') || ''
      const code = `partner-${randomUUID()}`
      oidcCodes.set(code, {
        externalId: form.get('externalId') || 'ext-999',
        email: form.get('email') || VICTIM_EMAIL,
        emailVerified: form.get('emailVerified') === 'true',
      })
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      target.searchParams.set('state', txState)
      res.writeHead(302, { Location: target.toString() })
      return res.end()
    }

    if (pathname === '/saml/sso' && req.method === 'GET') {
      const relayState = parsed.searchParams.get('RelayState') || ''
      const acsUrl =
        parsed.searchParams.get('redirect_uri') || 'https://acme.kblabs.test/api/auth/oauth/corp-sso/callback'
      const override = state.samlNextClaimsOverride
      state.samlNextClaimsOverride = null
      const claims = {
        assertionId: override?.assertionId ?? `asrt-${randomUUID()}`,
        issuer: override?.issuer ?? SAML_ISSUER,
        audience: override?.audience ?? SAML_AUDIENCE,
        inResponseTo: override?.inResponseTo ?? relayState,
        expiresAt: override?.expiresAt ?? Date.now() + 300_000,
        externalId: override?.externalId ?? 'sso-alice-ext',
        email: override?.email ?? 'sso-alice@corp.test',
        emailVerified: override?.emailVerified ?? true,
        displayName: override?.displayName ?? 'SSO Alice',
        ...(override?.groups !== undefined ? { groups: override.groups } : {}),
        ...(override?.groupsComplete !== undefined ? { groupsComplete: override.groupsComplete } : {}),
      }
      const samlResponse = signSamlAssertion(claims)
      const html = `<!doctype html><html><body>
        <h1>Cross-Site SAML IdP</h1>
        <form id="idp-saml-form" method="POST" action="${escapeHtml(acsUrl)}">
          <input type="hidden" name="RelayState" value="${escapeHtml(relayState)}" />
          <input type="hidden" name="SAMLResponse" value="${escapeHtml(samlResponse)}" />
          <button id="idp-saml-submit" type="submit">Post SAML Assertion</button>
        </form>
      </body></html>`
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(html)
    }

    return sendJson(res, 404, { error: 'Not found', pathname })
  })

  return { server, oidcCodes }
}

function createTlsReverseProxy(tlsCreds, targetPort, options = {}) {
  const server = https.createServer(tlsCreds, async (req, res) => {
    const rawUrl = req.url || '/'
    if (options.waitBeforeForward) {
      await options.waitBeforeForward(rawUrl, req.headers)
    }
    if (options.getDelayMs) {
      const delayMs = options.getDelayMs(rawUrl, req.headers)
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }

    const headers = { ...req.headers }
    headers['x-forwarded-proto'] = 'https'
    if (options.injectHeaders) {
      const extra = options.injectHeaders(req)
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined || v === null) {
            delete headers[k]
          } else {
            headers[k] = v
          }
        }
      }
    }

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: rawUrl,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'proxy_error', message: String(err) })
      } else {
        res.end()
      }
    })

    req.pipe(proxyReq)
  })

  return server
}

async function seedProjects(kbHome, tempRoot) {
  const registry = createProjectRegistry({ root: kbHome })
  const alphaDir = path.join(tempRoot, 'proj-alpha')
  const betaDir = path.join(tempRoot, 'proj-beta')
  const secretDir = path.join(tempRoot, 'proj-secret')
  for (const dir of [alphaDir, betaDir, secretDir]) {
    mkdirSync(path.join(dir, '.kb'), { recursive: true })
  }
  const alpha = await registry.add(alphaDir, { name: 'project-alpha' })
  const beta = await registry.add(betaDir, { name: 'project-beta' })
  const secret = await registry.add(secretDir, { name: 'project-secret' })
  return {
    registry,
    projectAlphaId: alpha.project.id,
    projectBetaId: beta.project.id,
    projectSecretId: secret.project.id,
  }
}

function writePlatformConfig(platformRoot, mode, gatewayPort, projectRestPort) {
  mkdirSync(path.join(platformRoot, '.kb'), { recursive: true })
  const config = {
    platform: {
      deployment: { topology: 'local' },
    },
    gateway: {
      port: gatewayPort,
      bindHost: '127.0.0.1',
      access: { mode },
      tenants: { pattern: '{tenant}.kblabs.test' },
      studio: {
        enabled: true,
        dir: STUDIO_DIST_DIR,
        apiBaseUrl: '/api/v1',
      },
      upstreams: {},
      auth: {
        cookieSecure: mode === 'secured',
        bootstrap: { tenantId: TENANT_ID },
        trustedProxyCidrs: ['127.0.0.1/32', '::1/128'],
        provisioning: {
          mode: 'invite-only',
          allowVerifiedEmailLinking: false,
        },
        rateLimit: {
          loginPerIpPerMinute: 200,
          loginPerEmailPerMinute: 200,
        },
      },
    },
  }
  writeFileSync(path.join(platformRoot, '.kb/kb.config.json'), JSON.stringify(config, null, 2))
  return config
}

async function main() {
  if (!existsSync(path.join(STUDIO_DIST_DIR, 'index.html'))) {
    throw new Error(`Built Studio bundle not found at ${STUDIO_DIST_DIR}`)
  }

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'kb-adr0062-e2e-'))
  const certDir = path.join(tempRoot, 'certs')
  const securedPlatformRoot = path.join(tempRoot, 'secured-root')
  const localPlatformRoot = path.join(tempRoot, 'local-root')
  const kbHome = path.join(tempRoot, 'kb-home')
  mkdirSync(certDir, { recursive: true })
  mkdirSync(kbHome, { recursive: true })

  process.env.GATEWAY_JWT_SECRET = JWT_SECRET
  process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET
  process.env.GATEWAY_TRUST_PROXY = 'loopback'

  const tlsCreds = generateTlsCert(certDir)
  const { registry, projectAlphaId, projectBetaId, projectSecretId } = await seedProjects(kbHome, tempRoot)

  const alphaDir = path.join(tempRoot, 'proj-alpha')
  const betaDir = path.join(tempRoot, 'proj-beta')
  const secretDir = path.join(tempRoot, 'proj-secret')
  const projectRestServers = [
    await createProjectRestServer(tempRoot, 'alpha', projectAlphaId, alphaDir),
    await createProjectRestServer(tempRoot, 'beta', projectBetaId, betaDir),
    await createProjectRestServer(tempRoot, 'secret', projectSecretId, secretDir),
  ]
  const restPortByProjectId = new Map([
    [projectAlphaId, projectRestServers[0].port],
    [projectBetaId, projectRestServers[1].port],
    [projectSecretId, projectRestServers[2].port],
  ])
  const projectRestPort = projectRestServers[0].port
  let localUserAuth = null

  const { server: idpServer, oidcCodes } = createIdpHttpsServer(tlsCreds)
  const idpHttpsPort = await listenServer(idpServer)

  const securedGwHttpPort = await findFreePort()
  const localGwHttpPort = await findFreePort()

  const securedConfig = writePlatformConfig(securedPlatformRoot, 'secured', securedGwHttpPort, projectRestPort)
  const localConfig = writePlatformConfig(localPlatformRoot, 'local', localGwHttpPort, projectRestPort)

  // Runtime state controlled by the E2E control server (NO Playwright mocking!)
  const runnerState = {
    proxyInjectEnabled: true,
    proxyUser: 'proxy-alice-ext',
    proxyEmail: 'proxy-alice@corp.test',
    corpProxyUpstreamLogoutUrl: undefined,
    permissionDelayByProject: new Map(),
    permissionGate: {
      projectId: null,
      heldCount: 0,
      releasedCount: 0,
      waiters: [],
    },
    ssoProviderOffline: false,
  }

  function releasePermissionGateWaiters() {
    const waiters = runnerState.permissionGate.waiters.splice(0)
    for (const resolve of waiters) {
      resolve()
    }
  }

  const projectServices = [
    {
      serviceId: 'rest',
      rewritePrefix: '/api/v1',
      healthCheck: '/api/v1/health',
    },
  ]
  const resolveRestService = async (projectId, serviceId) => {
    if (serviceId !== 'rest') return undefined
    const port = restPortByProjectId.get(projectId)
    if (!port) return undefined
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      release() {},
    }
  }
  const projectServiceTransport = { resolveProjectService: resolveRestService }
  const localProjectServiceTransport = { resolveProjectService: resolveRestService }

  const securedBundle = createPlatformBundle()
  const localBundle = createPlatformBundle()
  let securedUserAuth = null
  const seededUsers = {}

  const securedStop = await startGateway(
    {
      platform: securedBundle.platform,
      platformRoot: securedPlatformRoot,
      projectRoot: securedPlatformRoot,
      port: securedGwHttpPort,
      logger: securedBundle.logger,
      runtime: createMinimalRuntime(securedConfig, projectRestServers[0].entries),
    },
    {
      configScope: 'platform',
      projectServices,
      projectServiceTransport,
      documentDatabase: securedBundle.docs,
      hostRoutes: async (app) => {
        await app.register(
          createProjectsRoutes({
            registry,
            manager: {
              status: () => ({ limit: 4, active: 0, runtimes: [] }),
              startProject: async () => undefined,
              restartProject: async () => undefined,
            },
            getRbac: () =>
              securedUserAuth
                ? {
                    pdp: securedUserAuth.pdp,
                    docs: securedUserAuth.docs,
                    users: securedUserAuth.users,
                    roles: securedUserAuth.roles,
                    roleBindings: securedUserAuth.roleBindings,
                    projectMemberships: securedUserAuth.projectMemberships,
                    automationGrants: securedUserAuth.automationGrants,
                    rbacPluginCatalog: securedUserAuth.rbacPluginCatalog,
                    policyRevisions: securedUserAuth.policyRevisions,
                    securityAudit: securedUserAuth.securityAudit,
                    bootstrapTenantId: TENANT_ID,
                  }
                : undefined,
          }),
        )
      },
      onUserAuthReady(userAuth) {
        securedUserAuth = userAuth
      },
    },
  )

  if (!securedUserAuth) {
    throw new Error('Secured Gateway did not invoke onUserAuthReady')
  }

  // Seed roles, plugin catalog, providers, instances, and users into the REAL secured Gateway!
  {
    const {
      users,
      roles,
      roleBindings,
      projectMemberships,
      rbacPluginCatalog,
      authProviderInstances,
      userIdentities,
      providerDeps,
      setProviders,
      policyRevisions,
    } = securedUserAuth

    await roles.ensureBuiltInRoles(TENANT_ID)
    await rbacPluginCatalog.syncInstalledPlugins(TENANT_ID, [
      {
        pluginId: DEMO_PLAIN_ID,
        title: 'Demo Plain',
        version: '1.0.0',
        rbacPermissions: [],
      },
      {
        pluginId: RELEASE_PRO_ID,
        title: 'Release Pro',
        version: '1.0.0',
        rbacPermissions: [
          { id: 'approve-prod', title: 'Approve Production', defaultGrant: 'none' },
          { id: 'force-push', title: 'Force Push', defaultGrant: 'none' },
        ],
      },
    ])

    await projectMemberships.setProjectVisibility(TENANT_ID, projectAlphaId, 'organization', 'bootstrap')
    await projectMemberships.setProjectVisibility(TENANT_ID, projectBetaId, 'organization', 'bootstrap')
    await projectMemberships.setProjectVisibility(TENANT_ID, projectSecretId, 'private', 'bootstrap')

    // Custom project roles for S-401/S-402/S-403
    await roles.createRole({
      tenantId: TENANT_ID,
      slug: 'restricted-dev',
      title: 'Restricted Developer',
      scope: 'project',
      permissions: ['projects:read', 'workflows:read', 'workflows:write', `plugin:${RELEASE_PRO_ID}:access`],
      createdBy: 'bootstrap',
    })
    await roles.createRole({
      tenantId: TENANT_ID,
      slug: 'tech-lead',
      title: 'Tech Lead',
      scope: 'project',
      permissions: [
        'projects:read',
        'projects:write',
        'workflows:read',
        'workflows:write',
        `plugin:${RELEASE_PRO_ID}:access`,
        `plugin:${RELEASE_PRO_ID}:approve-prod`,
        `plugin:${RELEASE_PRO_ID}:force-push`,
      ],
      createdBy: 'bootstrap',
    })
    await roles.createRole({
      tenantId: TENANT_ID,
      slug: 'release-duty',
      title: 'Release Duty',
      scope: 'project',
      permissions: ['projects:read', 'workflows:write'],
      createdBy: 'bootstrap',
    })
    // Ensure standard developer role has plugin access to demo-plain & release-pro on alpha
    const devRole = await roles.getRole(TENANT_ID, BUILTIN_ROLE_IDS.DEVELOPER)
    if (devRole) {
      await roles.updateRole(TENANT_ID, devRole.roleId, {
        permissions: Array.from(
          new Set([
            ...devRole.permissions,
            'projects:read',
            `plugin:${DEMO_PLAIN_ID}:access`,
            `plugin:${RELEASE_PRO_ID}:access`,
          ]),
        ),
        updatedBy: 'bootstrap',
      })
    }

    const restrictedDevRole = await roles.getRole(TENANT_ID, 'restricted-dev')
    const techLeadRole = await roles.getRole(TENANT_ID, 'tech-lead')
    const releaseDutyRole = await roles.getRole(TENANT_ID, 'release-duty')

    // Register real auth adapters (corp-ldap, corp-oidc, corp-sso, partner-oidc, corp-proxy)
    const emailPasswordProvider = createEmailPasswordProvider({
      users: providerDeps.users,
      credentials: providerDeps.credentials,
      tenantId: TENANT_ID,
      bcryptCost: 4,
    })

    const corpLdapAdapter = {
      id: 'corp-ldap',
      kind: 'credentials',
      label: 'Corporate LDAP',
      fields: [
        { name: 'username', label: 'Username', type: 'text', required: true, secret: false, maxLength: 64 },
        { name: 'password', label: 'Password', type: 'password', required: true, secret: true, maxLength: 64 },
        { name: 'otp', label: 'One-time code', type: 'otp', required: false, secret: true, maxLength: 12 },
      ],
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      authenticate: async (input) => {
        const creds = input?.credentials ?? {}
        if (
          creds.username === LDAP_USERNAME &&
          creds.password === LDAP_PASSWORD &&
          (!creds.otp || creds.otp === LDAP_OTP)
        ) {
          return {
            ok: true,
            identity: {
              externalId: 'ldap-ivanov',
              username: LDAP_USERNAME,
              email: 'ivanov@corp.test',
              emailVerified: true,
              displayName: 'Ivan Ivanov',
            },
          }
        }
        return { ok: false, reason: 'invalid' }
      },
    }

    const corpOidcAdapter = {
      id: 'corp-oidc',
      label: 'Corporate OIDC',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async ({ state, redirectUri }) => {
            const url = new URL('https://idp.example.test/oidc/authorize')
            url.searchParams.set('state', state)
            url.searchParams.set('redirect_uri', redirectUri)
            return { redirectUrl: url.toString(), expectedCallbackMethod: 'GET' }
          },
          authenticateCallback: async (payload) => {
            const code = payload.query?.code
            const record = typeof code === 'string' ? oidcCodes.get(code) : null
            if (!record) return { ok: false, reason: 'invalid' }
            oidcCodes.delete(code)
            return { ok: true, identity: record }
          },
        },
      },
    }

    const partnerOidcAdapter = {
      id: 'partner-oidc',
      label: 'Partner OIDC',
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'GET',
          startAuthorization: async ({ state, redirectUri }) => {
            const url = new URL('https://idp.example.test/partner/authorize')
            url.searchParams.set('state', state)
            url.searchParams.set('redirect_uri', redirectUri)
            return { redirectUrl: url.toString(), expectedCallbackMethod: 'GET' }
          },
          authenticateCallback: async (payload) => {
            const code = payload.query?.code
            const record = typeof code === 'string' ? oidcCodes.get(code) : null
            if (!record) return { ok: false, reason: 'invalid' }
            oidcCodes.delete(code)
            return { ok: true, identity: record }
          },
        },
      },
    }

    const corpSsoAdapter = {
      id: 'corp-sso',
      label: 'Corporate SAML',
      getOperationalState: async () => ({
        state: runnerState.ssoProviderOffline ? 'unavailable' : 'operational',
        checkedAt: Date.now(),
      }),
      flows: {
        redirect: {
          expectedCallbackMethod: 'POST',
          startAuthorization: async ({ state, redirectUri }) => {
            const url = new URL('https://idp.example.test/saml/sso')
            url.searchParams.set('RelayState', state)
            url.searchParams.set('redirect_uri', redirectUri)
            return { redirectUrl: url.toString(), expectedCallbackMethod: 'POST' }
          },
          authenticateCallback: async (payload) => {
            if (runnerState.ssoProviderOffline) {
              return { ok: false, reason: 'unavailable' }
            }
            const verified = verifySamlAssertion(payload.form?.SAMLResponse)
            if (!verified.ok) return { ok: false, reason: 'invalid' }
            const claims = verified.claims
            if (claims.issuer !== SAML_ISSUER) return { ok: false, reason: 'invalid_issuer' }
            if (claims.audience !== SAML_AUDIENCE) return { ok: false, reason: 'invalid_audience' }
            if (typeof claims.expiresAt !== 'number' || claims.expiresAt <= Date.now()) {
              return { ok: false, reason: 'expired' }
            }
            if (claims.inResponseTo !== payload.state) {
              return { ok: false, reason: 'invalid_in_response_to' }
            }
            const fresh = await providerDeps.replayGuard.consumeOnce(
              `${payload.tenantId ?? TENANT_ID}:corp-sso`,
              String(claims.assertionId),
              claims.expiresAt,
            )
            if (!fresh) return { ok: false, reason: 'replayed' }
            return {
              ok: true,
              identity: {
                externalId: String(claims.externalId),
                email: String(claims.email),
                emailVerified: Boolean(claims.emailVerified),
                displayName: claims.displayName ? String(claims.displayName) : undefined,
                ...(Array.isArray(claims.groups) ? { groups: claims.groups } : {}),
                ...(typeof claims.groupsComplete === 'boolean'
                  ? { groupsComplete: claims.groupsComplete }
                  : {}),
              },
            }
          },
        },
      },
    }

    const corpProxyAdapter = {
      id: 'corp-proxy',
      kind: 'request',
      label: 'Corporate Proxy SSO',
      identityHeaderNames: ['x-auth-request-user', 'x-auth-request-email'],
      get upstreamLogoutUrl() {
        return runnerState.corpProxyUpstreamLogoutUrl
      },
      getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
      authenticateRequest: async (req) => {
        const uid = req.headers['x-auth-request-user']
        const email = req.headers['x-auth-request-email']
        if (typeof uid !== 'string' || !uid) return { ok: false, reason: 'invalid' }
        return {
          ok: true,
          identity: {
            externalId: uid,
            ...(typeof email === 'string' ? { email, emailVerified: true } : {}),
          },
        }
      },
    }

    const registryObj = new ProviderRegistry()
    registryObj.register(emailPasswordProvider)
    registryObj.register(corpLdapAdapter)
    registryObj.register(corpOidcAdapter)
    registryObj.register(partnerOidcAdapter)
    registryObj.register(corpSsoAdapter)
    registryObj.register(corpProxyAdapter)
    setProviders(registryObj)

    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-ldap',
      adapterPackageId: '@corp/ldap',
      issuerOrDirectoryId: 'ldaps://ldap.corp.test',
      actorId: 'bootstrap',
    })
    const oidcInst = await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-oidc',
      adapterPackageId: '@corp/oidc',
      issuerOrDirectoryId: 'https://idp.example.test/oidc',
      actorId: 'bootstrap',
    })
    const ssoInst = await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-sso',
      adapterPackageId: '@corp/saml',
      issuerOrDirectoryId: SAML_ISSUER,
      actorId: 'bootstrap',
    })
    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'partner-oidc',
      adapterPackageId: '@partner/oidc',
      issuerOrDirectoryId: 'https://idp.example.test/partner',
      actorId: 'bootstrap',
    })
    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: 'corp-proxy',
      adapterPackageId: '@corp/proxy',
      issuerOrDirectoryId: 'https://proxy.corp.test',
      actorId: 'bootstrap',
    })

    // Hash helper using the real credentials store via createUserAuthService / password policy
    const { createPasswordHash } = await import('../../services/gateway/auth/dist/index.js').catch(() => ({}))
    const setLocalPassword = async (userId, password) => {
      if (typeof createPasswordHash === 'function') {
        await providerDeps.credentials.setCredential({
          userId,
          providerId: 'email-password',
          hash: await createPasswordHash(password, 4),
        })
      } else {
        // Fallback: use bcryptjs resolved from gateway/auth
        const { createRequire } = await import('node:module')
        const req = createRequire(path.join(REPO_ROOT, 'services/gateway/auth/package.json'))
        const bcrypt = req('bcryptjs')
        await providerDeps.credentials.setCredential({
          userId,
          providerId: 'email-password',
          hash: await bcrypt.hash(password, 4),
        })
      }
    }

    const createLocalUser = async ({ userId, email, password, username, displayName, isOwner = false, orgRoleId }) => {
      const user = await users.create({
        userId,
        tenantId: TENANT_ID,
        email,
        username,
        displayName,
        status: 'active',
        isOwner,
        bootstrapManaged: isOwner,
      })
      if (password) {
        await setLocalPassword(user.userId, password)
      }
      if (orgRoleId) {
        await roleBindings.addBinding({
          tenantId: TENANT_ID,
          scopeType: 'organization',
          userId: user.userId,
          roleId: orgRoleId,
          originType: 'manual',
          originRef: 'bootstrap',
          grantedBy: 'system',
        })
      }
      return user
    }

    const owner = await createLocalUser({
      userId: 'usr-owner',
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      displayName: 'Root Owner',
      isOwner: true,
      orgRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    })
    const victim = await createLocalUser({
      userId: 'usr-victim',
      email: VICTIM_EMAIL,
      password: VICTIM_PASSWORD,
      displayName: 'Victim User',
      orgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    })
    const alice = await createLocalUser({
      userId: 'usr-alice',
      email: ALICE_EMAIL,
      password: ALICE_PASSWORD,
      displayName: 'Dev Alice',
      orgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    })
    const dana = await createLocalUser({
      userId: 'usr-dana',
      email: DANA_EMAIL,
      password: DANA_PASSWORD,
      displayName: 'Lead Dana',
      orgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    })
    const bob = await createLocalUser({
      userId: 'usr-bob',
      email: BOB_EMAIL,
      password: BOB_PASSWORD,
      displayName: 'Contractor Bob',
      orgRoleId: BUILTIN_ROLE_IDS.GUEST,
    })
    const ldapUser = await createLocalUser({
      userId: 'usr-ldap-ivanov',
      email: 'ivanov@corp.test',
      username: LDAP_USERNAME,
      displayName: 'Ivan Ivanov',
      orgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    })
    const ssoAlice = await createLocalUser({
      userId: 'usr-sso-alice',
      email: 'sso-alice@corp.test',
      displayName: 'SSO Alice',
      orgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    })
    const proxyAlice = await createLocalUser({
      userId: 'usr-proxy-alice',
      email: 'proxy-alice@corp.test',
      displayName: 'Proxy Alice',
      orgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    })

    // External identity links
    const ldapInst = await authProviderInstances.getByProviderId(TENANT_ID, 'corp-ldap')
    const proxyInst = await authProviderInstances.getByProviderId(TENANT_ID, 'corp-proxy')
    await userIdentities.create({
      tenantId: TENANT_ID,
      userId: ldapUser.userId,
      providerNamespaceId: ldapInst.providerNamespaceId,
      providerId: 'corp-ldap',
      externalId: 'ldap-ivanov',
      externalEmail: 'ivanov@corp.test',
      externalUsername: LDAP_USERNAME,
    })
    await userIdentities.create({
      tenantId: TENANT_ID,
      userId: ssoAlice.userId,
      providerNamespaceId: ssoInst.providerNamespaceId,
      providerId: 'corp-sso',
      externalId: 'sso-alice-ext',
      externalEmail: 'sso-alice@corp.test',
    })
    await userIdentities.create({
      tenantId: TENANT_ID,
      userId: ssoAlice.userId,
      providerNamespaceId: oidcInst.providerNamespaceId,
      providerId: 'corp-oidc',
      externalId: 'sso-alice-ext',
      externalEmail: 'sso-alice@corp.test',
    })
    await userIdentities.create({
      tenantId: TENANT_ID,
      userId: proxyAlice.userId,
      providerNamespaceId: proxyInst.providerNamespaceId,
      providerId: 'corp-proxy',
      externalId: 'proxy-alice-ext',
      externalEmail: 'proxy-alice@corp.test',
    })

    // Manual release-duty role for ssoAlice on project-alpha (preserved across IdP group sync in S-399.5)
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: projectAlphaId,
      userId: ssoAlice.userId,
      roleId: releaseDutyRole.roleId,
      originType: 'manual',
      originRef: 'bootstrap',
      grantedBy: 'system',
    })

    // Dev Alice: developer on project-alpha (demo-plain enabled), restricted-dev on project-beta (demo-plain hidden)
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: projectAlphaId,
      userId: alice.userId,
      mode: 'explicit',
      roleIds: [BUILTIN_ROLE_IDS.DEVELOPER],
      blockIdpSync: false,
      updatedBy: 'bootstrap',
    })
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: projectAlphaId,
      userId: alice.userId,
      roleId: BUILTIN_ROLE_IDS.DEVELOPER,
      originType: 'manual',
      originRef: 'bootstrap',
      grantedBy: 'system',
    })
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: projectBetaId,
      userId: alice.userId,
      mode: 'explicit',
      roleIds: [restrictedDevRole.roleId],
      blockIdpSync: false,
      updatedBy: 'bootstrap',
    })
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: projectBetaId,
      userId: alice.userId,
      roleId: restrictedDevRole.roleId,
      originType: 'manual',
      originRef: 'bootstrap',
      grantedBy: 'system',
    })

    // Lead Dana: tech-lead on project-alpha (release-pro + approve-prod + force-push), developer on project-beta
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: projectAlphaId,
      userId: dana.userId,
      mode: 'explicit',
      roleIds: [techLeadRole.roleId],
      blockIdpSync: false,
      updatedBy: 'bootstrap',
    })
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: projectAlphaId,
      userId: dana.userId,
      roleId: techLeadRole.roleId,
      originType: 'manual',
      originRef: 'bootstrap',
      grantedBy: 'system',
    })
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: projectBetaId,
      userId: dana.userId,
      mode: 'explicit',
      roleIds: [BUILTIN_ROLE_IDS.DEVELOPER],
      blockIdpSync: false,
      updatedBy: 'bootstrap',
    })
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: projectBetaId,
      userId: dana.userId,
      roleId: BUILTIN_ROLE_IDS.DEVELOPER,
      originType: 'manual',
      originRef: 'bootstrap',
      grantedBy: 'system',
    })

    await policyRevisions.bumpRevision(TENANT_ID, { reason: 'bootstrap' })

    seededUsers.owner = owner.userId
    seededUsers.victim = victim.userId
    seededUsers.alice = alice.userId
    seededUsers.dana = dana.userId
    seededUsers.bob = bob.userId
    seededUsers.ldapUser = ldapUser.userId
    seededUsers.ssoAlice = ssoAlice.userId
    seededUsers.proxyAlice = proxyAlice.userId
    seededUsers.ssoNamespaceId = ssoInst.providerNamespaceId
  }

  // Boot REAL local-mode Gateway for S-403.5
  const localStop = await startGateway(
    {
      platform: localBundle.platform,
      platformRoot: localPlatformRoot,
      projectRoot: localPlatformRoot,
      port: localGwHttpPort,
      logger: localBundle.logger,
      runtime: createMinimalRuntime(localConfig, projectRestServers[0].entries),
    },
    {
      configScope: 'platform',
      projectServices,
      projectServiceTransport: localProjectServiceTransport,
      hostRoutes: async (app) => {
        await app.register(
          createProjectsRoutes({
            registry,
            manager: {
              status: () => ({ limit: 4, active: 0, runtimes: [] }),
              startProject: async () => undefined,
              restartProject: async () => undefined,
            },
          }),
        )
      },
      onUserAuthReady(userAuth) {
        localUserAuth = userAuth
      },
    },
  )

  // Real HTTPS TLS reverse proxies
  const gwHttpsProxy = createTlsReverseProxy(tlsCreds, securedGwHttpPort, {
    async waitBeforeForward(rawUrl) {
      if (!rawUrl.includes('/auth/permissions')) return
      const gateProjectId = runnerState.permissionGate.projectId
      if (!gateProjectId) return
      const u = new URL(rawUrl, 'https://acme.kblabs.test')
      const pid = u.searchParams.get('projectId')
      if (pid !== gateProjectId) return
      runnerState.permissionGate.heldCount += 1
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          const idx = runnerState.permissionGate.waiters.indexOf(done)
          if (idx >= 0) runnerState.permissionGate.waiters.splice(idx, 1)
          done()
        }, 6_000)
        function done() {
          clearTimeout(timer)
          runnerState.permissionGate.releasedCount += 1
          resolve()
        }
        runnerState.permissionGate.waiters.push(done)
      })
    },
    getDelayMs(rawUrl) {
      if (!rawUrl.includes('/auth/permissions')) return 0
      const u = new URL(rawUrl, 'https://acme.kblabs.test')
      const pid = u.searchParams.get('projectId')
      return (pid && runnerState.permissionDelayByProject.get(pid)) || 0
    },
  })
  const gwHttpsPort = await listenServer(gwHttpsProxy)

  const proxyHttpsProxy = createTlsReverseProxy(tlsCreds, securedGwHttpPort, {
    injectHeaders() {
      if (!runnerState.proxyInjectEnabled) {
        return { 'x-auth-request-user': undefined, 'x-auth-request-email': undefined }
      }
      return {
        'x-auth-request-user': runnerState.proxyUser,
        'x-auth-request-email': runnerState.proxyEmail,
      }
    },
  })
  const proxyHttpsPort = await listenServer(proxyHttpsProxy)

  const localHttpsProxy = createTlsReverseProxy(tlsCreds, localGwHttpPort)
  const localHttpsPort = await listenServer(localHttpsProxy)

  // Control HTTP server (loopback only, strictly for E2E orchestration)
  const controlServer = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = parsed.pathname

    try {
      if (pathname === '/proxy' && req.method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body.enabled === 'boolean') runnerState.proxyInjectEnabled = body.enabled
        if (typeof body.user === 'string') runnerState.proxyUser = body.user
        if (typeof body.email === 'string') runnerState.proxyEmail = body.email
        if ('upstreamLogoutUrl' in body) {
          runnerState.corpProxyUpstreamLogoutUrl = body.upstreamLogoutUrl ?? undefined
        }
        return sendJson(res, 200, { ok: true, state: { ...runnerState, permissionDelayByProject: undefined } })
      }

      if (pathname === '/permission-delay' && req.method === 'POST') {
        const body = await readJsonBody(req)
        if (body.clear) {
          runnerState.permissionDelayByProject.clear()
        } else if (body.projectId && typeof body.delayMs === 'number') {
          if (body.delayMs <= 0) runnerState.permissionDelayByProject.delete(body.projectId)
          else runnerState.permissionDelayByProject.set(body.projectId, body.delayMs)
        }
        return sendJson(res, 200, {
          ok: true,
          delays: Object.fromEntries(runnerState.permissionDelayByProject.entries()),
        })
      }

      if (pathname === '/permission-gate' && req.method === 'GET') {
        return sendJson(res, 200, {
          projectId: runnerState.permissionGate.projectId,
          heldCount: runnerState.permissionGate.heldCount,
          releasedCount: runnerState.permissionGate.releasedCount,
          pendingCount: runnerState.permissionGate.waiters.length,
        })
      }

      if (pathname === '/permission-gate' && req.method === 'POST') {
        const body = await readJsonBody(req)
        if (body.clear) {
          runnerState.permissionGate.projectId = null
          releasePermissionGateWaiters()
        } else if (body.release) {
          if (!body.keepArmed) runnerState.permissionGate.projectId = null
          releasePermissionGateWaiters()
        } else if (typeof body.projectId === 'string') {
          releasePermissionGateWaiters()
          runnerState.permissionGate.projectId = body.projectId
          runnerState.permissionGate.heldCount = 0
          runnerState.permissionGate.releasedCount = 0
        }
        return sendJson(res, 200, {
          ok: true,
          projectId: runnerState.permissionGate.projectId,
          heldCount: runnerState.permissionGate.heldCount,
          releasedCount: runnerState.permissionGate.releasedCount,
          pendingCount: runnerState.permissionGate.waiters.length,
        })
      }

      if (pathname === '/local-simulate-permissions' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const perms = Array.isArray(body.permissions) ? body.permissions : null
        await localUserAuth.projectMemberships.updateTenantSettings(TENANT_ID, {
          localSimulatePermissions: perms,
        })
        return sendJson(res, 200, { ok: true, permissions: perms })
      }

      if (pathname === '/recover/issue' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}))
        runnerState.ssoProviderOffline = body.ssoOffline === true
        const result = await recoverOwner({
          platformRoot: securedPlatformRoot,
          tenantId: TENANT_ID,
          docs: securedUserAuth.docs,
          users: securedUserAuth.users,
          roles: securedUserAuth.roles,
          roleBindings: securedUserAuth.roleBindings,
          sessions: securedUserAuth.sessions,
          apiTokens: securedUserAuth.apiTokens,
          recoveryTokens: securedUserAuth.recoveryTokens,
          policyRevisions: securedUserAuth.policyRevisions,
          audit: securedUserAuth.securityAudit,
          skipActiveServiceCheck: true,
        })
        return sendJson(res, 200, {
          ok: true,
          recoveryFilePath: result.recoveryFilePath,
          ownerUserId: result.ownerUserId,
        })
      }

      if (pathname === '/sso-offline' && req.method === 'POST') {
        const body = await readJsonBody(req)
        runnerState.ssoProviderOffline = Boolean(body.offline)
        return sendJson(res, 200, { ok: true, offline: runnerState.ssoProviderOffline })
      }

      if (pathname === '/identities' && req.method === 'GET') {
        const userId = parsed.searchParams.get('userId') || ''
        const rows = await securedUserAuth.userIdentities.listByUser(TENANT_ID, userId)
        return sendJson(res, 200, { identities: rows })
      }

      if (pathname === '/role-bindings' && req.method === 'GET') {
        const userId = parsed.searchParams.get('userId') || ''
        const projectId = parsed.searchParams.get('projectId') || undefined
        const rows = await securedUserAuth.roleBindings.listBindingsForUser(TENANT_ID, userId, {
          ...(projectId ? { projectId } : {}),
        })
        return sendJson(res, 200, { bindings: rows })
      }

      if (pathname === '/meta' && req.method === 'GET') {
        return sendJson(res, 200, {
          tenantId: TENANT_ID,
          projectAlphaId,
          projectBetaId,
          projectSecretId,
          securedPlatformRoot,
          users: seededUsers,
        })
      }

      return sendJson(res, 404, { error: 'not_found' })
    } catch (err) {
      return sendJson(res, 500, { error: 'control_error', message: String(err?.stack ?? err) })
    }
  })
  const controlPort = await listenServer(controlServer)

  const env = {
    ...process.env,
    ADR0062_GW_HTTPS_PORT: String(gwHttpsPort),
    ADR0062_PROXY_HTTPS_PORT: String(proxyHttpsPort),
    ADR0062_LOCAL_HTTPS_PORT: String(localHttpsPort),
    ADR0062_IDP_HTTPS_PORT: String(idpHttpsPort),
    ADR0062_GATEWAY_URL: 'https://acme.kblabs.test',
    ADR0062_OTHER_TENANT_URL: 'https://other.kblabs.test',
    ADR0062_PROXY_URL: 'https://acme.kblabs.test:8443',
    ADR0062_LOCAL_URL: 'https://local.kblabs.test',
    ADR0062_IDP_URL: 'https://idp.example.test',
    ADR0062_CONTROL_URL: `http://127.0.0.1:${controlPort}`,
    ADR0062_PLATFORM_ROOT: securedPlatformRoot,
    ADR0062_TENANT_ID: TENANT_ID,
    ADR0062_PROJECT_ALPHA_ID: projectAlphaId,
    ADR0062_PROJECT_BETA_ID: projectBetaId,
    ADR0062_PROJECT_SECRET_ID: projectSecretId,
    ADR0062_OWNER_EMAIL: OWNER_EMAIL,
    ADR0062_OWNER_PASSWORD: OWNER_PASSWORD,
    ADR0062_VICTIM_EMAIL: VICTIM_EMAIL,
    ADR0062_ALICE_EMAIL: ALICE_EMAIL,
    ADR0062_ALICE_PASSWORD: ALICE_PASSWORD,
    ADR0062_DANA_EMAIL: DANA_EMAIL,
    ADR0062_DANA_PASSWORD: DANA_PASSWORD,
    ADR0062_BOB_EMAIL: BOB_EMAIL,
    ADR0062_BOB_PASSWORD: BOB_PASSWORD,
    ADR0062_LDAP_USERNAME: LDAP_USERNAME,
    ADR0062_LDAP_PASSWORD: LDAP_PASSWORD,
    ADR0062_LDAP_OTP: LDAP_OTP,
    ADR0062_SSO_NAMESPACE_ID: seededUsers.ssoNamespaceId,
  }

  let exitCode = 1
  try {
    const pwArgs = ['playwright', 'test', '-c', path.join(__dirname, 'playwright.adr0062.config.ts'), ...process.argv.slice(2)]
    exitCode = await new Promise((resolve) => {
      const child = spawn('npx', pwArgs, {
        cwd: __dirname,
        env,
        stdio: 'inherit',
      })
      child.on('exit', (code) => resolve(code ?? 1))
    })
  } finally {
    await Promise.allSettled([
      closeServer(controlServer),
      closeServer(gwHttpsProxy),
      closeServer(proxyHttpsProxy),
      closeServer(localHttpsProxy),
      closeServer(idpServer),
      ...projectRestServers.map((s) => s.close()),
      securedStop(),
      localStop(),
    ])
    rmSync(tempRoot, { recursive: true, force: true })
  }

  process.exit(exitCode)
}

main().catch((err) => {
  console.error('[run-adr0062-live] Fatal:', err)
  process.exit(1)
})

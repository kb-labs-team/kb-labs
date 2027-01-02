/**
 * Tests for the user-auth Fastify middleware (ADR-0020, Phase 1.16).
 *
 * Reads the `kb_access` cookie, verifies the user JWT, enforces CD-1
 * (User.status active on every request) and the cross-tenant guard
 * (payload.tenantId === tenantResolver(Host)), and attaches a
 * user-flavoured AuthContext to the request.
 *
 * No cookie → the middleware does NOT short-circuit; downstream
 * (Bearer-based machine auth) gets a chance.
 *
 * Cookie present but bad → 401 (don't fall through, otherwise a
 * tampered cookie could silently bypass into Bearer auth).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import {
  UsersStore,
  MembershipsStore,
  SessionsStore,
  ApiTokensStore,
  createPolicyPDP,
  RolesStore,
  RoleBindingsStore,
  ProjectMembershipsStore,
  PolicyRevisionsStore,
  createTenantResolver,
  signUserAccessToken,
  signAccessToken,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { createUserAuthMiddleware } from '../user-auth-middleware.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from '../user-cookies.js';

const HOUR = 60 * 60 * 1000;
const jwtConfig: JwtConfig = { secret: 'test-secret-at-least-32-chars-long!!' };

let app!: FastifyInstance;
let users!: UsersStore;
let memberships!: MembershipsStore;
let sessions!: SessionsStore;
let apiTokens!: ApiTokensStore;
let policyRevisions!: PolicyRevisionsStore;

beforeEach(async () => {
  const docs = createInMemoryDocumentDatabase();
  users = new UsersStore(docs);
  memberships = new MembershipsStore(docs);
  sessions = new SessionsStore(docs, { refreshTtlMs: HOUR, graceWindowMs: 5_000 });
  apiTokens = new ApiTokensStore(docs);
  policyRevisions = new PolicyRevisionsStore(docs);
  await policyRevisions.initializeForNewTenant('kblabs-cloud');

  app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  app.addHook('onRequest', createUserAuthMiddleware({
    users,
    sessions,
    apiTokens,
    pdp: createPolicyPDP({
      users,
      roles: new RolesStore(docs),
      roleBindings: new RoleBindingsStore(docs),
      projectMemberships: new ProjectMembershipsStore(docs),
      policyRevisions,
      legacyMemberships: memberships,
      apiTokens,
    }),
    tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
    jwtConfig,
  }));

  app.post('/echo', async (req) => ({ source: req.authContext?.source }));
  app.get('/echo', async (req) => ({
    auth: req.userAuthContext ?? null,
    source: req.authContext?.source,
    tokenId: req.authContext?.tokenId,
    namespaceId: req.authContext?.namespaceId,
    permissions: req.authContext?.permissions,
  }));

  await app.ready();
});

const seedUserAndToken = async (
  opts: {
    userId: string;
    tenantId: string;
    status: 'active' | 'pending' | 'disabled';
    surface?: 'browser' | 'cli' | 'recovery';
    email?: string;
  } = {
    userId: 'u1', tenantId: 'kblabs-cloud', status: 'active',
  },
) => {
  await policyRevisions.initializeForNewTenant(opts.tenantId);
  await users.create({
    userId: opts.userId,
    tenantId: opts.tenantId,
    email: opts.email ?? 'a@x.com',
    status: opts.status,
  });
  await memberships.addMembership({ userId: opts.userId, tenantId: opts.tenantId, groupId: 'tenant-member' });
  const sess = await sessions.createSession({
    userId: opts.userId,
    tenantId: opts.tenantId,
    ...(opts.surface ? { surface: opts.surface } : {}),
    deviceCtx: {},
  });
  const { token, jti } = await signUserAccessToken({
    userId: opts.userId,
    tenantId: opts.tenantId,
    familyId: sess.familyId,
    ttlSec: 900,
    ...(opts.surface ? { surface: opts.surface } : {}),
  }, jwtConfig);
  return { token, familyId: sess.familyId, jti };
};

describe('no cookie present', () => {
  it('does not set authContext; downstream is free to authenticate by Bearer', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().auth).toBeNull();
  });
});

describe('happy path', () => {
  it('sets authContext to a user with userId, tokenId, tenantId, familyId', async () => {
    const { token, familyId, jti } = await seedUserAndToken();
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().tokenId).toBe(jti);
    expect(r.json().auth).toMatchObject({
      type: 'user',
      source: 'cookie',
      userId: 'u1',
      tenantId: 'kblabs-cloud',
      familyId,
    });
    expect(r.json().namespaceId).toBe('kblabs-cloud');
    expect(r.json().permissions).toContain('projects:read');
  });
});

describe('revoked session families', () => {
  // case: S-203.20
  it('rejects an access token immediately after its family is revoked', async () => {
    const { token, familyId } = await seedUserAndToken();
    await sessions.revokeFamily(familyId);
    const response = await app.inject({
      method: 'GET', url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'KB_AUTH_SESSION_REVOKED', details: { gatewayUrl: 'http://kblabs-cloud.kblabs.ru', reason: 'revoked' } } });
  });
});

describe('bad cookie', () => {
  it('returns 401 for a malformed JWT (does NOT fall through)', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', cookie: `${COOKIE_ACCESS}=not-a-jwt` },
    });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: 'http://kblabs-cloud.kblabs.ru', reason: 'invalid' } } });
  });

  it('returns 401 for a JWT signed with a different secret', async () => {
    const { token: foreign } = await signUserAccessToken(
      { userId: 'u1', tenantId: 'kblabs-cloud', familyId: 'f', ttlSec: 900 },
      { secret: 'other-secret-32-chars-or-more-now-pls' },
    );
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', cookie: `${COOKIE_ACCESS}=${foreign}` },
    });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: 'http://kblabs-cloud.kblabs.ru', reason: 'invalid' } } });
  });
});

describe('CD-1: middleware checks User.status on every request', () => {
  it('rejects a request from a disabled user even if access token is still valid', async () => {
    const { token } = await seedUserAndToken();
    await users.setStatus('u1', 'disabled');
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: { code: 'KB_AUTH_USER_INACTIVE', details: { gatewayUrl: 'http://kblabs-cloud.kblabs.ru', reason: 'inactive' } } });
  });

  it('rejects when the user no longer exists', async () => {
    const { token } = await seedUserAndToken();
    await users.delete('u1');
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    expect(r.statusCode).toBe(401);
  });
});

describe('cross-tenant guard', () => {
  it('rejects a cookie issued for tenant A presented on tenant B subdomain', async () => {
    const { token } = await seedUserAndToken({ userId: 'u1', tenantId: 'kblabs-cloud', status: 'active' });
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'other-tenant.kblabs.ru', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    expect(r.statusCode).toBe(401);
  });

  // When the host resolves to null (reserved subdomain, localhost, raw IP, etc.)
  // the guard cannot enforce tenant isolation and lets the request through.
  // In production, SameSite=Strict + no Domain= prevents cookies from reaching
  // non-tenant hosts in the first place. This case covers E2E / dev environments
  // where the gateway runs on localhost:4000 with no tenant subdomain.
  it('allows request when host resolves to null (reserved subdomain / localhost)', async () => {
    const { token } = await seedUserAndToken();
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'api.kblabs.ru', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    // null resolution → guard does not fire → request reaches the handler
    expect(r.statusCode).toBe(200);
  });

  it('allows request from localhost (E2E / dev — no subdomain routing)', async () => {
    const { token } = await seedUserAndToken();
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'localhost:4000', cookie: `${COOKIE_ACCESS}=${token}` },
    });
    expect(r.statusCode).toBe(200);
  });
});

describe('Bearer user token (CLI session — no cookie involved)', () => {
  it('a valid user access token via Authorization: Bearer sets authContext identically to the cookie path', async () => {
    const { token, familyId, jti } = await seedUserAndToken();
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().tokenId).toBe(jti);
    expect(r.json().auth).toMatchObject({
      type: 'user',
      userId: 'u1',
      tenantId: 'kblabs-cloud',
      familyId,
    });
  });

  it('an invalid Bearer value falls through silently (no cookie present → not a hard 401)', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', authorization: 'Bearer not-a-jwt' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().auth).toBeNull();
  });

  it('a machine-shaped Bearer token (type !== "user") falls through instead of being misidentified as a user token', async () => {
    const { token: machineToken } = await signAccessToken(
      { hostId: 'host_1', namespaceId: 'ns_1', tier: 'free', type: 'machine_access', permissions: ['host:connect'] },
      jwtConfig,
    );
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', authorization: `Bearer ${machineToken}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().auth).toBeNull();
  });

  it('a cookie takes precedence over a simultaneously-present Bearer token', async () => {
    const { token: cookieToken, familyId } = await seedUserAndToken({ userId: 'u1', tenantId: 'kblabs-cloud', status: 'active' });
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: {
        host: 'kblabs-cloud.kblabs.ru',
        cookie: `${COOKIE_ACCESS}=${cookieToken}`,
        authorization: 'Bearer not-a-jwt',
      },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().auth).toMatchObject({ type: 'user', userId: 'u1', familyId });
  });

  it('CD-1 still applies over the Bearer path: a disabled user is rejected', async () => {
    const { token } = await seedUserAndToken();
    await users.setStatus('u1', 'disabled');
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'kblabs-cloud.kblabs.ru', authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(401);
  });

  it('cross-tenant guard still applies over the Bearer path', async () => {
    const { token } = await seedUserAndToken({ userId: 'u1', tenantId: 'kblabs-cloud', status: 'active' });
    const r = await app.inject({
      method: 'GET',
      url: '/echo',
      headers: { host: 'other-tenant.kblabs.ru', authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(401);
  });
});

void sessions; // silences "declared but unused" if a future refactor drops a reference
void memberships;

// case: S-369.10
it('marks a verified cookie session and leaves bearer sessions shared', async () => {
  const browser = await seedUserAndToken({ userId: 'u1', tenantId: 'kblabs-cloud', status: 'active', surface: 'browser', email: 'browser@x.com' });
  const cli = await seedUserAndToken({ userId: 'u2', tenantId: 'kblabs-cloud', status: 'active', surface: 'cli', email: 'cli@x.com' });
  const cookie = await app.inject({ method: 'GET', url: '/echo', headers: { cookie: `${COOKIE_ACCESS}=${browser.token}` } });
  const bearer = await app.inject({ method: 'GET', url: '/echo', headers: { authorization: `Bearer ${cli.token}` } });
  expect(cookie.json().source).toBe('browser-session');
  expect(bearer.json().source).toBe('cli-session');
});

// case: S-369.10
it('fails closed with 403 on cookie mutations missing or failing CSRF, Origin, or Sec-Fetch-Site checks', async () => {
  const { token } = await seedUserAndToken({ userId: 'u1', tenantId: 'kblabs-cloud', status: 'active', surface: 'browser' });
  const cookie = `${COOKIE_ACCESS}=${token}; ${COOKIE_CSRF}=csrf-token`;
  const missing = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', cookie, 'sec-fetch-site': 'same-origin' },
  });
  const mismatched = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', cookie, 'sec-fetch-site': 'same-origin', 'x-csrf-token': 'wrong-token' },
  });
  const foreignOrigin = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', origin: 'https://evil.example', cookie, 'x-csrf-token': 'csrf-token' },
  });
  const crossSite = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', cookie, 'sec-fetch-site': 'cross-site', 'x-csrf-token': 'csrf-token' },
  });
  const apiClientWithoutOrigin = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', cookie, 'x-csrf-token': 'csrf-token' },
  });
  const valid = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', cookie, 'sec-fetch-site': 'same-origin', 'x-csrf-token': 'csrf-token' },
  });

  for (const rejected of [missing, mismatched, foreignOrigin, crossSite]) {
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json()).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN', details: { permission: 'csrf' } },
    });
  }
  expect(apiClientWithoutOrigin.statusCode).toBe(200);
  expect(apiClientWithoutOrigin.json().source).toBeUndefined();
  expect(valid.statusCode).toBe(200);
  expect(valid.json().source).toBe('browser-session');
});

// case: S-369.10
it('rejects a CLI JWT presented as a cookie on POST without valid CSRF with 403', async () => {
  const { token } = await seedUserAndToken({ userId: 'u-cli-cookie', tenantId: 'kblabs-cloud', status: 'active', surface: 'cli', email: 'cli-cookie@x.com' });
  const cookie = `${COOKIE_ACCESS}=${token}; ${COOKIE_CSRF}=csrf-token`;
  const missing = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', cookie, 'sec-fetch-site': 'same-origin' },
  });
  expect(missing.statusCode).toBe(403);
  expect(missing.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_AUTH_FORBIDDEN', details: { permission: 'csrf' } },
  });
});

// case: S-369.10
it('uses x-forwarded-proto https when verifying Origin on cookie mutations behind TLS proxy', async () => {
  const { token } = await seedUserAndToken({ userId: 'u-proxy-csrf', tenantId: 'kblabs-cloud', status: 'active', surface: 'browser', email: 'proxy-csrf@x.com' });
  const cookie = `${COOKIE_ACCESS}=${token}; ${COOKIE_CSRF}=csrf-token`;
  const matching = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: {
      host: 'kblabs-cloud.kblabs.ru',
      cookie,
      'x-forwarded-proto': 'https',
      origin: 'https://kblabs-cloud.kblabs.ru',
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': 'csrf-token',
    },
  });
  const downgraded = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: {
      host: 'kblabs-cloud.kblabs.ru',
      cookie,
      'x-forwarded-proto': 'https',
      origin: 'http://kblabs-cloud.kblabs.ru',
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': 'csrf-token',
    },
  });
  const foreign = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: {
      host: 'kblabs-cloud.kblabs.ru',
      cookie,
      'x-forwarded-proto': 'https',
      origin: 'https://evil.example',
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': 'csrf-token',
    },
  });

  expect(matching.statusCode).toBe(200);
  expect(matching.json().source).toBe('browser-session');
  for (const rejected of [downgraded, foreign]) {
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json()).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN', details: { permission: 'csrf' } },
    });
  }
});

// case: S-103.6
it('marks personal API token requests with source api-token on authContext', async () => {
  await users.create({
    userId: 'u-pat',
    tenantId: 'kblabs-cloud',
    email: 'pat@x.com',
    status: 'active',
  });
  await memberships.addMembership({ userId: 'u-pat', tenantId: 'kblabs-cloud', groupId: 'tenant-member' });
  const created = await apiTokens.create({
    userId: 'u-pat',
    tenantId: 'kblabs-cloud',
    name: 'agent-token',
    ttlMs: HOUR,
  });

  const response = await app.inject({
    method: 'GET',
    url: '/echo',
    headers: { host: 'kblabs-cloud.kblabs.ru', authorization: `Bearer ${created.token}` },
  });

  expect(response.statusCode).toBe(200);
  expect(response.json().source).toBe('api-token');
  expect(response.json().tokenId).toBe(created.record.tokenId);
  expect(response.json().auth).toMatchObject({
    type: 'user',
    source: 'api-token',
    userId: 'u-pat',
    tenantId: 'kblabs-cloud',
    familyId: created.record.tokenId,
  });
});

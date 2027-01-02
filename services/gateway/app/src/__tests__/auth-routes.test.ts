/**
 * Integration tests for auth routes (CC4 — Auth Flow).
 * Spins up a real Fastify instance with mocked AuthService.
 *
 * Covers:
 *   POST /auth/register  — requires MACHINE_REGISTER permission (admin-only)
 *   POST /auth/token     — happy path, bad creds (401), bad body (400)
 *   POST /auth/refresh   — happy path, expired token (401), bad body (400)
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { signAccessToken, type JwtConfig } from '@kb-labs/gateway-auth';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createAuthMiddleware } from '../auth/middleware.js';
import { registerAuthRoutes } from '../auth/routes.js';
import { registerGatewayUxErrorResponses } from '../ux-boundary.js';

// ── Minimal stub cache (no pre-seeded static tokens) ─────────────────────────

function makeCache() {
  return new InMemoryCache();
}

// ── JWT-based admin token ─────────────────────────────────────────────────────

const testJwtConfig: JwtConfig = { secret: 'test-secret' };

/** Signs a machine JWT with the given permissions using the test JWT secret. */
async function makeMachineJwt(permissions: string[]): Promise<string> {
  const { token } = await signAccessToken(
    { hostId: 'test-admin-host', namespaceId: 'test-ns', tier: 'free', type: 'machine_access', permissions },
    testJwtConfig,
  );
  return token;
}

let adminToken: string;

/** Returns the Authorization header for the JWT-based admin machine token. */
function adminAuthHeader(): Record<string, string> {
  return { Authorization: `Bearer ${adminToken}` };
}

// ── Mocked AuthService ────────────────────────────────────────────────────────

function makeAuthService() {
  return {
    register: vi.fn(),
    issueTokens: vi.fn(),
    refreshTokens: vi.fn(),
    verify: vi.fn(),
  };
}

let app: FastifyInstance;
let authService: ReturnType<typeof makeAuthService>;

beforeAll(async () => {
  // Mint a real JWT with MACHINE_REGISTER permission — no static token needed.
  adminToken = await makeMachineJwt([PERMISSIONS.MACHINE_REGISTER]);

  authService = makeAuthService();
  app = Fastify({ logger: false });
  registerGatewayUxErrorResponses(app);

  const cache = makeCache();
  app.addHook('onRequest', createAuthMiddleware(cache, testJwtConfig));

  // We inject the mocked authService via cast — same interface
  registerAuthRoutes(app, authService as never);

  await app.ready();
});

afterAll(async () => {
  await app.close();
});

// ── POST /auth/register ───────────────────────────────────────────────────────
// This endpoint now requires MACHINE_REGISTER permission (admin-only, ADR-0020).
// Anonymous callers get 401 from the auth middleware; authenticated callers
// without the permission get 403 from the handler.

describe('POST /auth/register', () => {
  it('denies an authenticated machine without machine:register before registration', async () => {
    authService.register.mockClear();
    const token = await makeMachineJwt([]);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'Unauthorized Agent' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: 'KB_AUTH_FORBIDDEN',
      message: 'Permission denied: machine:register',
		details: { permission: 'machine:register' },
    } });
    expect(authService.register).not.toHaveBeenCalled();
  });

  it('returns 200 with clientId, clientSecret, hostId, namespaceId on success (admin Bearer)', async () => {
    authService.register.mockResolvedValue({
      clientId: 'client-abc',
      clientSecret: 'secret-xyz',
      hostId: 'host-001',
      namespaceId: 'ns_server_generated',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: adminAuthHeader(),
      payload: { name: 'My Agent' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { clientId: string; clientSecret: string; hostId: string; namespaceId: string };
    expect(body.clientId).toBe('client-abc');
    expect(body.clientSecret).toBe('secret-xyz');
    expect(body.hostId).toBe('host-001');
    expect(body.namespaceId).toBe('ns_server_generated');
    expect(authService.register).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My Agent' }),
    );
    expect(authService.register).toHaveBeenCalledTimes(1);
    expect(authService.register.mock.calls[0]).toHaveLength(1);
  });

  it('rejects client-supplied namespaceId (must not be passed to authService)', async () => {
    authService.register.mockResolvedValue({
      clientId: 'c', clientSecret: 's', hostId: 'h', namespaceId: 'ns_generated',
    });

    await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: adminAuthHeader(),
      payload: { name: 'Agent', namespaceId: 'victim-tenant' },
    });

    // namespaceId supplied by client must NOT reach the service; unscoped machine registrations omit override so store generates ns_<random>.
    expect(authService.register).toHaveBeenCalledWith(
      expect.not.objectContaining({ namespaceId: 'victim-tenant' }),
    );
    expect(authService.register.mock.calls[0]).toHaveLength(1);
  });

  it('binds project-bound host registration to caller namespaceId and ignores client-supplied namespaceId', async () => {
    authService.register.mockResolvedValue({
      clientId: 'c-host', clientSecret: 's-host', hostId: 'h-host', namespaceId: 'test-ns',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: adminAuthHeader(),
      payload: { name: 'My Host', projectId: 'prj_1', namespaceId: 'victim-tenant' },
    });

    expect(res.statusCode).toBe(200);
    expect(authService.register).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My Host', projectId: 'prj_1', projectIds: ['prj_1'] }),
      { namespaceId: 'test-ns' },
    );
  });

  it('binds project-bound host registration from human userAuthContext to user tenantId', async () => {
    const routeApp = Fastify({ logger: false });
    registerGatewayUxErrorResponses(routeApp);
    const routeAuthService = {
      register: vi.fn().mockResolvedValue({
        clientId: 'c-user-host', clientSecret: 's-user-host', hostId: 'h-user-host', namespaceId: 'tenant-vasya',
      }),
    };
    routeApp.addHook('onRequest', async (request) => {
      request.userAuthContext = {
        userId: 'user-vasya',
        tenantId: 'tenant-vasya',
        source: 'cookie',
      } as never;
    });
    registerAuthRoutes(routeApp, routeAuthService as never, {
      userRefreshFn: vi.fn().mockResolvedValue(false),
      userLogoutFn: vi.fn().mockResolvedValue(undefined),
      pdp: { check: vi.fn().mockResolvedValue({ allow: true }) } as never,
    });
    await routeApp.ready();

    const res = await routeApp.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { name: 'Vasya Host', projectId: 'prj_alpha', namespaceId: 'victim-tenant' },
    });

    expect(res.statusCode).toBe(200);
    expect(routeAuthService.register).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Vasya Host', projectId: 'prj_alpha', projectIds: ['prj_alpha'] }),
      { namespaceId: 'tenant-vasya' },
    );
    await routeApp.close();
  });

  it('returns 400 when name is missing (authenticated admin)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: adminAuthHeader(),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', correlationId: expect.any(String) } });
  });

  it('returns 400 when body is empty (authenticated admin)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: adminAuthHeader(),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('forwards capabilities array to authService', async () => {
    authService.register.mockResolvedValue({
      clientId: 'c-2',
      clientSecret: 's-2',
      hostId: 'h-2',
      namespaceId: 'ns_generated',
    });

    await app.inject({
      method: 'POST',
      url: '/auth/register',
      headers: adminAuthHeader(),
      payload: { name: 'Cap Agent', capabilities: ['read', 'write'] },
    });

    expect(authService.register).toHaveBeenLastCalledWith(
      expect.objectContaining({ capabilities: ['read', 'write'] }),
    );
    expect(authService.register.mock.lastCall).toHaveLength(1);
  });

  // case: S-104.6
  it('refuses anonymous machine registration at the global auth gate', async () => {
    authService.register.mockClear();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { name: 'x' },
      // No Authorization header — the global auth gate rejects before route dispatch.
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ ok: false, error: createErrorEnvelope('KB_AUTH_REQUIRED', {
      details: { gatewayUrl: 'http://localhost:80' },
    }) });
    expect(res.json().error.correlationId).toEqual(expect.any(String));
    expect(authService.register).not.toHaveBeenCalled();
  });

  // case: S-104.6
  it('refuses an anonymous human signup body before machine request validation', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { name: 'new-member', email: 'new-member@example.test', password: 'HumanPass123!' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ ok: false, error: createErrorEnvelope('KB_AUTH_REQUIRED', {
      details: { gatewayUrl: 'http://localhost:80' },
    }) });
  });
});

// ── POST /auth/token ──────────────────────────────────────────────────────────

describe('POST /auth/token', () => {
  it('returns 200 with token pair on valid credentials', async () => {
    authService.issueTokens.mockResolvedValue({
      accessToken: 'access.jwt.token',
      refreshToken: 'refresh.jwt.token',
      expiresIn: 3600,
      tokenType: 'Bearer',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: { clientId: 'client-abc', clientSecret: 'secret-xyz' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { accessToken: string; tokenType: string };
    expect(body.accessToken).toBe('access.jwt.token');
    expect(body.tokenType).toBe('Bearer');
    expect(authService.issueTokens).toHaveBeenCalledWith('client-abc', 'secret-xyz');
  });

  it('returns 401 when credentials are invalid (issueTokens returns null)', async () => {
    authService.issueTokens.mockResolvedValue(null);

    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: { clientId: 'bad', clientSecret: 'wrong' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ ok: false, error: {
      code: 'KB_AUTH_INVALID_CREDENTIALS', message: 'The credentials are invalid.',
    } });
  });

  it('returns 400 when clientId is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: { clientSecret: 'xyz' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when clientSecret is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: { clientId: 'abc' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when body is empty', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });
});

// ── POST /auth/refresh ────────────────────────────────────────────────────────

describe('POST /auth/refresh', () => {
  it('returns 200 with new token pair on valid refresh token', async () => {
    authService.refreshTokens.mockResolvedValue({
      ok: true,
      payload: {
      accessToken: 'new.access.token',
      refreshToken: 'new.refresh.token',
      expiresIn: 3600,
      tokenType: 'Bearer',
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: 'valid.refresh.token' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { accessToken: string; refreshToken: string };
    expect(body.accessToken).toBe('new.access.token');
    expect(body.refreshToken).toBe('new.refresh.token');
    expect(authService.refreshTokens).toHaveBeenCalledWith('valid.refresh.token');
  });

  // case: S-203.20
  it('returns 401 with the catalogued expired-token code', async () => {
    authService.refreshTokens.mockResolvedValue({ ok: false, reason: 'expired' });

    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: 'expired.or.invalid' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_TOKEN_EXPIRED', details: { gatewayUrl: 'http://localhost:80', reason: 'expired' } } });
  });

  it('returns 400 when refreshToken field is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when body contains wrong field', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { token: 'wrong-field-name' },
    });
    expect(res.statusCode).toBe(400);
  });
});

// ── Auth middleware: public routes skip auth check ────────────────────────────
// /auth/token and /auth/refresh are public (no Bearer needed to exchange credentials).

describe('Auth middleware — public routes', () => {
  it('/auth/token is accessible without Authorization header', async () => {
    authService.issueTokens.mockResolvedValue(null);

    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: { clientId: 'x', clientSecret: 'y' },
      // No Authorization header — should not be blocked by middleware
    });

    // 401 from the handler (bad credentials) — not from middleware
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_INVALID_CREDENTIALS' } });
  });
});

describe('POST /auth/logout/cli token-kind routing', () => {
  it.each([
    { kind: { kind: 'machine', hostId: 'host-1' }, revokeMachine: true, revokeUser: false },
    { kind: { kind: 'user', userId: 'user-1', tenantId: 'tenant-1', familyId: 'family-1' }, revokeMachine: false, revokeUser: true },
  ])('revokes only the verified $kind.kind token kind', async ({ kind, revokeMachine, revokeUser }) => {
    const routeApp = Fastify({ logger: false });
    registerGatewayUxErrorResponses(routeApp);
    const routeAuthService = {
      classifyRefreshToken: vi.fn().mockResolvedValue({ ok: true, payload: kind }),
      revokeRefreshToken: vi.fn().mockResolvedValue(true),
    };
    const userLogoutFn = vi.fn().mockResolvedValue(undefined);
    registerAuthRoutes(routeApp, routeAuthService as never, {
      userRefreshFn: vi.fn().mockResolvedValue(false),
      userLogoutFn,
      pdp: {} as never,
    });
    await routeApp.ready();

    const response = await routeApp.inject({
      method: 'POST', url: '/auth/logout/cli', payload: { refreshToken: 'verified-refresh-token' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(routeAuthService.classifyRefreshToken).toHaveBeenCalledWith('verified-refresh-token');
    expect(routeAuthService.revokeRefreshToken).toHaveBeenCalledTimes(revokeMachine ? 1 : 0);
    expect(userLogoutFn).toHaveBeenCalledTimes(revokeUser ? 1 : 0);
    await routeApp.close();
  });

  it('does not route an unrecognized refresh token to either revoker', async () => {
    const routeApp = Fastify({ logger: false });
    registerGatewayUxErrorResponses(routeApp);
    const routeAuthService = {
      classifyRefreshToken: vi.fn().mockResolvedValue({ ok: false, reason: 'invalid' }),
      revokeRefreshToken: vi.fn(),
    };
    const userLogoutFn = vi.fn();
    registerAuthRoutes(routeApp, routeAuthService as never, {
      userRefreshFn: vi.fn().mockResolvedValue(false), userLogoutFn, pdp: {} as never,
    });
    await routeApp.ready();
    const response = await routeApp.inject({
      method: 'POST', url: '/auth/logout/cli', payload: { refreshToken: 'unrecognized-token' },
    });
    expect(response.statusCode).toBe(200);
    expect(routeAuthService.revokeRefreshToken).not.toHaveBeenCalled();
    expect(userLogoutFn).not.toHaveBeenCalled();
    await routeApp.close();
  });
});

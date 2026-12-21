/**
 * @module @kb-labs/gateway-app/auth/user-routes
 *
 * HTTP route registrar for the user-auth flow (ADR-0020, Phase 1.16).
 *
 * Endpoints registered here:
 *   GET   /auth/me            (user cookie or machine Bearer)
 *   GET   /auth/providers
 *   POST  /auth/login
 *   POST  /auth/login/cli     (CLI-only: returns tokens in body, never sets cookies)
 *   POST  /auth/refresh/cli   (CLI-only: body refreshToken, returns tokens in body)
 *   POST  /auth/logout
 *   GET   /auth/permissions
 *   POST  /auth/activate
 *   POST  /auth/password/change
 *   GET   /auth/sessions
 *   POST  /auth/sessions/revoke-all   (before /:fam/revoke to avoid param capture)
 *   POST  /auth/sessions/:fam/revoke
 *   POST  /auth/invites
 *   POST  /auth/invites/:id/revoke
 *   GET   /auth/invites
 *   GET   /auth/users
 *   POST  /auth/users/:id/disable
 *   POST  /auth/users/:id/enable
 *
 * NOTE: POST /auth/refresh is NOT registered here. Instead,
 * createUserRefreshFn() returns a handler that registerAuthRoutes() wires
 * as its `userExt.userRefreshFn` option — avoiding duplicate route registration.
 *
 * Security invariants:
 *   - All state-mutating cookie-auth endpoints validate CSRF (double-submit).
 *   - Admin endpoints check PDP via PERMISSIONS enum (CD-7).
 *   - /auth/me never returns role/group fields.
 *   - /auth/login/cli and /auth/refresh/cli exist ONLY so a non-browser
 *     client (the CLI) can obtain a Bearer-usable user token — they must
 *     NEVER call setSessionCookies(). Mixing the two response shapes on one
 *     route was deliberately avoided (see /auth/login/cli below) so "does
 *     this route ever put a token in a JSON body" stays a static, greppable
 *     question instead of depending on request shape.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  validateDatabaseGrants,
  type ManifestForGrantValidation,
  type PermissionSpec,
} from '@kb-labs/plugin-runtime';
import type {
  UsersStore,
  SessionsStore,
  ApiTokensStore,
  PlatformAppsStore,
  PlatformAppPermissions,
  InvitesStore,
  MembershipsStore,
  ProviderRegistry,
  IPolicyDecisionPoint,
  JwtConfig,
  SessionResult,
  RateLimiter,
  TenantResolver,
  OAuthStateStore,
} from '@kb-labs/gateway-auth';
import { isValidProjectId } from '@kb-labs/gateway-auth';
import type { PlatformAuditStore } from '@kb-labs/core-platform';
import { registerOAuthRoutes } from './oauth-routes.js';
import { sendAuthError } from './error-response.js';
import { authRejectionEnvelope, gatewayRequestUrl } from './tokens.js';
import { AuthError, verifyCsrfToken } from '@kb-labs/gateway-auth';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import type { UserAuthContext } from './user-auth-middleware.js';
import {
  setSessionCookies,
  clearSessionCookies,
  COOKIE_ACCESS,
  COOKIE_REFRESH,
  COOKIE_CSRF,
  type CookieOptions,
} from './user-cookies.js';

export type { UserAuthContext };

const tenantMutationTails = new Map<string, Promise<void>>();

async function withTenantMutationLock<T>(tenantId: string, mutation: () => Promise<T>): Promise<T> {
  const previous = tenantMutationTails.get(tenantId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  tenantMutationTails.set(tenantId, queued);
  await previous;
  try {
    return await mutation();
  } finally {
    release();
    if (tenantMutationTails.get(tenantId) === queued) {
      tenantMutationTails.delete(tenantId);
    }
  }
}

// ── Service interface (matches createUserAuthService return type) ──────────────

/**
 * Minimal interface for the UserAuthService used by user-routes.
 *
 * Mirrors the actual return type of createUserAuthService from gateway-auth.
 * login() takes (input: LoginInput, tenantId, deviceCtx) — three separate args.
 * refresh() / logout() take the full refresh JWT string (service verifies internally).
 * activate() takes { activationToken, password, deviceCtx }.
 */
export interface UserAuthServiceForRoutes {
  login(
    input: { providerId: string; input: unknown },
    tenantId: string,
    deviceCtx: { ip?: string; userAgent?: string },
  ): Promise<SessionResult>;
  refresh(refreshToken: string): Promise<SessionResult>;
  logout(refreshToken: string): Promise<void>;
  changePassword(input: {
    userId: string;
    currentFamilyId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<void>;
  activate(input: {
    activationToken: string;
    password: string;
    deviceCtx: { ip?: string; userAgent?: string };
  }): Promise<SessionResult>;
  issuePasswordReset(input: { userId: string; tenantId: string; createdBy: string; ttlMs: number }): Promise<{ resetId: string; token: string; expiresAt: number }>;
  completePasswordReset(input: { token: string; newPassword: string }): Promise<void>;
}

export interface UserAuthRouteDeps {
  userAuthService: UserAuthServiceForRoutes;
  users: UsersStore;
  memberships: MembershipsStore;
  sessions: SessionsStore;
  apiTokens: ApiTokensStore;
  platformApps?: PlatformAppsStore;
  invites: InvitesStore;
  authAudit: PlatformAuditStore;
  providers: ProviderRegistry;
  pdp: IPolicyDecisionPoint;
  /** Resolves the tenant from the Host header — used to prevent tenantId bypass via body. */
  tenantResolver: TenantResolver;
  /** Final fallback when neither the Host header nor the request body resolve a tenant
   *  (direct/local gateway access, no subdomain routing) — see bootstrapTenantId in
   *  services/gateway/app/src/bootstrap.ts. Without this, login for the bootstrap admin
   *  account looks up tenantId `''` and always 401s regardless of password correctness. */
  bootstrapTenantId: string;
  cookieOpts: CookieOptions;
  accessTtlSec: number;
  refreshTtlSec: number;
  inviteTtlMs: number;
  jwtConfig: JwtConfig;
  /** Fixed-window rate limiter for login/activate endpoints. Optional — rate limiting
   *  is silently skipped when absent (e.g. unit tests without IKVStore). */
  rateLimiter?: RateLimiter;
  /** Rate limit thresholds (defaults applied when rateLimiter is present). */
  authRateLimit?: {
    loginPerIpPerMinute: number;
    loginPerEmailPerMinute: number;
  };
  /** OAuth state store. When present, the redirect/OAuth routes are registered. */
  oauthState?: OAuthStateStore;
  /** Per-IP callback rate-limit for the OAuth callback (defaults applied when set). */
  oauthCallbackPerIpPerMinute?: number;
}

// ── Cookie helpers ────────────────────────────────────────────────────────────

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

// ── Auth/CSRF helpers ─────────────────────────────────────────────────────────

/** Returns the UserAuthContext or sends 401 and returns null. */
function requireUser(request: FastifyRequest, reply: FastifyReply): UserAuthContext | null {
  const ctx = request.userAuthContext;
  if (!ctx) {
    void sendAuthError(reply, 401, undefined, 'No active user session');
    return null;
  }
  return ctx;
}

/**
 * Requires a human user session (cookie or CLI bearer JWT) and rejects
 * delegated personal API tokens from managing tokens, sessions, or passwords.
 */
function requireHumanSession(request: FastifyRequest, reply: FastifyReply): UserAuthContext | null {
  if (request.authContext?.source === 'platform-app' || request.authContext?.source === 'host-runner') {
    void reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'human user session' },
        cause: 'Machine credentials cannot manage account tokens, apps, sessions, or passwords.',
        hint: 'Sign in with a human user session (Studio browser login or `kb auth login`) to perform this action.',
      }),
    });
    return null;
  }
  const ctx = requireUser(request, reply);
  if (!ctx) {return null;}
  if (ctx.source === 'api-token') {
    void reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'human user session' },
        cause: 'API tokens cannot manage account tokens, sessions, or passwords.',
        hint: 'Sign in with a human user session (Studio browser login or `kb auth login`) to manage API tokens, sessions, or passwords.',
      }),
    });
    return null;
  }
  return ctx;
}

/**
 * Validates double-submit CSRF token.
 * Returns true if valid; sends 403 and returns false otherwise.
 */
function checkCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  // Bearer-authenticated CLI/API clients cannot be targeted by browser CSRF.
  // Cookie-authenticated browser mutations still require the double-submit token.
  if (!getCookies(request)[COOKIE_ACCESS]) {return true;}
  const cookieVal = getCookies(request)[COOKIE_CSRF];
  const headerVal = request.headers['x-csrf-token'];
  const headerStr = typeof headerVal === 'string' ? headerVal : undefined;
  if (!verifyCsrfToken(cookieVal, headerStr)) {
    void sendAuthError(reply, 403, undefined, 'CSRF token mismatch');
    return false;
  }
  return true;
}

// ── Cookie TTL helpers ────────────────────────────────────────────────────────

/** Derives MaxAge for access cookie from SessionResult. */
function accessTtl(result: SessionResult): number {
  return result.access.expiresInSec;
}

/** Derives MaxAge for refresh cookie from SessionResult. */
function refreshTtl(result: SessionResult): number {
  return result.refresh.expiresInSec;
}

// ── User refresh handler factory ──────────────────────────────────────────────

/**
 * Creates the user-cookie refresh handler for POST /auth/refresh.
 *
 * Pass this as `userExt.userRefreshFn` to `registerAuthRoutes()`. Returns
 * true if the cookie was present and the response has been sent. Returns
 * false (no response sent) if there is no refresh cookie, letting the
 * machine body-refresh path take over.
 */
export function createUserRefreshFn(
  deps: Pick<UserAuthRouteDeps, 'userAuthService' | 'cookieOpts'>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<boolean> {
  const { userAuthService, cookieOpts } = deps;

  return async function userRefreshFn(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    const refreshCookie = getCookies(request)[COOKIE_REFRESH];
    if (!refreshCookie) {return false;}

    try {
      const result = await userAuthService.refresh(refreshCookie);
      setSessionCookies(reply, {
        accessToken: result.access.token,
        accessTtlSec: accessTtl(result),
        refreshToken: result.refresh.token,
        refreshTtlSec: refreshTtl(result),
        csrfToken: result.csrf,
      }, cookieOpts);
      void reply.send({ ok: true });
      return true;
    } catch (err) {
      if (err instanceof AuthError) {
        clearSessionCookies(reply, cookieOpts);
        const reason = err.reason === 'expired' || err.reason === 'revoked' || err.reason === 'inactive' || err.reason === 'unknown-issuer'
          ? err.reason
          : 'invalid';
        request.log.warn({ event: 'gateway.auth.rejected', requestId: String(request.id), reason }, 'Gateway authentication rejected');
        void reply.code(401).send({ ok: false, error: authRejectionEnvelope(reason, gatewayRequestUrl(request), String(request.id)) });
        return true;
      }
      throw err;
    }
  };
}

// ── Login rate-limit helpers (shared by /auth/login and /auth/login/cli) ──────
//
// The CLI login route deliberately reuses the exact same rate-limit keys
// (rl:login:ip:*, rl:login:email:*) as the browser login route — both
// represent the same brute-force surface against the same password store,
// and an attacker must not be able to bypass one route's limit by switching
// to the other.

interface LoginRateLimitCfg {
  loginPerIpPerMinute: number;
  loginPerEmailPerMinute: number;
}

/** Peek (non-incrementing) gate, called before the bcrypt-cost login attempt. */
async function peekLoginRateLimit(
  reply: FastifyReply,
  ip: string,
  emailNorm: string,
  rateLimiter: RateLimiter,
  cfg: LoginRateLimitCfg,
): Promise<boolean> {
  const [ipPeek, emailPeek] = await Promise.all([
    rateLimiter.peek(`rl:login:ip:${ip}`, { max: cfg.loginPerIpPerMinute, windowMs: 60_000 }),
    rateLimiter.peek(`rl:login:email:${emailNorm}`, { max: cfg.loginPerEmailPerMinute, windowMs: 60_000 }),
  ]);
  if (!ipPeek.allowed || !emailPeek.allowed) {
    const retryAfter = !ipPeek.allowed ? ipPeek.retryAfterSec : (!emailPeek.allowed ? emailPeek.retryAfterSec : 60);
    reply.header('Retry-After', String(retryAfter));
    void reply.code(429).send({ error: 'Too Many Requests', message: 'Rate limit exceeded', retryAfterSec: retryAfter });
    return false;
  }
  return true;
}

/** Increments the failure counters after a failed login attempt; returns false if this trips the limit (429 already sent). */
async function recordLoginFailure(
  reply: FastifyReply,
  ip: string,
  emailNorm: string,
  rateLimiter: RateLimiter,
  cfg: LoginRateLimitCfg,
): Promise<boolean> {
  const [ipResult, emailResult] = await Promise.all([
    rateLimiter.check(`rl:login:ip:${ip}`, { max: cfg.loginPerIpPerMinute, windowMs: 60_000 }),
    rateLimiter.check(`rl:login:email:${emailNorm}`, { max: cfg.loginPerEmailPerMinute, windowMs: 60_000 }),
  ]);
  if (!ipResult.allowed || !emailResult.allowed) {
    const retryAfter = !ipResult.allowed ? ipResult.retryAfterSec : (!emailResult.allowed ? emailResult.retryAfterSec : 60);
    reply.header('Retry-After', String(retryAfter));
    void reply.code(429).send({ error: 'Too Many Requests', message: 'Rate limit exceeded', retryAfterSec: retryAfter });
    return false;
  }
  return true;
}

// ── Route registrar ───────────────────────────────────────────────────────────

export function registerUserAuthRoutes(app: FastifyInstance, deps: UserAuthRouteDeps): void {
  const { userAuthService, users, memberships, sessions, invites, apiTokens, platformApps, authAudit, providers, pdp, tenantResolver, bootstrapTenantId, cookieOpts, inviteTtlMs, rateLimiter, authRateLimit, oauthState, oauthCallbackPerIpPerMinute } = deps;
  // Apply config defaults so the rest of the handler can use them without null-checks.
  const authRateLimitCfg = { loginPerIpPerMinute: 10, loginPerEmailPerMinute: 5, ...authRateLimit };

  // Redirect/OAuth routes are only registered when an OAuth state store is wired
  // (DD-5). Without a (shared) KV-backed store there is nowhere to hold the
  // per-attempt `state` binding, so the flow is simply unavailable.
  if (oauthState) {
    registerOAuthRoutes(app, {
      userAuthService,
      providers,
      tenantResolver,
      oauthState,
      cookieOpts,
      rateLimiter,
      oauthCallbackPerIpPerMinute,
    });
  }

  // ── GET /auth/me ────────────────────────────────────────────────────────────
  // Handles both user cookie auth and machine Bearer auth. User takes precedence.
  // NOTE: Removed from registerAuthRoutes to avoid duplicate route registration.
  app.get('/auth/me', {
    schema: { tags: ['Auth'], summary: 'Get profile for the authenticated caller' },
  }, async (request, reply) => {
    // User cookie auth (takes precedence)
    if (request.userAuthContext) {
      const { userId, tenantId } = request.userAuthContext;
      const user = await users.getById(userId);
      if (!user) {
        return reply.code(404).send({ error: 'Not found', message: 'User record not found' });
      }
      // Never expose role/group fields — return minimal public fields only.
      return reply.send({ userId: user.userId, email: user.email, tenantId });
    }

    // Machine Bearer auth (includes LOCAL_ADMIN, injected when auth.enabled=false —
    // see B-023). Studio's PublicUser type (studio/app/src/auth/auth-provider.tsx)
    // requires `email`/`tenantId`; a machine context has neither concept, so we
    // derive Studio-displayable stand-ins from userId/namespaceId rather than
    // omitting the fields — omitting them broke Studio's header/status bar under
    // `--local` installs, where every request runs as this machine context.
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401, undefined, 'Not authenticated');
    }
    return reply.send({
      userId: auth.userId,
      namespaceId: auth.namespaceId,
      email: auth.userId,
      tenantId: auth.namespaceId,
    });
  });

  // ── GET /auth/providers ─────────────────────────────────────────────────────
  // Public (in PUBLIC_ROUTES in middleware.ts).
  app.get('/auth/providers', {
    schema: { tags: ['Auth'], summary: 'List registered identity providers' },
  }, async (_request, reply) => {
    return reply.send({ providers: providers.list() });
  });

  // ── Login bcrypt burst guard (in-flight counter before bcrypt.compare) ──────
  const inFlightByIp = new Map<string, number>();
  const inFlightByEmail = new Map<string, number>();
  const MAX_CONCURRENT_LOGIN_PER_IP = Math.max(2, Math.min(authRateLimitCfg.loginPerIpPerMinute, 10));
  const MAX_CONCURRENT_LOGIN_PER_EMAIL = Math.max(1, Math.min(authRateLimitCfg.loginPerEmailPerMinute, 5));

  async function withLoginConcurrencyGuard<T>(
    reply: FastifyReply,
    ip: string,
    emailNorm: string,
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const ipCount = (inFlightByIp.get(ip) ?? 0) + 1;
    const emailCount = (inFlightByEmail.get(emailNorm) ?? 0) + 1;
    if (ipCount > MAX_CONCURRENT_LOGIN_PER_IP || emailCount > MAX_CONCURRENT_LOGIN_PER_EMAIL) {
      reply.header('Retry-After', '1');
      void reply.code(429).send({ error: 'Too Many Requests', message: 'Too many concurrent login attempts', retryAfterSec: 1 });
      return { ok: false };
    }
    inFlightByIp.set(ip, ipCount);
    inFlightByEmail.set(emailNorm, emailCount);
    try {
      return { ok: true, value: await fn() };
    } finally {
      const nextIp = (inFlightByIp.get(ip) ?? 1) - 1;
      if (nextIp <= 0) { inFlightByIp.delete(ip); } else { inFlightByIp.set(ip, nextIp); }
      const nextEmail = (inFlightByEmail.get(emailNorm) ?? 1) - 1;
      if (nextEmail <= 0) { inFlightByEmail.delete(emailNorm); } else { inFlightByEmail.set(emailNorm, nextEmail); }
    }
  }

  // ── POST /auth/login ────────────────────────────────────────────────────────
  // Public (in PUBLIC_ROUTES). Rate-limited per-IP + per-email via fixed-window counter.
  app.post<{ Body: { email?: string; password?: string; providerId?: string; tenantId?: string } }>('/auth/login', {
    schema: { tags: ['Auth'], summary: 'Login with email/password (sets session cookies)' },
  }, async (request, reply) => {
    const { email, password, providerId, tenantId: bodyTenantId } = request.body ?? {};
    if (typeof email !== 'string' || !email) {
      return reply.code(400).send({ error: 'Bad Request', message: 'email is required' });
    }
    if (typeof password !== 'string' || !password) {
      return reply.code(400).send({ error: 'Bad Request', message: 'password is required' });
    }

    // Derive tenantId — Host header is authoritative (set by nginx in production).
    // bodyTenantId is accepted only as a fallback when the Host doesn't resolve to
    // a valid tenant (e.g. direct gateway access: localhost:4000, CI without nginx).
    // This prevents tenant isolation bypass via body in subdomain deployments.
    // bootstrapTenantId is the final fallback for direct/local access with no body
    // tenantId either — without it, this looks up tenantId '' and the bootstrap
    // admin account (seeded under bootstrapTenantId) can never log in.
    const host = typeof request.headers.host === 'string' ? request.headers.host : '';
    const hostTenant = tenantResolver.resolve(host);
    const tenantId = hostTenant ?? bodyTenantId ?? bootstrapTenantId;

    // Rate-limit GATE (peek, non-incrementing) BEFORE invoking the provider,
    // which runs a bcrypt compare (~300ms CPU at cost 12). Once the per-IP or
    // per-email failure window is exhausted we reject here, so a flood of
    // requests past the limit costs ~0 CPU instead of one bcrypt each. The
    // counter is only INCREMENTED on an actual auth failure (catch block
    // below) — successful logins never count, so legitimate users are never
    // throttled.
    const emailNorm = email.toLowerCase().trim();
    if (rateLimiter) {
      if (!(await peekLoginRateLimit(reply, request.ip, emailNorm, rateLimiter, authRateLimitCfg))) {
        return;
      }
    }

    try {
      const guarded = await withLoginConcurrencyGuard(reply, request.ip, emailNorm, () =>
        userAuthService.login(
          { providerId: providerId ?? 'email-password', input: { email, password } },
          tenantId,
          { ip: request.ip, userAgent: request.headers['user-agent'] as string | undefined },
        ),
      );
      if (!guarded.ok) { return; }
      const result = guarded.value;

      setSessionCookies(reply, {
        accessToken: result.access.token,
        accessTtlSec: accessTtl(result),
        refreshToken: result.refresh.token,
        refreshTtlSec: refreshTtl(result),
        csrfToken: result.csrf,
      }, cookieOpts);

      return reply.send({ ok: true });
    } catch (err) {
      // CD-8: always return identical shape regardless of failure reason.
      if (err instanceof AuthError) {
        // Rate-limit only on failed authentication attempts. Counting only
        // failures prevents false positives for legitimate users while still
        // protecting against brute-force attacks.
        if (rateLimiter) {
          const emailNorm = email.toLowerCase().trim();
          if (!(await recordLoginFailure(reply, request.ip, emailNorm, rateLimiter, authRateLimitCfg))) {
            return;
          }
        }
        return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
      }
      throw err;
    }
  });

  // ── POST /auth/login/cli ────────────────────────────────────────────────────
  // Public (in PUBLIC_ROUTES). CLI-only analogue of /auth/login: same
  // credential check, same shared rate-limit keys, but returns the token
  // pair in the JSON body instead of setting cookies — a CLI process has
  // nowhere to store a cookie. Deliberately a separate route rather than a
  // flag on /auth/login (see module docblock) so this route's shape is
  // statically "always tokens in body, never cookies," not conditional.
  app.post<{ Body: { email?: string; password?: string; providerId?: string; tenantId?: string } }>('/auth/login/cli', {
    schema: { tags: ['Auth'], summary: 'Login with email/password (CLI: returns tokens in body)' },
  }, async (request, reply) => {
    const { email, password, providerId, tenantId: bodyTenantId } = request.body ?? {};
    if (typeof email !== 'string' || !email) {
      return reply.code(400).send({ error: 'Bad Request', message: 'email is required' });
    }
    if (typeof password !== 'string' || !password) {
      return reply.code(400).send({ error: 'Bad Request', message: 'password is required' });
    }

    // See the /auth/login handler above for why bootstrapTenantId is the final fallback.
    const host = typeof request.headers.host === 'string' ? request.headers.host : '';
    const hostTenant = tenantResolver.resolve(host);
    const tenantId = hostTenant ?? bodyTenantId ?? bootstrapTenantId;

    const emailNorm = email.toLowerCase().trim();
    if (rateLimiter) {
      if (!(await peekLoginRateLimit(reply, request.ip, emailNorm, rateLimiter, authRateLimitCfg))) {
        return;
      }
    }

    try {
      const guarded = await withLoginConcurrencyGuard(reply, request.ip, emailNorm, () =>
        userAuthService.login(
          { providerId: providerId ?? 'email-password', input: { email, password } },
          tenantId,
          { ip: request.ip, userAgent: request.headers['user-agent'] as string | undefined },
        ),
      );
      if (!guarded.ok) { return; }
      const result = guarded.value;

      return reply.send({
        accessToken: result.access.token,
        refreshToken: result.refresh.token,
        expiresIn: accessTtl(result),
        tenantId,
      });
    } catch (err) {
      if (err instanceof AuthError) {
        if (rateLimiter) {
          const emailNorm = email.toLowerCase().trim();
          if (!(await recordLoginFailure(reply, request.ip, emailNorm, rateLimiter, authRateLimitCfg))) {
            return;
          }
        }
        return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
      }
      throw err;
    }
  });

  // ── POST /auth/refresh/cli ──────────────────────────────────────────────────
  // Public (in PUBLIC_ROUTES) — the refresh token in the body is the proof of
  // identity, same as the machine body-refresh path in routes.ts. CLI-only
  // analogue of the cookie-based user refresh (createUserRefreshFn below):
  // takes the refresh token as a plain body field instead of a cookie, and
  // returns the new pair in the body instead of Set-Cookie.
  app.post<{ Body: { refreshToken?: string } }>('/auth/refresh/cli', {
    schema: { tags: ['Auth'], summary: 'Refresh a CLI session token pair' },
  }, async (request, reply) => {
    const { refreshToken } = request.body ?? {};
    if (typeof refreshToken !== 'string' || !refreshToken) {
      return reply.code(400).send({ error: 'Bad Request', message: 'refreshToken is required' });
    }

    try {
      const result = await userAuthService.refresh(refreshToken);
      return reply.send({
        accessToken: result.access.token,
        refreshToken: result.refresh.token,
        expiresIn: accessTtl(result),
      });
    } catch (err) {
      if (err instanceof AuthError) {
        const reason = err.reason === 'expired' || err.reason === 'revoked' || err.reason === 'inactive' || err.reason === 'unknown-issuer'
          ? err.reason
          : 'invalid';
        request.log.warn({ event: 'gateway.auth.rejected', requestId: String(request.id), reason }, 'Gateway authentication rejected');
        return reply.code(401).send({ ok: false, error: authRejectionEnvelope(reason, gatewayRequestUrl(request), String(request.id)) });
      }
      throw err;
    }
  });

  // ── POST /auth/logout ───────────────────────────────────────────────────────
  // Cookie-auth, CSRF required.
  app.post('/auth/logout', {
    schema: { tags: ['Auth'], summary: 'Logout and clear session cookies' },
  }, async (request, reply) => {
    const ctx = requireUser(request, reply);
    if (!ctx) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const refreshCookie = getCookies(request)[COOKIE_REFRESH];
    if (refreshCookie) {
      // The service verifies the token internally — just pass it through.
      await userAuthService.logout(refreshCookie).catch(() => {});
    }

    clearSessionCookies(reply, cookieOpts);
    return reply.send({ ok: true });
  });

  // ── GET /auth/permissions ───────────────────────────────────────────────────
  // Cookie-auth. Returns the caller's effective permissions via PDP (CD-3).
  app.get('/auth/permissions', {
    schema: { tags: ['Auth'], summary: 'List permissions for the authenticated user' },
  }, async (request, reply) => {
    // User cookie auth takes precedence — enumerate via PDP for per-user RBAC.
    if (request.userAuthContext) {
      const ctx = request.userAuthContext;
      const permissions = await pdp.enumeratePermissions({
        userId: ctx.userId,
        tenantId: ctx.tenantId,
        type: 'user',
      });
      return reply.send({ permissions });
    }

    // Machine Bearer auth (including LOCAL_ADMIN when auth is disabled).
    // Permissions are already embedded in the machine AuthContext.
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401, undefined, 'No active session');
    }
    return reply.send({ permissions: auth.permissions });
  });

  // ── POST /auth/activate ─────────────────────────────────────────────────────
  // Public (in PUBLIC_ROUTES). Creates user from invite + auto-logs in.
  app.post<{ Body: { token?: string; password?: string } }>('/auth/activate', {
    schema: { tags: ['Auth'], summary: 'Activate invite and create account (auto-login)' },
  }, async (request, reply) => {
    const { token, password } = request.body ?? {};
    if (typeof token !== 'string' || !token) {
      return reply.code(400).send({ error: 'Bad Request', message: 'token is required' });
    }
    if (typeof password !== 'string' || !password) {
      return reply.code(400).send({ error: 'Bad Request', message: 'password is required' });
    }

    try {
      const result = await userAuthService.activate({
        activationToken: token,
        password,
        deviceCtx: {
          ip: request.ip,
          userAgent: request.headers['user-agent'] as string | undefined,
        },
      });

      setSessionCookies(reply, {
        accessToken: result.access.token,
        accessTtlSec: accessTtl(result),
        refreshToken: result.refresh.token,
        refreshTtlSec: refreshTtl(result),
        csrfToken: result.csrf,
      }, cookieOpts);

      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AuthError) {
        const code = err.code;
        if (code === 'unknown_invite') {
          // Unknown, expired, revoked, and consumed invite tokens share the
          // same public response so callers cannot distinguish token state.
          return sendAuthError(reply, 422, undefined, undefined, 'KB_AUTH_INVALID_INVITE');
        }
        if (code === 'KB_AUTH_INVALID_INVITE') {
          // 422 Unprocessable Entity: the token was found but is expired or already consumed.
          // The client maps this catalogued envelope to a user-friendly message.
          return sendAuthError(reply, 422, undefined, undefined, 'KB_AUTH_INVALID_INVITE');
        }
        if (code === 'weak_password') {
          return reply.code(400).send({ ok: false, error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: err.reason ?? err.message,
            hint: 'Choose a password that meets the configured password policy, then submit again.',
          }) });
        }
        return reply.code(400).send({ error: 'Bad Request', message: err.message });
      }
      throw err;
    }
  });

  // ── POST /auth/password/change ──────────────────────────────────────────────
  // Cookie-auth, CSRF required.
  app.post<{ Body: { currentPassword?: string; newPassword?: string } }>('/auth/password/change', {
    schema: { tags: ['Auth'], summary: 'Change password (revokes all other sessions)' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const { currentPassword, newPassword } = request.body ?? {};
    if (!currentPassword || !newPassword) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'currentPassword and newPassword are required',
      });
    }

    try {
      await userAuthService.changePassword({
        userId: ctx.userId,
        currentFamilyId: ctx.familyId,
        currentPassword,
        newPassword,
      });
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AuthError) {
        const code = err.code;
        if (code === 'invalid_current_password') {
          return sendAuthError(reply, 400, undefined, undefined, 'KB_AUTH_INVALID_CURRENT_PASSWORD');
        }
        if (code === 'weak_password') {
          return reply.code(400).send({ error: 'Bad Request', message: err.message });
        }
      }
      throw err;
    }
  });

  // ── GET /auth/sessions ──────────────────────────────────────────────────────
  // Cookie-auth. Lists all session families for the authenticated user.
  app.get('/auth/sessions', {
    schema: { tags: ['Auth'], summary: 'List active sessions for the authenticated user' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}

    const families = await sessions.listFamiliesByUser(ctx.userId);
    return reply.send({
      sessions: families.map((f) => ({
        familyId: f.familyId,
        createdAt: f.createdAt,
        lastUsedAt: f.lastUsedAt,
        userAgent: f.userAgent,
        ipFirst: f.ipFirst,
        isCurrent: f.familyId === ctx.familyId,
      })),
    });
  });

  // ── POST /auth/sessions/revoke-all ──────────────────────────────────────────
  // Registered BEFORE /:fam/revoke to prevent param capture.
  // Cookie-auth, CSRF required.
  app.post('/auth/sessions/revoke-all', {
    schema: { tags: ['Auth'], summary: 'Revoke all sessions except the current one' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}
    if (!checkCsrf(request, reply)) {return;}

    await sessions.revokeAllUserSessionsExcept(ctx.userId, ctx.familyId);
    return reply.send({ ok: true });
  });

  // ── POST /auth/sessions/:fam/revoke ─────────────────────────────────────────
  // Cookie-auth, CSRF required.
  app.post<{ Params: { fam: string } }>('/auth/sessions/:fam/revoke', {
    schema: { tags: ['Auth'], summary: 'Revoke a specific session family' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const { fam } = request.params;

    // Ownership check — only allow revoking own sessions.
    const ownFamilies = await sessions.listFamiliesByUser(ctx.userId);
    if (!ownFamilies.some((f) => f.familyId === fam)) {
      return reply.code(404).send({ error: 'Not found', message: 'Session not found' });
    }

    await sessions.revokeFamily(fam);
    return reply.send({ ok: true });
  });

  // ── Admin permission helper ───────────────────────────────────────────────

  /** Checks the given permission; sends 401 or 403 and returns false on failure. */
  async function requirePermission(
    request: FastifyRequest,
    reply: FastifyReply,
    permission: string,
  ): Promise<boolean> {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return false;}

    const decision = await pdp.check(
      { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
      permission,
    );

    if (!decision.allow) {
      sendAuthError(reply, 403, permission);
      return false;
    }
    return true;
  }

  app.post<{ Params: { id: string } }>('/auth/users/:id/password-reset-link', {
    schema: { tags: ['Auth'], summary: 'Create a one-time password reset link for a tenant user (admin only)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE))) {return;}
    if (!checkCsrf(request, reply)) {return;}
    const ctx = request.userAuthContext!;
    const target = await users.getById(request.params.id);
    if (!target || target.tenantId !== ctx.tenantId) {
      return reply.code(404).send({ error: 'Not found', message: 'User not found' });
    }
    const reset = await userAuthService.issuePasswordReset({
      userId: target.userId, tenantId: target.tenantId, createdBy: ctx.userId, ttlMs: 24 * 60 * 60 * 1000,
    });
    await authAudit.record({
      action: 'user.password_reset_link_created', actorUserId: ctx.userId,
      targetUserId: target.userId, tenantId: ctx.tenantId,
    });
    const host = typeof request.headers.host === 'string' ? request.headers.host : 'localhost';
    const protocol = cookieOpts.cookieSecure ? 'https' : 'http';
    return reply.code(201).send({ resetUrl: `${protocol}://${host}/reset-password/${encodeURIComponent(reset.token)}`, expiresAt: reset.expiresAt });
  });

  app.post<{ Body: { token?: string; newPassword?: string } }>('/auth/password/reset', {
    schema: { tags: ['Auth'], summary: 'Set a new password using an admin reset link' },
  }, async (request, reply) => {
    const { token, newPassword } = request.body ?? {};
    if (typeof token !== 'string' || !token || typeof newPassword !== 'string' || !newPassword) {
      return reply.code(400).send({ error: 'Bad Request', message: 'token and newPassword are required' });
    }
    try {
      await userAuthService.completePasswordReset({ token, newPassword });
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AuthError && err.code === 'KB_AUTH_INVALID_PASSWORD_RESET') {
        return sendAuthError(reply, 400, undefined, undefined, 'KB_AUTH_INVALID_PASSWORD_RESET');
      }
      if (err instanceof AuthError && err.code === 'weak_password') {
        return reply.code(400).send({ error: 'weak_password', message: err.message });
      }
      throw err;
    }
  });

  // Personal API tokens are long-lived credentials for agents and CI. They
  // inherit the owner's current role and are only visible/revocable by owner.
  app.get('/auth/tokens', async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}
    const tokens = await apiTokens.listByUser(ctx.userId);
    return reply.send({ tokens });
  });

  app.post<{ Body: { name?: string; expiresInDays?: number } }>('/auth/tokens', async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}
    if (!checkCsrf(request, reply)) {return;}
    const name = request.body?.name?.trim();
    if (!name || name.length > 80) {return reply.code(400).send({ error: 'Bad Request', message: 'name is required and must be at most 80 characters' });}
    const expiresInDays = request.body?.expiresInDays;
    if (expiresInDays !== undefined && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)) {
      return reply.code(400).send({ error: 'Bad Request', message: 'expiresInDays must be an integer from 1 to 365' });
    }
    const created = await apiTokens.create({
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      name,
      ...(expiresInDays === undefined ? {} : { ttlMs: expiresInDays * 24 * 60 * 60 * 1000 }),
    });
    return reply.code(201).send({ token: created.token, tokenRecord: created.record });
  });

  app.post<{ Params: { id: string } }>('/auth/tokens/:id/revoke', async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {return;}
    if (!checkCsrf(request, reply)) {return;}
    const revoked = await apiTokens.revokeByUser(request.params.id, ctx.userId);
    if (!revoked) {return reply.code(404).send({ error: 'Not found', message: 'API token not found' });}
    return reply.send({ ok: true });
  });

  if (platformApps) {
    const parseCreatePlatformAppBody = (body: unknown):
      | { ok: true; data: { name: string; projectId?: string; permissions: Record<string, unknown>; ttlMs?: number } }
      | { ok: false; message: string } => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, message: 'Request body must be an object.' };
      }
      const record = body as Record<string, unknown>;
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      if (name.length === 0 || name.length > 120) {
        return { ok: false, message: 'name must be a non-empty string up to 120 characters.' };
      }
      let projectId: string | undefined;
      if (record.projectId !== undefined) {
        const trimmed = typeof record.projectId === 'string' ? record.projectId.trim() : '';
        if (trimmed.length === 0 || trimmed.length > 120 || !isValidProjectId(trimmed)) {
          return { ok: false, message: 'projectId must match /^[A-Za-z0-9._-]+$/ and not be "." or ".."' };
        }
        projectId = trimmed;
      }
      if (!record.permissions || typeof record.permissions !== 'object' || Array.isArray(record.permissions)) {
        return { ok: false, message: 'permissions must be an object.' };
      }
      let ttlMs: number | undefined;
      if (record.ttlMs !== undefined) {
        if (typeof record.ttlMs !== 'number' || !Number.isInteger(record.ttlMs) || record.ttlMs <= 0 || record.ttlMs > 365 * 24 * 60 * 60 * 1000) {
          return { ok: false, message: 'ttlMs must be a positive integer up to 365 days.' };
        }
        ttlMs = record.ttlMs;
      }
      return {
        ok: true,
        data: {
          name,
          ...(projectId === undefined ? {} : { projectId }),
          permissions: record.permissions as Record<string, unknown>,
          ...(ttlMs === undefined ? {} : { ttlMs }),
        },
      };
    };

    const requireHumanPermission = async (
      request: FastifyRequest,
      reply: FastifyReply,
      permission: string,
    ): Promise<UserAuthContext | null> => {
      const ctx = requireHumanSession(request, reply);
      if (!ctx) {return null;}
      const decision = await pdp.check(
        { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
        permission,
      );
      if (!decision.allow) {
        sendAuthError(reply, 403, permission);
        return null;
      }
      return ctx;
    };

    app.get('/auth/apps', {
      schema: { tags: ['Auth'], summary: 'List registered Platform Apps for the tenant' },
    }, async (request, reply) => {
      const ctx = await requireHumanPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_READ);
      if (!ctx) {return;}
      const apps = await platformApps.listByTenant(ctx.tenantId);
      return reply.send({ ok: true, data: { apps } });
    });

    app.post('/auth/apps', {
      schema: { tags: ['Auth'], summary: 'Register a Platform App and mint a one-time kbl_app_* token' },
    }, async (request, reply) => {
      const ctx = await requireHumanPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
      if (!ctx) {return;}
      if (!checkCsrf(request, reply)) {return;}

      const parsed = parseCreatePlatformAppBody(request.body);
      if (!parsed.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: parsed.message,
          }),
        });
      }

      const candidate: ManifestForGrantValidation = {
        id: 'platform-app-candidate',
        permissions: parsed.data.permissions as PermissionSpec,
      };
      const grantCheck = validateDatabaseGrants(candidate, []);
      if (!grantCheck.valid) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: `Invalid database grants: ${grantCheck.errors.join('; ')}`,
          }),
        });
      }

      const created = await platformApps.create({
        name: parsed.data.name,
        tenantId: ctx.tenantId,
        ...(parsed.data.projectId === undefined ? {} : { projectId: parsed.data.projectId }),
        manifestPermissions: parsed.data.permissions as PlatformAppPermissions,
        createdBy: ctx.userId,
        ...(parsed.data.ttlMs === undefined ? {} : { ttlMs: parsed.data.ttlMs }),
      });

      await authAudit.record({
        action: 'platform_app.created',
        actorUserId: ctx.userId,
        targetUserId: created.record.appId,
        tenantId: ctx.tenantId,
        metadata: { projectId: created.record.projectId },
      });

      return reply.code(201).send({
        ok: true,
        data: { app: created.record, token: created.token },
      });
    });

    app.post<{ Params: { appId: string } }>('/auth/apps/:appId/revoke', {
      schema: { tags: ['Auth'], summary: 'Revoke a Platform App credential' },
    }, async (request, reply) => {
      const ctx = await requireHumanPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
      if (!ctx) {return;}
      if (!checkCsrf(request, reply)) {return;}

      const revoked = await platformApps.revoke(request.params.appId, ctx.tenantId);
      if (!revoked) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'Platform app not found.',
          }),
        });
      }

      await authAudit.record({
        action: 'platform_app.revoked',
        actorUserId: ctx.userId,
        targetUserId: request.params.appId,
        tenantId: ctx.tenantId,
      });

      return reply.send({ ok: true });
    });
  }

  // ── POST /auth/invites ──────────────────────────────────────────────────────
  app.post<{ Body: { email?: string; role?: string; ttlMs?: number } }>('/auth/invites', {
    schema: { tags: ['Auth'], summary: 'Create an invite for a new user (admin only)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.INVITES_WRITE))) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const ctx = request.userAuthContext!;
    const { email, role, ttlMs: bodyTtlMs } = request.body ?? {};
    if (typeof email !== 'string' || !email || (role !== 'admin' && role !== 'member')) {
      return reply.code(400).send({ error: 'Bad Request', message: 'email and role (admin or member) are required' });
    }

    const targetRole = role === 'admin' ? 'tenant-admin' : 'tenant-member';
    if (targetRole === 'tenant-admin' && !(await pdp.check(
      { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
      PERMISSIONS.USERS_WRITE,
    )).allow) {
      return sendAuthError(reply, 403, PERMISSIONS.USERS_WRITE);
    }

    // Allow callers to specify a custom TTL (e.g., short-lived invites for testing
    // AUTH-14). If not provided or invalid, fall back to the server default.
    const effectiveTtlMs =
      typeof bodyTtlMs === 'number' && bodyTtlMs > 0 ? bodyTtlMs : inviteTtlMs;

    const result = await invites.createInvite({
      email,
      tenantId: ctx.tenantId,
      groupId: targetRole,
      createdBy: ctx.userId,
      ttlMs: effectiveTtlMs,
    });

    const host = typeof request.headers.host === 'string' ? request.headers.host : 'localhost';
    const protocol = cookieOpts.cookieSecure ? 'https' : 'http';
    const activationUrl = `${protocol}://${host}/activate/${encodeURIComponent(result.activationToken)}`;

    return reply.code(201).send({ inviteId: result.inviteId, activationUrl });
  });

  // ── POST /auth/invites/:id/revoke ────────────────────────────────────────────
  app.post<{ Params: { id: string } }>('/auth/invites/:id/revoke', {
    schema: { tags: ['Auth'], summary: 'Revoke a pending invite (admin only)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.INVITES_WRITE))) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const ctx = request.userAuthContext!;
    // Tenant-ownership guard: only revoke invites belonging to the admin's
    // tenant. Without this an admin of tenant A could revoke tenant B's invite
    // by guessing the id. 404 to avoid cross-tenant existence leakage.
    const invite = await invites.findById(request.params.id);
    if (!invite || invite.tenantId !== ctx.tenantId) {
      return reply.code(404).send({ error: 'Not found', message: 'Invite not found' });
    }

    await invites.revoke(request.params.id);
    return reply.send({ ok: true });
  });

  // ── GET /auth/invites ────────────────────────────────────────────────────────
  app.get('/auth/invites', {
    schema: { tags: ['Auth'], summary: 'List invites for the tenant (admin only)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.INVITES_READ))) {return;}

    const ctx = request.userAuthContext!;
    const all = await invites.listByTenant(ctx.tenantId);
    return reply.send({ invites: all });
  });

  // ── GET /auth/users ──────────────────────────────────────────────────────────
  app.get('/auth/users', {
    schema: { tags: ['Auth'], summary: 'List users for the tenant (admin only)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.USERS_READ))) {return;}

    const ctx = request.userAuthContext!;
    const all = await users.listByTenant(ctx.tenantId);
    const tenantMemberships = await memberships.listByTenant(ctx.tenantId);
    const groupByUser = new Map(tenantMemberships.map((membership) => [membership.userId, membership.groupId]));
    return reply.send({
      users: all.map((u) => ({
        userId: u.userId,
        email: u.email,
        tenantId: u.tenantId,
        status: u.status,
        role: groupByUser.get(u.userId) === 'tenant-admin' ? 'admin' : 'member',
      })),
    });
  });

  async function isLastActiveAdmin(tenantId: string, userId: string): Promise<boolean> {
    const tenantMemberships = await memberships.listByTenant(tenantId);
    const activeAdmins = await Promise.all(tenantMemberships
      .filter((membership) => membership.groupId === 'tenant-admin')
      .map(async (membership) => ({ membership, user: await users.getById(membership.userId) })));
    return activeAdmins.filter(({ user }) => user?.status === 'active').length === 1
      && activeAdmins.some(({ membership, user }) => membership.userId === userId && user?.status === 'active');
  }

  app.post<{ Params: { id: string }; Body: { role?: string } }>('/auth/users/:id/role', {
    schema: { tags: ['Auth'], summary: 'Change a tenant user role (admin only)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE))) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const ctx = request.userAuthContext!;
    return withTenantMutationLock(ctx.tenantId, async () => {
      const target = await users.getById(request.params.id);
      if (!target || target.tenantId !== ctx.tenantId) {
        return reply.code(404).send({ error: 'Not found', message: 'User not found' });
      }
      const { role } = request.body ?? {};
      if (role !== 'admin' && role !== 'member') {
        return reply.code(400).send({ error: 'Bad Request', message: 'role must be admin or member' });
      }
      const groupId = role === 'admin' ? 'tenant-admin' : 'tenant-member';
      const currentMembership = (await memberships.listByUser(target.userId))
        .find((membership) => membership.tenantId === ctx.tenantId);
      if (!currentMembership) {
        return reply.code(404).send({ error: 'Not found', message: 'User membership not found' });
      }
      if (groupId === 'tenant-member' && currentMembership.groupId === 'tenant-admin'
        && target.status === 'active' && await isLastActiveAdmin(ctx.tenantId, target.userId)) {
        return sendAuthError(reply, 409, undefined, undefined, 'KB_AUTH_LAST_ADMIN');
      }
      await memberships.setGroup(target.userId, ctx.tenantId, groupId);
      await authAudit.record({ action: 'user.role_changed', actorUserId: ctx.userId, targetUserId: target.userId, tenantId: ctx.tenantId });
      return reply.send({ ok: true, role });
    });
  });

  // ── POST /auth/users/:id/disable ────────────────────────────────────────────
  // CD-1: user-auth-middleware checks user.status on every request, so this
  //       takes effect immediately without waiting for token expiry.
  app.post<{ Params: { id: string } }>('/auth/users/:id/disable', {
    schema: { tags: ['Auth'], summary: 'Disable a user account (immediate via CD-1)' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE))) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const ctx = request.userAuthContext!;
    return withTenantMutationLock(ctx.tenantId, async () => {
      const { id } = request.params;
      const target = await users.getById(id);
      // Tenant-ownership guard: an admin may only act on users in their own
      // tenant. requirePermission only proves "you are an admin of ctx.tenantId",
      // not that the target belongs there. Return 404 (not 403) so we don't leak
      // the existence of users in other tenants.
      if (!target || target.tenantId !== ctx.tenantId) {
        return reply.code(404).send({ error: 'Not found', message: 'User not found' });
      }

      const membership = (await memberships.listByUser(target.userId))
        .find((entry) => entry.tenantId === ctx.tenantId);
      if (target.status === 'active' && membership?.tenantId === ctx.tenantId
        && membership.groupId === 'tenant-admin' && await isLastActiveAdmin(ctx.tenantId, target.userId)) {
        return sendAuthError(reply, 409, undefined, undefined, 'KB_AUTH_LAST_ADMIN');
      }

      await users.setStatus(id, 'disabled');
      await sessions.revokeAllUserSessions(id);

      return reply.send({ ok: true });
    });
  });

  // ── POST /auth/users/:id/enable ─────────────────────────────────────────────
  app.post<{ Params: { id: string } }>('/auth/users/:id/enable', {
    schema: { tags: ['Auth'], summary: 'Re-enable a disabled user account' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE))) {return;}
    if (!checkCsrf(request, reply)) {return;}

    const ctx = request.userAuthContext!;
    return withTenantMutationLock(ctx.tenantId, async () => {
      const { id } = request.params;
      const target = await users.getById(id);
      // Tenant-ownership guard (see /disable). 404 to avoid cross-tenant leakage.
      if (!target || target.tenantId !== ctx.tenantId) {
        return reply.code(404).send({ error: 'Not found', message: 'User not found' });
      }

      await users.setStatus(id, 'active');
      return reply.send({ ok: true });
    });
  });
}

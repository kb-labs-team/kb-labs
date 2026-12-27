/**
 * @module @kb-labs/gateway-app/auth/cli-and-recovery-routes
 *
 * RFC 8252 CLI Loopback SSO (`/auth/cli/sso/*`), RFC 8628 CLI Device Flow
 * (`/auth/device/*`), `INV-08` Break-Glass Owner Recovery (`POST /auth/recover`),
 * and Owner Step-Up Reauthentication (`POST /auth/reauthenticate`, `POST /auth/reauthenticate/cli`).
 */

import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import type { IKVStore } from '@kb-labs/core-platform/adapters';
import {
  GatewayAuthError,
  assertMinimumAssurance,
  exchangeRecoveryCode,
  signUserAccessToken,
  signUserRefreshToken,
  validateCredentialsAgainstSchema,
  validateLoopbackRedirectUri,
  verifyCsrfToken,
  type AuthProviderInstancesStore,
  type AuthTransactionStore,
  type JwtConfig,
  type ProviderRegistry,
  type RateLimiter,
  type RecoveryTokensStore,
  type SecurityAuditStore,
  type SessionsStore,
  type TenantResolver,
  type UserIdentitiesStore,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { sendAuthError } from './error-response.js';
import {
  authContextToPrincipal,
  markOwnerStepUp,
  markRecoverySession,
  sendGatewayAuthError,
} from './session-assurance.js';
import {
  COOKIE_ACCESS,
  COOKIE_CSRF,
  setSessionCookies,
  type CookieOptions,
} from './user-cookies.js';

export const COOKIE_CLI_CONSENT = 'kb_cli_consent' as const;
const CLI_LOOPBACK_INTENT_PREFIX = 'auth:cli_intent:' as const;

export interface CliLoopbackPreStartIntent {
  readonly intentId: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly loopbackRedirectUri: string;
  readonly pkceChallenge: string;
  readonly cliState: string;
  readonly cliSessionLabel?: string;
  readonly expiresAt: number;
}

export interface CliAndRecoveryRouteDeps {
  readonly kv?: IKVStore;
  readonly users: UsersStore;
  readonly userIdentities?: UserIdentitiesStore;
  readonly sessions: SessionsStore;
  readonly getProviders: () => ProviderRegistry;
  readonly authTransactions?: AuthTransactionStore;
  readonly authProviderInstances?: AuthProviderInstancesStore;
  readonly recoveryTokens?: RecoveryTokensStore;
  readonly securityAudit?: SecurityAuditStore;
  readonly tenantResolver: TenantResolver;
  readonly bootstrapTenantId: string;
  readonly platformRoot?: string;
  readonly cookieOpts: CookieOptions;
  readonly accessTtlSec: number;
  readonly refreshTtlSec: number;
  readonly jwtConfig: JwtConfig;
  readonly rateLimiter?: RateLimiter;
}

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

function checkBrowserCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!getCookies(request)[COOKIE_ACCESS]) {
    return true;
  }
  const cookieVal = getCookies(request)[COOKIE_CSRF];
  const headerVal = request.headers['x-csrf-token'];
  const headerStr = typeof headerVal === 'string' ? headerVal : undefined;
  if (!verifyCsrfToken(cookieVal, headerStr)) {
    void sendAuthError(reply, 403, undefined, 'CSRF token mismatch');
    return false;
  }
  return true;
}

function resolveTenant(
  request: FastifyRequest,
  tenantResolver: TenantResolver,
  bootstrapTenantId: string,
  bodyTenantId?: string,
): string {
  const host = typeof request.headers.host === 'string' ? request.headers.host : '';
  return tenantResolver.resolve(host) ?? bodyTenantId ?? bootstrapTenantId;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function consumeCliLoopbackPreStartIntent(
  kv: IKVStore | undefined,
  intentId: string | undefined,
): Promise<CliLoopbackPreStartIntent | null> {
  if (!kv || !intentId || typeof intentId !== 'string') {
    return null;
  }
  const key = `${CLI_LOOPBACK_INTENT_PREFIX}${intentId}`;
  const intent = await kv.get<CliLoopbackPreStartIntent>(key);
  if (!intent || intent.expiresAt <= Date.now()) {
    await kv.delete(key).catch(() => undefined);
    return null;
  }
  const deleted = await kv.delete(key);
  return deleted ? intent : null;
}

export function registerCliAndRecoveryRoutes(
  app: FastifyInstance,
  deps: CliAndRecoveryRouteDeps,
): void {
  const {
    kv,
    users,
    userIdentities,
    sessions,
    getProviders,
    authTransactions,
    authProviderInstances,
    recoveryTokens,
    securityAudit,
    tenantResolver,
    bootstrapTenantId,
    platformRoot,
    cookieOpts,
    accessTtlSec,
    refreshTtlSec,
    jwtConfig,
    rateLimiter,
  } = deps;

  const mintCliTokenPair = async (userId: string, tenantId: string, request: FastifyRequest) => {
    const sess = await sessions.createSession({
      userId,
      tenantId,
      surface: 'cli',
      deviceCtx: {
        ip: request.ip,
        userAgent:
          typeof request.headers['user-agent'] === 'string'
            ? request.headers['user-agent']
            : undefined,
      },
    });
    const access = await signUserAccessToken(
      { userId, tenantId, familyId: sess.familyId, ttlSec: accessTtlSec, surface: 'cli' },
      jwtConfig,
    );
    const refresh = await signUserRefreshToken(
      {
        userId,
        tenantId,
        familyId: sess.familyId,
        ttlSec: refreshTtlSec,
        jti: sess.refreshJti,
      },
      jwtConfig,
    );
    return {
      accessToken: access.token,
      refreshToken: refresh,
      expiresIn: accessTtlSec,
      tenantId,
      userId,
      familyId: sess.familyId,
    };
  };

  // ── POST /auth/recover (`S-400.6`, `S-400.7`, `S-400.17`) ──────────────────
  app.post<{
    Body: { code?: string; tenantId?: string; surface?: 'browser' | 'cli' };
  }>('/auth/recover', {
    schema: { tags: ['Auth'], summary: 'Exchange a single-use offline Owner recovery code' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    if (!recoveryTokens) {
      return reply.code(503).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
          message: 'Owner recovery store is unavailable.',
          correlationId: String(request.id),
        }),
      });
    }

    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'body' },
          message: 'Recovery code must be submitted in a JSON object body.',
          correlationId: String(request.id),
        }),
      });
    }
    const allowedKeys = new Set(['code', 'tenantId', 'surface']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: key },
            message: `Unknown field "${key}" in recovery request.`,
            correlationId: String(request.id),
          }),
        });
      }
    }

    const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
    if (!rawCode || rawCode.length > 512) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'code' },
          message: 'A valid non-empty recovery code is required.',
          correlationId: String(request.id),
        }),
      });
    }

    // Dual per-IP AND global rate-limit budget (`S-400.17`)
    if (rateLimiter) {
      const [ipCheck, globalCheck] = await Promise.all([
        rateLimiter.check(`rl:recover:ip:${request.ip}`, { max: 5, windowMs: 60_000 }),
        rateLimiter.check('rl:recover:global', { max: 15, windowMs: 60_000 }),
      ]);
      if (!ipCheck.allowed || !globalCheck.allowed) {
        const retryAfter = !ipCheck.allowed
          ? ipCheck.retryAfterSec
          : !globalCheck.allowed
            ? globalCheck.retryAfterSec
            : 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.code(429).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
            message: 'Too many recovery attempts; try again later.',
            correlationId: String(request.id),
          }),
        });
      }
    }

    const tenantId = resolveTenant(request, tenantResolver, bootstrapTenantId, body.tenantId);
    const isBrowserRequest =
      body.surface === 'browser' ||
      (body.surface !== 'cli' &&
        (Boolean(request.headers.origin) || Boolean(request.headers['sec-fetch-site'])));
    const surface = isBrowserRequest ? 'browser' : 'cli';

    try {
      const exchanged = await exchangeRecoveryCode({
        rawCode,
        tenantId,
        platformRoot,
        surface,
        deviceCtx: {
          ip: request.ip,
          userAgent:
            typeof request.headers['user-agent'] === 'string'
              ? request.headers['user-agent']
              : undefined,
        },
        users,
        recoveryTokens,
        sessions,
        audit: securityAudit,
        jwtConfig,
        accessTtlSec,
        refreshTtlSec: Math.min(refreshTtlSec, 60 * 60),
      });

      await markRecoverySession(kv, exchanged.familyId, 60 * 60 * 1000);
      setSessionCookies(
        reply,
        {
          accessToken: exchanged.access!.token,
          accessTtlSec: exchanged.access!.expiresInSec,
          refreshToken: exchanged.refresh!.token,
          refreshTtlSec: exchanged.refresh!.expiresInSec,
          csrfToken: exchanged.csrf,
        },
        cookieOpts,
      );

      if (!isBrowserRequest) {
        await markOwnerStepUp(kv, exchanged.familyId, 60 * 60 * 1000, Date.now(), { sessions });
        return reply.send({
          ok: true,
          recoverySession: true,
          ownerUserId: exchanged.ownerUserId,
          userId: exchanged.ownerUserId,
          tenantId: exchanged.tenantId,
          accessToken: exchanged.access!.token,
          refreshToken: exchanged.refresh!.token,
          expiresIn: exchanged.access!.expiresInSec,
        });
      }

      return reply.send({
        ok: true,
        recoverySession: true,
        ownerUserId: exchanged.ownerUserId,
        userId: exchanged.ownerUserId,
        tenantId: exchanged.tenantId,
      });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /auth/reauthenticate & /auth/reauthenticate/cli (`S-209.3`, `S-398.1`) ──
  const handleReauthenticate = async (request: FastifyRequest, reply: FastifyReply) => {
    const userCtx = request.userAuthContext;
    const authCtx = request.authContext;
    if (!userCtx || !authCtx || userCtx.source === 'api-token') {
      return sendAuthError(reply, 403, 'human-session', 'Active human session required for reauthentication');
    }
    if (!checkBrowserCsrf(request, reply)) {
      return;
    }

    const user = await users.getById(userCtx.userId);
    if (!user || user.status !== 'active') {
      return sendAuthError(reply, 401, undefined, 'User inactive');
    }

    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<
      string,
      unknown
    >;
    const providerId =
      typeof body.providerId === 'string' && body.providerId.trim() !== ''
        ? body.providerId.trim()
        : 'email-password';

    const providers = getProviders();
    const adapter = providers.getAdapter(providerId);
    // C1: EVERY reauthentication (including Owners!) MUST perform genuine fresh authentication.
    // Never elevate assurance when adapter is missing, disabled, non-credentials, or fails.
    if (!adapter || !adapter.supportsCredentials) {
      if (securityAudit) {
        await securityAudit.append({
          tenantId: userCtx.tenantId,
          action: 'auth.session.reauthenticate_denied',
          actorId: user.userId,
          outcome: 'deny',
          code: 'KB_AUTH_FORBIDDEN',
          details: { providerId, reason: adapter ? 'unsupported_adapter' : 'missing_adapter' },
        });
      }
      return sendAuthError(
        reply,
        403,
        'owner-reauthenticated',
        adapter
          ? 'Step-up provider does not support direct credentials; use GET /auth/oauth/:id/start?stepUp=1 for redirect SSO step-up.'
          : `Step-up provider "${providerId}" is not registered or is disabled.`,
      );
    }

    const rawCredentials =
      body.credentials && typeof body.credentials === 'object'
        ? body.credentials
        : {
            ...(body.email !== undefined
              ? { email: body.email }
              : user.email
                ? { email: user.email }
                : {}),
            ...(body.password !== undefined ? { password: body.password } : {}),
          };
    try {
      const validated = adapter.fields
        ? validateCredentialsAgainstSchema(adapter.fields, rawCredentials)
        : rawCredentials;
      const verified = await adapter.authenticateCredentials(validated, {
        tenantId: userCtx.tenantId,
        request: {
          tenantId: userCtx.tenantId,
          remoteAddress: request.raw.socket.remoteAddress,
          method: request.method,
          url: request.url,
          headers: request.headers,
        },
      });
      if (!verified.ok) {
        return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
      }

      // Verify freshly authenticated identity belongs to `user.userId` (NEVER email-only fallback for external IdPs!).
      let identityMatchesUser = false;
      if (providerId === 'email-password') {
        const externalIdMatches =
          typeof verified.identity.externalId === 'string' &&
          verified.identity.externalId.length > 0 &&
          verified.identity.externalId === user.userId;
        const emailMatches =
          typeof verified.identity.email === 'string' &&
          verified.identity.email.trim() !== '' &&
          typeof user.email === 'string' &&
          user.email.trim() !== '' &&
          verified.identity.email.trim().toLowerCase() === user.email.trim().toLowerCase();
        identityMatchesUser = externalIdMatches || emailMatches;
      } else {
        const externalId =
          typeof verified.identity.externalId === 'string'
            ? verified.identity.externalId.trim()
            : '';
        if (externalId && userIdentities) {
          const instance = authProviderInstances
            ? await authProviderInstances.getByProviderId(userCtx.tenantId, providerId)
            : null;
          const providerNamespaceId =
            instance?.providerNamespaceId ?? `${userCtx.tenantId}:${providerId}`;
          const linked = await userIdentities.findByExternalSubject(
            userCtx.tenantId,
            providerNamespaceId,
            externalId,
          );
          identityMatchesUser = Boolean(linked && linked.userId === user.userId);
        }
      }

      if (!identityMatchesUser) {
        if (securityAudit) {
          await securityAudit.append({
            tenantId: userCtx.tenantId,
            action: 'auth.session.reauthenticate_denied',
            actorId: user.userId,
            outcome: 'deny',
            code: 'KB_AUTH_INVALID_CREDENTIALS',
            details: { providerId, reason: 'identity_mismatch' },
          });
        }
        return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
      }
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }

    const elevatedUntil = await markOwnerStepUp(kv, userCtx.familyId, undefined, Date.now(), {
      sessions,
    });
    if (securityAudit) {
      await securityAudit.append({
        tenantId: userCtx.tenantId,
        action: 'auth.session.reauthenticated',
        actorId: user.userId,
        outcome: 'allow',
        details: { familyId: userCtx.familyId, elevatedUntil, isOwner: Boolean(user.isOwner) },
      });
    }
    return reply.send({
      ok: true,
      assurance: user.isOwner ? 'owner-reauthenticated' : authCtx.assurance ?? 'browser-operator',
      elevatedUntil,
    });
  };

  app.post('/auth/reauthenticate', {
    schema: { tags: ['Auth'], summary: 'Elevate active human session via step-up reauthentication' },
    config: { authScope: 'self' },
  }, handleReauthenticate);

  app.post('/auth/reauthenticate/cli', {
    schema: { tags: ['Auth'], summary: 'Elevate active CLI human session via step-up reauthentication' },
    config: { authScope: 'self' },
  }, handleReauthenticate);

  if (!authTransactions) {
    return;
  }

  // ── RFC 8252 CLI Loopback SSO (`S-398.4`, `S-398.11`) ──────────────────────
  app.post<{
    Body: {
      providerId?: string;
      redirectUri?: string;
      codeChallenge?: string;
      pkceChallenge?: string;
      codeChallengeMethod?: string;
      cliState?: string;
      state?: string;
      clientName?: string;
      tenantId?: string;
    };
  }>('/auth/cli/sso/start', {
    schema: { tags: ['Auth'], summary: 'Initialize RFC 8252 CLI loopback SSO authorization' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    try {
      const body = request.body ?? {};
      const explicitProviderId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
      const redirectAdapters = getProviders()
        .listPublicDescriptors()
        .filter((d) => (d.flows ?? []).includes('redirect') || d.kind === 'redirect');
      const providerId =
        explicitProviderId || (redirectAdapters.length === 1 ? redirectAdapters[0]!.id : '');
      if (!providerId) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'providerId is required.', {
          details: { field: 'providerId' },
        });
      }
      const adapter = getProviders().getAdapter(providerId);
      if (!adapter || !adapter.supportsRedirect) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Provider "${providerId}" does not support redirect SSO.`,
          { details: { field: 'providerId' } },
        );
      }
      const pub = adapter.getPublicDescriptor();
      if (pub.supportsCliLoopback === false) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Provider "${providerId}" does not allow CLI loopback SSO.`,
          { details: { field: 'providerId' } },
        );
      }

      const method = body.codeChallengeMethod ?? 'S256';
      if (method !== 'S256') {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'CLI loopback SSO requires PKCE codeChallengeMethod="S256".',
          { details: { field: 'codeChallengeMethod' } },
        );
      }

      const loopbackRedirectUri = validateLoopbackRedirectUri(body.redirectUri ?? '');
      const pkceChallenge = (body.codeChallenge ?? body.pkceChallenge ?? '').trim();
      if (!/^[A-Za-z0-9_-]{43,128}$/.test(pkceChallenge)) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'Valid RFC 7636 S256 PKCE codeChallenge is required.',
          { details: { field: 'codeChallenge' } },
        );
      }
      const cliState = (body.cliState ?? body.state ?? '').trim();
      if (cliState.length < 16) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'Independent high-entropy cliState (>= 16 chars) is required.',
          { details: { field: 'cliState' } },
        );
      }

      const tenantId = resolveTenant(request, tenantResolver, bootstrapTenantId, body.tenantId);
      const intentId = randomBytes(24).toString('base64url');
      const ttlMs = 10 * 60 * 1000;
      const intent: CliLoopbackPreStartIntent = {
        intentId,
        tenantId,
        providerId,
        loopbackRedirectUri,
        pkceChallenge,
        cliState,
        ...(typeof body.clientName === 'string' && body.clientName.trim() !== ''
          ? { cliSessionLabel: body.clientName.trim().slice(0, 80) }
          : {}),
        expiresAt: Date.now() + ttlMs,
      };
      if (kv) {
        await kv.set(`${CLI_LOOPBACK_INTENT_PREFIX}${intentId}`, intent, { ttlMs });
      }

      const host = typeof request.headers.host === 'string' ? request.headers.host : 'localhost';
      const proto = cookieOpts.cookieSecure ? 'https' : 'http';
      const authorizeUrl = `${proto}://${host}/api/auth/oauth/${encodeURIComponent(providerId)}/start?cliIntent=${encodeURIComponent(intentId)}`;

      return reply.send({
        providerId,
        txId: intentId,
        intentId,
        authorizeUrl,
        expiresIn: Math.floor(ttlMs / 1000),
      });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  app.get<{ Querystring: { consentId?: string } }>(
    '/auth/cli/sso/consent',
    {
      config: { ux: 'raw', authScope: 'self' },
      schema: { tags: ['Auth'], summary: 'Render explicit browser confirmation for CLI SSO', hide: true },
    },
    async (request, reply) => {
      const userCtx = request.userAuthContext;
      if (!userCtx || userCtx.source === 'api-token') {
        return sendAuthError(reply, 401, undefined, 'Browser session required');
      }
      const consentId = request.query?.consentId ?? '';
      const consentToken = getCookies(request)[COOKIE_CLI_CONSENT] ?? '';
      const pending = await authTransactions.getPendingCliLoopbackConsent(consentId, consentToken);
      if (!pending || pending.userId !== userCtx.userId) {
        return reply.code(400).type('text/html; charset=utf-8').send(
          '<!doctype html><html><body><h1>Invalid or expired CLI authorization request</h1></body></html>',
        );
      }
      const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Authorize KB Labs CLI</title></head>
<body>
  <main data-testid="cli-sso-consent">
    <h1>Authorize CLI Session</h1>
    <p>Signed in as <strong data-testid="consent-user">${escapeHtml(pending.userDisplayLabel)}</strong></p>
    <p>Client: <strong data-testid="consent-client">${escapeHtml(pending.cliSessionLabel)}</strong></p>
    <p>Callback: <code>${escapeHtml(pending.loopbackRedirectUri)}</code></p>
  </main>
</body>
</html>`;
      return reply.code(200).type('text/html; charset=utf-8').send(html);
    },
  );

  app.post<{ Body: { consentId?: string; decision?: 'approve' | 'deny' } }>(
    '/auth/cli/sso/consent',
    {
      schema: { tags: ['Auth'], summary: 'Approve or deny pending CLI loopback SSO session' },
      config: { authScope: 'self' },
    },
    async (request, reply) => {
      const authCtx = request.authContext;
      const userCtx = request.userAuthContext;
      if (!authCtx || !userCtx) {
        return sendAuthError(reply, 401, undefined, 'Browser session required');
      }
      try {
        const principal = request.principal ?? authContextToPrincipal(authCtx, { sessionFamilyId: userCtx.familyId });
        assertMinimumAssurance(principal, 'browser-operator');
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
      if (!checkBrowserCsrf(request, reply)) {
        return;
      }

      const consentId = typeof request.body?.consentId === 'string' ? request.body.consentId : '';
      const decision = request.body?.decision;
      if (!consentId || (decision !== 'approve' && decision !== 'deny')) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'decision' },
            message: 'consentId and decision ("approve" or "deny") are required.',
            correlationId: String(request.id),
          }),
        });
      }

      const consentToken = getCookies(request)[COOKIE_CLI_CONSENT] ?? '';
      reply.clearCookie(COOKIE_CLI_CONSENT, {
        path: '/auth/cli/sso',
        secure: cookieOpts.cookieSecure,
        sameSite: 'strict',
      });

      if (decision === 'deny') {
        const denied = await authTransactions.denyCliLoopbackConsent({ consentId, consentToken });
        if (!denied) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'consentId' },
              message: 'CLI consent session is invalid or expired.',
              correlationId: String(request.id),
            }),
          });
        }
        return reply.send({ ok: true, decision: 'deny', redirectTo: denied.redirectTo });
      }

      const approved = await authTransactions.approveCliLoopbackConsent({
        consentId,
        consentToken,
        authenticatedUserId: userCtx.userId,
      });
      if (!approved) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'consentId' },
            message: 'CLI consent session is invalid, expired, or belongs to a different user.',
            correlationId: String(request.id),
          }),
        });
      }

      return reply.send({
        ok: true,
        decision: 'approve',
        redirectTo: approved.redirectTo,
      });
    },
  );

  app.post<{
    Body: {
      code?: string;
      exchangeCode?: string;
      codeVerifier?: string;
      redirectUri?: string;
      cliState?: string;
      state?: string;
      tenantId?: string;
    };
  }>('/auth/cli/sso/exchange', {
    schema: { tags: ['Auth'], summary: 'Exchange RFC 8252 one-time CLI loopback code + PKCE verifier' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    const body = request.body ?? {};
    const exchangeCode = typeof (body.code ?? body.exchangeCode) === 'string'
      ? (body.code ?? body.exchangeCode)!.trim()
      : '';
    const codeVerifier = typeof body.codeVerifier === 'string' ? body.codeVerifier.trim() : '';
    const redirectUri = typeof body.redirectUri === 'string' ? body.redirectUri.trim() : '';
    const cliState = typeof (body.cliState ?? body.state) === 'string'
      ? (body.cliState ?? body.state)!.trim()
      : '';

    const host = typeof request.headers.host === 'string' ? request.headers.host : '';
    const hostTenant = tenantResolver.resolve(host);

    const exchanged = await authTransactions.exchangeCliLoopbackCode({
      exchangeCode,
      codeVerifier,
      redirectUri,
      cliState,
      ...(hostTenant ? { tenantId: hostTenant } : body.tenantId ? { tenantId: body.tenantId } : {}),
    });

    if (!exchanged.ok) {
      return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
    }

    const user = await users.getById(exchanged.userId);
    if (!user || user.status !== 'active') {
      return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
    }

    const tokens = await mintCliTokenPair(user.userId, exchanged.tenantId, request);
    return reply.send({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      tenantId: tokens.tenantId,
      userId: tokens.userId,
    });
  });

  // ── RFC 8628 CLI Device Authorization Grant (`S-398.12`) ───────────────────
  app.post<{ Body: { providerId?: string; tenantId?: string } }>(
    '/auth/device/start',
    {
      schema: { tags: ['Auth'], summary: 'Start RFC 8628 headless CLI device authorization' },
      config: { authScope: 'public' },
    },
    async (request, reply) => {
      if (rateLimiter) {
        const rl = await rateLimiter.check(`rl:device:start:${request.ip}`, {
          max: 20,
          windowMs: 60_000,
        });
        if (!rl.allowed) {
          reply.header('Retry-After', String(rl.retryAfterSec));
          return reply.code(429).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
              message: 'Too many device start requests.',
              correlationId: String(request.id),
            }),
          });
        }
      }

      const body = request.body ?? {};
      const tenantId = resolveTenant(request, tenantResolver, bootstrapTenantId, body.tenantId);
      const providerId =
        typeof body.providerId === 'string' && body.providerId.trim() !== ''
          ? body.providerId.trim()
          : 'device';

      const instance = authProviderInstances
        ? await authProviderInstances.getByProviderId(tenantId, providerId)
        : null;
      const providerNamespaceId = instance?.providerNamespaceId ?? `${tenantId}:${providerId}`;

      const started = await authTransactions.startDeviceAuthorization({
        tenantId,
        providerId,
        providerNamespaceId,
      });

      const host = typeof request.headers.host === 'string' ? request.headers.host : 'localhost';
      const proto = cookieOpts.cookieSecure ? 'https' : 'http';
      const verificationUri = `${proto}://${host}/device`;
      const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(started.userCode)}`;
      const expiresIn = Math.max(1, Math.floor((started.expiresAt - Date.now()) / 1000));
      const interval = Math.max(1, Math.ceil(started.pollIntervalMs / 1000));

      return reply.send({
        deviceCode: started.deviceCode,
        device_code: started.deviceCode,
        userCode: started.userCode,
        user_code: started.userCode,
        verificationUri,
        verification_uri: verificationUri,
        verificationUriComplete,
        verification_uri_complete: verificationUriComplete,
        expiresIn,
        expires_in: expiresIn,
        interval,
        intervalSec: interval,
      });
    },
  );

  app.post<{ Body: { userCode?: string; user_code?: string; decision?: 'approve' | 'deny' } }>(
    '/auth/device/approve',
    {
      schema: { tags: ['Auth'], summary: 'Approve or deny an RFC 8628 CLI device code from browser session' },
      config: { authScope: 'self' },
    },
    async (request, reply) => {
      const authCtx = request.authContext;
      const userCtx = request.userAuthContext;
      if (!authCtx || !userCtx) {
        return sendAuthError(reply, 401, undefined, 'Browser session required');
      }

      try {
        const principal = request.principal ?? authContextToPrincipal(authCtx, { sessionFamilyId: userCtx.familyId });
        assertMinimumAssurance(principal, 'browser-operator');
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }

      if (!checkBrowserCsrf(request, reply)) {
        return;
      }

      const rawUserCode = request.body?.userCode ?? request.body?.user_code ?? '';
      const userCode = typeof rawUserCode === 'string' ? rawUserCode.trim() : '';
      if (!userCode) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'userCode' },
            message: 'userCode is required.',
            correlationId: String(request.id),
          }),
        });
      }

      const attemptActorKey = `${userCtx.userId}:${request.ip}`;
      const verified = await authTransactions.verifyDeviceUserCode({
        tenantId: userCtx.tenantId,
        userCode,
        attemptActorKey,
      });
      if (!verified.ok) {
        if (verified.reason === 'rate_limited') {
          reply.header('Retry-After', '60');
          return reply.code(429).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
              message: 'Too many invalid device user_code attempts.',
              correlationId: String(request.id),
            }),
          });
        }
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'userCode' },
            message: 'Invalid or expired device user_code.',
            correlationId: String(request.id),
          }),
        });
      }

      const decision = request.body?.decision ?? 'approve';
      if (decision === 'deny') {
        const ok = await authTransactions.denyDeviceAuthorization({
          tenantId: userCtx.tenantId,
          userCode,
          attemptActorKey,
        });
        if (!ok) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'userCode' },
              message: 'Device code is no longer pending.',
              correlationId: String(request.id),
            }),
          });
        }
        return reply.send({ ok: true, status: 'denied' });
      }

      const ok = await authTransactions.approveDeviceAuthorization({
        tenantId: userCtx.tenantId,
        userCode,
        authenticatedUserId: userCtx.userId,
        attemptActorKey,
      });
      if (!ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'userCode' },
            message: 'Device code is no longer pending.',
            correlationId: String(request.id),
          }),
        });
      }
      return reply.send({ ok: true, status: 'approved' });
    },
  );

  app.post<{ Body: { deviceCode?: string; device_code?: string } }>(
    '/auth/device/poll',
    {
      schema: { tags: ['Auth'], summary: 'Poll RFC 8628 CLI device authorization status' },
      config: { authScope: 'public' },
    },
    async (request, reply) => {
      const rawCode = request.body?.deviceCode ?? request.body?.device_code ?? '';
      const deviceCode = typeof rawCode === 'string' ? rawCode.trim() : '';
      if (!deviceCode) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'deviceCode' },
            message: 'deviceCode is required.',
            correlationId: String(request.id),
          }),
        });
      }

      const outcome = await authTransactions.pollDeviceToken(deviceCode);
      if (outcome.status === 'approved') {
        const user = await users.getById(outcome.userId);
        if (!user || user.status !== 'active') {
          return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
        }
        const tokens = await mintCliTokenPair(user.userId, outcome.tenantId, request);
        return reply.send({
          status: 'approved',
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresIn: tokens.expiresIn,
          tenantId: tokens.tenantId,
          userId: tokens.userId,
        });
      }

      if (outcome.status === 'authorization_pending' || outcome.status === 'slow_down') {
        const intervalSec = Math.max(1, Math.ceil(outcome.intervalMs / 1000));
        return reply.code(202).send({
          status: outcome.status,
          error: outcome.status,
          interval: intervalSec,
          intervalSec,
        });
      }

      const errorCode =
        outcome.status === 'access_denied'
          ? 'KB_AUTH_FORBIDDEN'
          : outcome.status === 'expired_token'
            ? 'KB_AUTH_TOKEN_EXPIRED'
            : 'KB_AUTH_INVALID_CREDENTIALS';
      const host = typeof request.headers.host === 'string' ? request.headers.host : 'localhost';
      const proto = cookieOpts.cookieSecure ? 'https' : 'http';
      return reply.code(400).send({
        ok: false,
        status: outcome.status,
        error: createErrorEnvelope(errorCode, {
          message: `Device authorization failed: ${outcome.status}`,
          correlationId: String(request.id),
          details: {
            deviceStatus: outcome.status,
            ...(errorCode === 'KB_AUTH_TOKEN_EXPIRED'
              ? { gatewayUrl: `${proto}://${host}` }
              : {}),
          },
        }),
      });
    },
  );
}

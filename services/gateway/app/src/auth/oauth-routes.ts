/**
 * @module @kb-labs/gateway-app/auth/oauth-routes
 *
 * HTTP routes for redirect SSO/OAuth2/OIDC/SAML 2.0 flows (ADR-0020 + ADR-0063 §1.3).
 *
 *   GET  /auth/oauth/:id/start     — mint an `AuthTransaction` (or legacy `oauthState`),
 *                                    set `kb_auth_tx` (`SameSite=Lax`) for `GET` callbacks
 *                                    or `kb_auth_tx_post` (`Path=/api/auth/oauth; HttpOnly; Secure; SameSite=None`)
 *                                    for cross-site `POST` callbacks, and `302` to upstream IdP.
 *   GET  /auth/oauth/:id/callback  — verify `kb_auth_tx` + one-shot transaction + tenant + provider,
 *                                    resolve identity via `AccountResolver`, mint `SameSite=Strict`
 *                                    session cookies (or stage RFC 8252 `cli-loopback` consent).
 *   POST /auth/oauth/:id/callback  — SAML 2.0 / OIDC form-post callback (`application/x-www-form-urlencoded`
 *                                    capped at 64 KiB -> `413`, `S-398.3`, `S-398.7`–`S-398.9`).
 */

import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IKVStore } from '@kb-labs/core-platform/adapters';
import type { IRedirectIdentityProvider } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  AUTH_TX_COOKIE_GET,
  AUTH_TX_COOKIE_PATH,
  AUTH_TX_COOKIE_POST,
  AuthError,
  GatewayAuthError,
  MAX_CROSS_SITE_CALLBACK_POST_BYTES,
  assertCrossSitePostBodyWithinLimit,
  assertMinimumAssurance,
  issueCsrfToken,
  signUserAccessToken,
  signUserRefreshToken,
  type AccountProvisioningConfig,
  type AccountResolver,
  type AuthProviderInstancesStore,
  type AuthTransactionStore,
  type JwtConfig,
  type OAuthStateStore,
  type ProviderRegistry,
  type RateLimiter,
  type SecurityAuditStore,
  type SessionResult,
  type SessionsStore,
  type TenantResolver,
  type UserIdentitiesStore,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { COOKIE_CLI_CONSENT, consumeCliLoopbackPreStartIntent } from './cli-and-recovery-routes.js';
import { validateReturnTo } from './oauth-return-to.js';
import { gatewayRequestUrl, resolveAuthBaseOrigin } from './tokens.js';
import {
  DEFAULT_OWNER_STEP_UP_TTL_MS,
  authContextToPrincipal,
  markOwnerStepUp,
  sendGatewayAuthError,
} from './session-assurance.js';
import type { UserAuthServiceForRoutes } from './user-routes.js';
import {
  COOKIE_OAUTH_STATE,
  clearOAuthStateCookie,
  setOAuthStateCookie,
  setSessionCookies,
  type CookieOptions,
} from './user-cookies.js';

const OAUTH_STATE_TTL_SEC = 10 * 60;
export const IDENTITY_LINK_PROOF_KV_PREFIX = 'auth:identity_link_proof:' as const;
export const IDENTITY_LINK_PROOF_TTL_MS = 5 * 60 * 1000;
export const INVITE_TX_COOKIE_NAME = 'kb_invite_tx' as const;
export const INVITE_TX_KV_PREFIX = 'auth:invite_tx:' as const;
export const INVITE_TX_TTL_MS = 10 * 60 * 1000;

export interface InviteTxRecord {
  readonly tenantId: string;
  readonly inviteToken: string;
  readonly providerId: string;
  readonly expiresAt: number;
}

const SAFE_OAUTH_ERROR_REASONS = new Set([
  'uninvited',
  'unverified_email',
  'domain_not_allowed',
  'missing_required_group',
  'email_already_registered',
  'provider_not_allowed',
  'invalid_invite',
  'user_inactive',
  'auto_link_disabled',
  'idp_error',
  'provider_unavailable',
]);

function mapSafeOauthErrorReason(err: unknown): string | undefined {
  if (err instanceof GatewayAuthError) {
    const rawReason =
      typeof err.details?.reason === 'string' ? err.details.reason : undefined;
    if (rawReason === 'required_groups_missing') {
      return 'missing_required_group';
    }
    if (rawReason === 'auto_link_denied') {
      return 'auto_link_disabled';
    }
    if (rawReason === 'unverified_identity' || rawReason === 'unverified_username') {
      return 'unverified_email';
    }
    if (rawReason === 'inactive_user') {
      return 'user_inactive';
    }
    if (rawReason && SAFE_OAUTH_ERROR_REASONS.has(rawReason)) {
      return rawReason;
    }
    if (err.code === 'KB_AUTH_INVALID_INVITE') {
      return 'invalid_invite';
    }
    if (err.code === 'KB_AUTH_USER_INACTIVE') {
      return 'user_inactive';
    }
    if (err.code === 'KB_AUTH_IDENTITY_CONFLICT') {
      return 'auto_link_disabled';
    }
  } else if (err instanceof AuthError) {
    if (err.code === 'KB_AUTH_INVALID_INVITE') {
      return 'invalid_invite';
    }
    if (err.code === 'user_disabled') {
      return 'user_inactive';
    }
  }
  return undefined;
}

export interface IdentityLinkProofRecord {
  readonly tenantId: string;
  readonly userId: string;
  readonly familyId: string;
  readonly providerNamespaceId: string;
  readonly providerId: string;
  readonly externalId: string;
  readonly externalEmail?: string;
  readonly externalUsername?: string;
  readonly expiresAt: number;
}

export function hashLinkProofToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function appendLinkProofFragment(returnTo: string, token: string): string {
  const hashIdx = returnTo.indexOf('#');
  const encoded = `linkProof=${encodeURIComponent(token)}`;
  if (hashIdx === -1) {
    return `${returnTo}#${encoded}`;
  }
  const base = returnTo.slice(0, hashIdx);
  const frag = returnTo.slice(hashIdx + 1);
  return frag ? `${base}#${frag}&${encoded}` : `${base}#${encoded}`;
}

export interface OAuthRouteDeps {
  userAuthService: UserAuthServiceForRoutes;
  getProviders: () => ProviderRegistry;
  tenantResolver: TenantResolver;
  bootstrapTenantId?: string;
  oauthState?: OAuthStateStore;
  authTransactions?: AuthTransactionStore;
  accountResolver?: AccountResolver;
  authProviderInstances?: AuthProviderInstancesStore;
  provisioning?: AccountProvisioningConfig;
  getProvisioning?: (tenantId?: string) => AccountProvisioningConfig;
  sessions?: SessionsStore;
  users?: UsersStore;
  userIdentities?: UserIdentitiesStore;
  jwtConfig?: JwtConfig;
  accessTtlSec?: number;
  refreshTtlSec?: number;
  kv?: IKVStore;
  securityAudit?: SecurityAuditStore;
  cookieOpts: CookieOptions;
  publicUrl?: string;
  rateLimiter?: RateLimiter;
  oauthCallbackPerIpPerMinute?: number;
}

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

function callbackUrl(
  request: FastifyRequest,
  id: string,
  secure: boolean,
  publicUrl?: string,
): string {
  const baseOrigin = resolveAuthBaseOrigin(request, secure, publicUrl);
  return `${baseOrigin}/api/auth/oauth/${id}/callback`;
}

function isLegacyRedirectProvider(
  p: ReturnType<ProviderRegistry['get']>,
): p is IRedirectIdentityProvider {
  return Boolean(p && p.kind === 'redirect');
}

function accessTtl(result: SessionResult): number {
  return result.access.expiresInSec;
}
function refreshTtl(result: SessionResult): number {
  return result.refresh.expiresInSec;
}

function clearTxCookies(reply: FastifyReply, cookieOpts: CookieOptions): void {
  reply.clearCookie(AUTH_TX_COOKIE_GET, {
    secure: cookieOpts.cookieSecure,
    sameSite: 'lax',
    path: AUTH_TX_COOKIE_PATH,
  });
  reply.clearCookie(AUTH_TX_COOKIE_POST, {
    secure: true,
    sameSite: 'none',
    path: AUTH_TX_COOKIE_PATH,
  });
  clearOAuthStateCookie(reply, cookieOpts);
}

function parseFormUrlEncoded(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const params = new URLSearchParams(raw);
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export function registerOAuthRoutes(app: FastifyInstance, deps: OAuthRouteDeps): void {
  const {
    userAuthService,
    getProviders,
    tenantResolver,
    bootstrapTenantId,
    oauthState,
    authTransactions,
    accountResolver,
    authProviderInstances,
    provisioning,
    getProvisioning,
    sessions,
    users,
    userIdentities,
    jwtConfig,
    accessTtlSec = 900,
    refreshTtlSec = 30 * 24 * 3600,
    kv,
    securityAudit,
    cookieOpts,
    publicUrl,
    rateLimiter,
  } = deps;
  const perIpPerMinute = deps.oauthCallbackPerIpPerMinute ?? 60;

  function rateLimitGate(bucket: string) {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (!rateLimiter) {
        return;
      }
      const r = await rateLimiter.check(`rl:oauth:${bucket}:ip:${request.ip}`, {
        max: perIpPerMinute,
        windowMs: 60_000,
      });
      if (!r.allowed) {
        reply.header('Retry-After', String(r.retryAfterSec));
        await reply
          .code(429)
          .send({ error: 'Too Many Requests', message: 'Rate limit exceeded', retryAfterSec: r.retryAfterSec });
      }
    };
  }

  function failCallback(reply: FastifyReply, reason?: string): FastifyReply {
    clearTxCookies(reply, cookieOpts);
    const safeReason = reason && SAFE_OAUTH_ERROR_REASONS.has(reason) ? reason : undefined;
    const target = safeReason
      ? `/login?error=oauth&reason=${encodeURIComponent(safeReason)}`
      : '/login?error=oauth';
    return reply.redirect(target, 302);
  }

  const mintBrowserSessionForUser = async (
    reply: FastifyReply,
    request: FastifyRequest,
    userId: string,
    tenantId: string,
  ): Promise<void> => {
    if (!sessions || !jwtConfig) {
      throw new Error('sessions and jwtConfig are required when AccountResolver is active');
    }
    const sess = await sessions.createSession({
      userId,
      tenantId,
      surface: 'browser',
      deviceCtx: {
        ip: request.ip,
        userAgent:
          typeof request.headers['user-agent'] === 'string'
            ? request.headers['user-agent']
            : undefined,
      },
    });
    const access = await signUserAccessToken(
      { userId, tenantId, familyId: sess.familyId, ttlSec: accessTtlSec, surface: 'browser' },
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
    const csrf = issueCsrfToken();
    setSessionCookies(
      reply,
      {
        accessToken: access.token,
        accessTtlSec,
        refreshToken: refresh,
        refreshTtlSec,
        csrfToken: csrf,
      },
      cookieOpts,
    );
  };

  // ── GET /auth/oauth/:id/start ───────────────────────────────────────────────
  app.get<{
    Params: { id: string };
    Querystring: {
      returnTo?: string;
      cliIntent?: string;
      stepUp?: string;
      link?: string;
      flow?: string;
      redirectUri?: string;
      codeChallenge?: string;
      pkceChallenge?: string;
      cliState?: string;
      clientName?: string;
    };
  }>(
    '/auth/oauth/:id/start',
    {
      schema: { tags: ['Auth'], summary: 'Begin a redirect/OAuth/SAML login flow' },
      preHandler: rateLimitGate('start'),
      config: { authScope: 'public' },
    },
    async (request, reply) => {
      const { id } = request.params;
      const providers = getProviders();
      const adapter = providers.getAdapter(id);

      // Legacy fallback when AuthTransactionStore is not wired (unit tests)
      if (!authTransactions) {
        const provider = providers.get(id);
        if (!oauthState || !isLegacyRedirectProvider(provider)) {
          return reply.code(400).send({ error: 'Bad Request', message: 'Unknown or non-redirect provider' });
        }
        const host = typeof request.headers.host === 'string' ? request.headers.host : '';
        const tenantId = tenantResolver.resolve(host) ?? bootstrapTenantId ?? '';
        const returnTo = validateReturnTo(request.query?.returnTo);
        const state = issueCsrfToken();
        const redirectUri = callbackUrl(request, id, cookieOpts.cookieSecure, publicUrl);
        const startResult = await provider.startAuthorization({ state, redirectUri });

        await oauthState.put(state, {
          providerId: id,
          tenantId,
          returnTo,
          session: startResult.session,
          createdAt: Date.now(),
        });

        setOAuthStateCookie(reply, state, cookieOpts, OAUTH_STATE_TTL_SEC);
        return reply.redirect(startResult.redirectUrl, 302);
      }

      if (!adapter || !adapter.supportsRedirect) {
        return reply.code(400).send({ error: 'Bad Request', message: 'Unknown or non-redirect provider' });
      }

      const host = typeof request.headers.host === 'string' ? request.headers.host : '';
      const resolvedHostTenant = tenantResolver.resolve(host);
      let tenantId = resolvedHostTenant ?? bootstrapTenantId ?? '';

      let flowType: 'browser' | 'cli-loopback' = 'browser';
      let loopbackRedirectUri: string | undefined;
      let pkceChallenge: string | undefined;
      let cliState: string | undefined;
      let cliSessionLabel: string | undefined;
      let stepUpMeta:
        | { __stepUp: true; __stepUpFamilyId: string; __stepUpUserId: string; __stepUpTenantId: string }
        | undefined;
      let linkMeta:
        | { __link: true; __linkFamilyId: string; __linkUserId: string; __linkTenantId: string }
        | undefined;

      const isStepUpStart = request.query?.stepUp === '1';
      const isLinkStart = request.query?.link === '1';

      if (isStepUpStart && isLinkStart) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'stepUp=1 and link=1 cannot be combined in the same redirect flow.',
            correlationId: String(request.id),
          }),
        });
      }

      if (isStepUpStart) {
        const userCtx = request.userAuthContext;
        if (!userCtx || userCtx.source === 'api-token' || !sessions || !users || !userIdentities) {
          return reply.code(401).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: gatewayRequestUrl(request) },
              message: 'Active Owner session is required for redirect step-up reauthentication.',
              correlationId: String(request.id),
            }),
          });
        }
        const activeUser = await users.getById(userCtx.userId);
        if (!activeUser || activeUser.status !== 'active' || !activeUser.isOwner) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'owner-reauthenticated' },
              message: 'Redirect step-up reauthentication is restricted to active Owner accounts.',
              correlationId: String(request.id),
            }),
          });
        }
        if (!(await sessions.hasActiveFamily(userCtx.familyId, activeUser.userId))) {
          return reply.code(401).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_SESSION_REVOKED', {
              details: { gatewayUrl: gatewayRequestUrl(request) },
              message: 'Active session family was revoked.',
              correlationId: String(request.id),
            }),
          });
        }
        if (adapter.supportsFreshReauth === false) {
          if (securityAudit) {
            await securityAudit.append({
              tenantId: userCtx.tenantId,
              action: 'auth.session.reauthenticate_denied',
              actorId: activeUser.userId,
              outcome: 'deny',
              code: 'KB_AUTH_FORBIDDEN',
              details: { providerId: id, flow: 'redirect-step-up', reason: 'fresh_reauth_unsupported' },
            });
          }
          return reply.code(422).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'owner-reauthenticated' },
              message: `Provider "${id}" does not support verifiable fresh reauthentication.`,
              correlationId: String(request.id),
            }),
          });
        }
        tenantId = userCtx.tenantId;
        stepUpMeta = {
          __stepUp: true,
          __stepUpFamilyId: userCtx.familyId,
          __stepUpUserId: activeUser.userId,
          __stepUpTenantId: userCtx.tenantId,
        };
      } else if (isLinkStart) {
        const userCtx = request.userAuthContext;
        if (!userCtx || userCtx.source === 'api-token' || !sessions || !users || !userIdentities || !kv) {
          return reply.code(401).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: gatewayRequestUrl(request) },
              message: 'Active human session is required to initiate external identity linking.',
              correlationId: String(request.id),
            }),
          });
        }
        const activeUser = await users.getById(userCtx.userId);
        if (!activeUser || activeUser.status !== 'active') {
          return reply.code(401).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: gatewayRequestUrl(request) },
              message: 'Active human session is required to initiate external identity linking.',
              correlationId: String(request.id),
            }),
          });
        }
        const callerPrincipal =
          request.principal ??
          (request.authContext
            ? authContextToPrincipal(request.authContext, {
                isOwner: activeUser.isOwner,
                sessionFamilyId: userCtx.familyId,
              })
            : null);
        if (!callerPrincipal) {
          return reply.code(401).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: gatewayRequestUrl(request) },
              message: 'Active human session is required to initiate external identity linking.',
              correlationId: String(request.id),
            }),
          });
        }
        try {
          assertMinimumAssurance(
            callerPrincipal,
            activeUser.isOwner ? 'owner-reauthenticated' : 'browser-operator',
          );
        } catch (err) {
          if (err instanceof GatewayAuthError) {
            return sendGatewayAuthError(request, reply, err);
          }
          throw err;
        }
        if (!(await sessions.hasActiveFamily(userCtx.familyId, activeUser.userId))) {
          return reply.code(401).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_SESSION_REVOKED', {
              details: { gatewayUrl: gatewayRequestUrl(request) },
              message: 'Active session family was revoked.',
              correlationId: String(request.id),
            }),
          });
        }
        if (adapter.supportsFreshReauth === false) {
          if (securityAudit) {
            await securityAudit.append({
              tenantId: userCtx.tenantId,
              action: 'auth.session.reauthenticate_denied',
              actorId: activeUser.userId,
              outcome: 'deny',
              code: 'KB_AUTH_FORBIDDEN',
              details: { providerId: id, flow: 'redirect-link', reason: 'fresh_reauth_unsupported' },
            });
          }
          return reply.code(422).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: activeUser.isOwner ? 'owner-reauthenticated' : 'browser-operator' },
              message: `Provider "${id}" does not support verifiable fresh reauthentication.`,
              correlationId: String(request.id),
            }),
          });
        }
        tenantId = userCtx.tenantId;
        linkMeta = {
          __link: true,
          __linkFamilyId: userCtx.familyId,
          __linkUserId: activeUser.userId,
          __linkTenantId: userCtx.tenantId,
        };
      } else if (request.query?.cliIntent) {
        const intent = await consumeCliLoopbackPreStartIntent(kv, request.query.cliIntent);
        if (!intent || intent.providerId !== id || (resolvedHostTenant && resolvedHostTenant !== intent.tenantId)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'cliIntent' },
              message: 'Invalid or expired CLI SSO start intent.',
              correlationId: String(request.id),
            }),
          });
        }
        tenantId = intent.tenantId;
        flowType = 'cli-loopback';
        loopbackRedirectUri = intent.loopbackRedirectUri;
        pkceChallenge = intent.pkceChallenge;
        cliState = intent.cliState;
        cliSessionLabel = intent.cliSessionLabel;
      } else if (request.query?.flow === 'cli-loopback') {
        flowType = 'cli-loopback';
        loopbackRedirectUri = request.query.redirectUri;
        pkceChallenge = request.query.codeChallenge ?? request.query.pkceChallenge;
        cliState = request.query.cliState;
        cliSessionLabel = request.query.clientName;
      }

      const pub = adapter.getPublicDescriptor({ tenantId });
      const defaultExpectedMethod = pub.expectedCallbackMethod ?? 'GET';
      const redirectUri = callbackUrl(request, id, cookieOpts.cookieSecure, publicUrl);
      const returnTo = validateReturnTo(request.query?.returnTo);

      const instance = authProviderInstances
        ? await authProviderInstances.getByProviderId(tenantId, id)
        : null;
      const providerNamespaceId = instance?.providerNamespaceId ?? `${tenantId}:${id}`;

      // Consume one-time HttpOnly `kb_invite_tx` cookie (zero `?inviteToken=` URL param, `S-507.13`).
      let inviteTokenFromCookie: string | undefined;
      if (!isStepUpStart && !isLinkStart) {
        const cookies = getCookies(request);
        const inviteCookieId = cookies[INVITE_TX_COOKIE_NAME];
        if (inviteCookieId) {
          reply.clearCookie(INVITE_TX_COOKIE_NAME, { path: AUTH_TX_COOKIE_PATH });
          if (!kv) {
            return failCallback(reply, 'invalid_invite');
          }
          const kvKey = `${INVITE_TX_KV_PREFIX}${inviteCookieId}`;
          const record = await kv.get<InviteTxRecord>(kvKey);
          await kv.delete(kvKey);
          if (
            !record ||
            record.expiresAt <= Date.now() ||
            record.providerId !== id ||
            record.tenantId !== tenantId
          ) {
            return failCallback(reply, 'invalid_invite');
          }
          inviteTokenFromCookie = record.inviteToken;
        }
      }

      try {
        const createdTx = await authTransactions.createTransaction({
          tenantId,
          providerId: id,
          providerNamespaceId,
          flowType,
          expectedCallbackMethod: defaultExpectedMethod,
          redirectUri,
          returnTo,
          loopbackRedirectUri,
          pkceChallenge,
          cliState,
          cliSessionLabel,
          secureCookie: defaultExpectedMethod === 'POST' ? true : cookieOpts.cookieSecure,
          ...(inviteTokenFromCookie || stepUpMeta || linkMeta
            ? {
                adapterSession: {
                  ...(inviteTokenFromCookie ? { __inviteToken: inviteTokenFromCookie } : {}),
                  ...(stepUpMeta ?? {}),
                  ...(linkMeta ?? {}),
                },
              }
            : {}),
        });

        const startResult = await adapter.startRedirect({
          state: createdTx.txId,
          redirectUri,
          tenantId,
          flowType,
          ...(isStepUpStart
            ? { purpose: 'step-up' as const, forceReauth: true, maxAuthAgeSec: 60 }
            : isLinkStart
              ? { purpose: 'link' as const, forceReauth: true, maxAuthAgeSec: 60 }
              : {}),
          ...(pkceChallenge ? { pkceChallenge } : {}),
        });

        const effectiveMethod = startResult.expectedCallbackMethod ?? defaultExpectedMethod;
        const mergedSession = {
          ...(inviteTokenFromCookie ? { __inviteToken: inviteTokenFromCookie } : {}),
          ...(stepUpMeta ?? {}),
          ...(linkMeta ?? {}),
          ...(startResult.session ?? {}),
        };
        if (Object.keys(mergedSession).length > 0 || effectiveMethod !== defaultExpectedMethod) {
          await authTransactions.attachAdapterSession(createdTx.txId, mergedSession, effectiveMethod);
        }

        if (effectiveMethod === 'POST') {
          reply.setCookie(AUTH_TX_COOKIE_POST, createdTx.browserBindingToken, {
            path: AUTH_TX_COOKIE_PATH,
            httpOnly: true,
            secure: true,
            sameSite: 'none',
            maxAge: createdTx.cookie.maxAgeSec,
          });
        } else {
          reply.setCookie(AUTH_TX_COOKIE_GET, createdTx.browserBindingToken, {
            path: AUTH_TX_COOKIE_PATH,
            httpOnly: true,
            secure: cookieOpts.cookieSecure,
            sameSite: 'lax',
            maxAge: createdTx.cookie.maxAgeSec,
          });
        }

        return reply.redirect(startResult.redirectUrl, 302);
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return reply.code(err.httpStatus).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: err.message,
              correlationId: String(request.id),
            }),
          });
        }
        throw err;
      }
    },
  );

  // Shared callback completion handler for GET & POST
  const completeAuthTransactionCallback = async (
    request: FastifyRequest,
    reply: FastifyReply,
    providerId: string,
    method: 'GET' | 'POST',
    query: Record<string, string | undefined>,
    form?: Record<string, string | undefined>,
  ): Promise<FastifyReply> => {
    if (!authTransactions) {
      return failCallback(reply);
    }

    if (query.error || form?.error) {
      return failCallback(reply, 'idp_error');
    }

    const txId =
      method === 'POST'
        ? (form?.RelayState ?? form?.state ?? query.state ?? '')
        : (query.state ?? '');
    if (!txId) {
      return failCallback(reply);
    }

    const cookies = getCookies(request);
    const bindingToken =
      method === 'POST' ? cookies[AUTH_TX_COOKIE_POST] : cookies[AUTH_TX_COOKIE_GET];

    const host = typeof request.headers.host === 'string' ? request.headers.host : '';
    const resolvedTenant = tenantResolver.resolve(host) ?? bootstrapTenantId ?? '';

    const consumed = await authTransactions.consumeCallbackTransaction({
      txId,
      tenantId: resolvedTenant,
      providerId,
      method,
      browserBindingToken: bindingToken,
    });

    if (!consumed.ok) {
      return failCallback(reply);
    }

    const tx = consumed.transaction;
    const adapter = getProviders().getAdapter(tx.providerId);
    if (!adapter || !adapter.supportsRedirect) {
      return failCallback(reply);
    }

    const redirectUri = callbackUrl(request, tx.providerId, cookieOpts.cookieSecure, publicUrl);
    const adapterSession = tx.adapterSession ? { ...tx.adapterSession } : undefined;
    const inviteToken =
      typeof adapterSession?.__inviteToken === 'string' ? adapterSession.__inviteToken : undefined;
    const isStepUp = adapterSession?.__stepUp === true;
    const stepUpFamilyId =
      typeof adapterSession?.__stepUpFamilyId === 'string'
        ? adapterSession.__stepUpFamilyId
        : undefined;
    const stepUpUserId =
      typeof adapterSession?.__stepUpUserId === 'string'
        ? adapterSession.__stepUpUserId
        : undefined;
    const stepUpTenantId =
      typeof adapterSession?.__stepUpTenantId === 'string'
        ? adapterSession.__stepUpTenantId
        : undefined;
    const isLink = adapterSession?.__link === true;
    const linkFamilyId =
      typeof adapterSession?.__linkFamilyId === 'string'
        ? adapterSession.__linkFamilyId
        : undefined;
    const linkUserId =
      typeof adapterSession?.__linkUserId === 'string'
        ? adapterSession.__linkUserId
        : undefined;
    const linkTenantId =
      typeof adapterSession?.__linkTenantId === 'string'
        ? adapterSession.__linkTenantId
        : undefined;
    if (adapterSession) {
      delete adapterSession.__inviteToken;
      delete adapterSession.__stepUp;
      delete adapterSession.__stepUpFamilyId;
      delete adapterSession.__stepUpUserId;
      delete adapterSession.__stepUpTenantId;
      delete adapterSession.__link;
      delete adapterSession.__linkFamilyId;
      delete adapterSession.__linkUserId;
      delete adapterSession.__linkTenantId;
    }

    try {
      const verified = await adapter.authenticateRedirectCallback({
        tenantId: tx.tenantId,
        method,
        redirectUri,
        state: tx.txId,
        query,
        form,
        session: adapterSession,
      });
      if (!verified.ok) {
        return failCallback(reply);
      }

      const freshAuthOk =
        verified.identity.authenticatedAt !== undefined
          ? typeof verified.identity.authenticatedAt === 'number' &&
            Number.isFinite(verified.identity.authenticatedAt) &&
            verified.identity.authenticatedAt >= tx.createdAt - 5_000 &&
            verified.identity.authenticatedAt <= Date.now() + 5_000
          : verified.identity.reauthenticated === true;

      // C1 + R2-H2: Verified redirect-based step-up for SSO-only Owners.
      // Elevates `ownerStepUpUntil` ONLY when the fresh IdP callback resolves to the
      // exact same active Owner `userId` via immutable `UserIdentitiesStore` lookup — NEVER email fallback!
      if (isStepUp) {
        const denyStepUp = async (reason: string): Promise<FastifyReply> => {
          if (securityAudit) {
            await securityAudit.append({
              tenantId: tx.tenantId,
              action: 'auth.session.reauthenticate_denied',
              ...(stepUpUserId ? { actorId: stepUpUserId } : {}),
              outcome: 'deny',
              code: 'KB_AUTH_INVALID_CREDENTIALS',
              details: { providerId: tx.providerId, flow: 'redirect-step-up', reason },
            });
          }
          return failCallback(reply);
        };
        if (
          !stepUpFamilyId ||
          !stepUpUserId ||
          !stepUpTenantId ||
          tx.tenantId !== stepUpTenantId ||
          !userIdentities ||
          !users ||
          !sessions
        ) {
          return denyStepUp('invalid_step_up_context');
        }
        if (!freshAuthOk) {
          return denyStepUp('stale_upstream_auth');
        }
        const externalId =
          typeof verified.identity.externalId === 'string'
            ? verified.identity.externalId.trim()
            : '';
        if (!externalId) {
          return denyStepUp('missing_external_subject');
        }
        const linked = await userIdentities.findByExternalSubject(
          tx.tenantId,
          tx.providerNamespaceId,
          externalId,
        );
        if (!linked || linked.userId !== stepUpUserId) {
          return denyStepUp('identity_mismatch');
        }
        const ownerUser = await users.getById(stepUpUserId);
        if (
          !ownerUser ||
          ownerUser.tenantId !== tx.tenantId ||
          ownerUser.status !== 'active' ||
          !ownerUser.isOwner
        ) {
          return denyStepUp('owner_inactive_or_demoted');
        }
        if (!(await sessions.hasActiveFamily(stepUpFamilyId, ownerUser.userId))) {
          return denyStepUp('session_revoked');
        }
        const elevatedUntil = await markOwnerStepUp(
          kv,
          stepUpFamilyId,
          DEFAULT_OWNER_STEP_UP_TTL_MS,
          Date.now(),
          { sessions },
        );
        if (securityAudit) {
          await securityAudit.append({
            tenantId: tx.tenantId,
            action: 'auth.session.reauthenticated',
            actorId: ownerUser.userId,
            outcome: 'allow',
            details: {
              familyId: stepUpFamilyId,
              elevatedUntil,
              isOwner: true,
              providerId: tx.providerId,
              flow: 'redirect-step-up',
            },
          });
        }
        clearTxCookies(reply, cookieOpts);
        return reply.redirect(tx.returnTo, 302);
      }

      // R2-C3 + R2-H2: Verified redirect-based identity-link proof issuance.
      if (isLink) {
        const denyLink = async (reason: string): Promise<FastifyReply> => {
          if (securityAudit) {
            await securityAudit.append({
              tenantId: tx.tenantId,
              action: 'auth.session.reauthenticate_denied',
              ...(linkUserId ? { actorId: linkUserId } : {}),
              outcome: 'deny',
              code: 'KB_AUTH_INVALID_CREDENTIALS',
              details: { providerId: tx.providerId, flow: 'redirect-link', reason },
            });
          }
          return failCallback(reply);
        };
        if (
          !linkFamilyId ||
          !linkUserId ||
          !linkTenantId ||
          tx.tenantId !== linkTenantId ||
          !userIdentities ||
          !users ||
          !sessions ||
          !kv
        ) {
          return denyLink('invalid_link_context');
        }
        if (!freshAuthOk) {
          return denyLink('stale_upstream_auth');
        }
        const targetUser = await users.getById(linkUserId);
        if (!targetUser || targetUser.tenantId !== tx.tenantId || targetUser.status !== 'active') {
          return denyLink('user_inactive');
        }
        if (!(await sessions.hasActiveFamily(linkFamilyId, targetUser.userId))) {
          return denyLink('session_revoked');
        }
        const externalId =
          typeof verified.identity.externalId === 'string'
            ? verified.identity.externalId.trim()
            : '';
        if (!externalId) {
          return denyLink('missing_external_subject');
        }
        const existingSubject = await userIdentities.findByExternalSubject(
          tx.tenantId,
          tx.providerNamespaceId,
          externalId,
        );
        if (existingSubject && existingSubject.userId !== targetUser.userId) {
          clearTxCookies(reply, cookieOpts);
          return reply.code(409).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_IDENTITY_CONFLICT', {
              message: 'External identity is already linked to another user account.',
              correlationId: String(request.id),
            }),
          });
        }

        const linkProofToken = randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + IDENTITY_LINK_PROOF_TTL_MS;
        const proofRecord: IdentityLinkProofRecord = {
          tenantId: tx.tenantId,
          userId: targetUser.userId,
          familyId: linkFamilyId,
          providerNamespaceId: tx.providerNamespaceId,
          providerId: tx.providerId,
          externalId,
          ...(verified.identity.email ? { externalEmail: verified.identity.email } : {}),
          ...(verified.identity.username ? { externalUsername: verified.identity.username } : {}),
          expiresAt,
        };
        await kv.set(
          `${IDENTITY_LINK_PROOF_KV_PREFIX}${hashLinkProofToken(linkProofToken)}`,
          proofRecord,
          { ttlMs: IDENTITY_LINK_PROOF_TTL_MS },
        );
        clearTxCookies(reply, cookieOpts);
        const accept = String(request.headers.accept ?? '');
        if (accept.includes('application/json') && !accept.includes('text/html')) {
          return reply.send({ ok: true, linkProofToken, expiresAt });
        }
        return reply.redirect(appendLinkProofFragment(tx.returnTo, linkProofToken), 302);
      }

      let resolvedUserId: string;
      let resolvedUserDisplay: string;

      if (accountResolver) {
        const resolved = await accountResolver.resolve({
          tenantId: tx.tenantId,
          providerId: tx.providerId,
          providerNamespaceId: tx.providerNamespaceId,
          identity: verified.identity,
          provisioning: getProvisioning?.(tx.tenantId) ?? provisioning,
          ...(inviteToken ? { inviteToken } : {}),
        });
        resolvedUserId = resolved.user.userId;
        resolvedUserDisplay =
          resolved.user.email ||
          resolved.user.username ||
          resolved.user.displayName ||
          resolved.user.userId;
        await mintBrowserSessionForUser(reply, request, resolvedUserId, tx.tenantId);
      } else {
        const result = await userAuthService.login(
          {
            providerId: tx.providerId,
            input: {
              code: query.code ?? form?.code,
              state: tx.txId,
              query,
              form,
              session: adapterSession,
              redirectUri,
            },
          },
          tx.tenantId,
          { ip: request.ip, userAgent: request.headers['user-agent'] as string | undefined },
        );
        setSessionCookies(
          reply,
          {
            accessToken: result.access.token,
            accessTtlSec: accessTtl(result),
            refreshToken: result.refresh.token,
            refreshTtlSec: refreshTtl(result),
            csrfToken: result.csrf,
          },
          cookieOpts,
        );
        resolvedUserId = result.user.userId;
        resolvedUserDisplay = result.user.email || result.user.userId;
      }

      clearTxCookies(reply, cookieOpts);

      if (tx.flowType === 'cli-loopback') {
        const staged = await authTransactions.stageCliLoopbackConsent({
          transaction: tx,
          userId: resolvedUserId,
          userDisplayLabel: resolvedUserDisplay,
        });
        reply.setCookie(COOKIE_CLI_CONSENT, staged.consentToken, {
          path: '/auth/cli/sso',
          httpOnly: true,
          secure: cookieOpts.cookieSecure,
          sameSite: 'strict',
          maxAge: 300,
        });
        return reply.redirect(
          `/auth/cli/sso/consent?consentId=${encodeURIComponent(staged.consentId)}`,
          302,
        );
      }

      return reply.redirect(tx.returnTo, 302);
    } catch (err) {
      if (err instanceof AuthError || err instanceof GatewayAuthError) {
        return failCallback(reply, mapSafeOauthErrorReason(err));
      }
      throw err;
    }
  };

  // ── GET /auth/oauth/:id/callback ────────────────────────────────────────────
  app.get<{
    Params: { id: string };
    Querystring: Record<string, string | undefined>;
  }>(
    '/auth/oauth/:id/callback',
    {
      schema: { tags: ['Auth'], summary: 'Complete a GET redirect/OAuth login flow' },
      preHandler: rateLimitGate('cb'),
      config: { authScope: 'public' },
    },
    async (request, reply) => {
      const { id } = request.params;
      const query = request.query ?? {};

      // Legacy path when AuthTransactionStore is omitted
      if (!authTransactions) {
        const { state, code, error } = query;
        if (error || !oauthState) {
          return failCallback(reply);
        }
        const cookieState = getCookies(request)[COOKIE_OAUTH_STATE];
        if (!state || !cookieState || state !== cookieState) {
          return failCallback(reply);
        }
        const record = await oauthState.consume(state);
        if (!record || record.providerId !== id) {
          return failCallback(reply);
        }
        const host = typeof request.headers.host === 'string' ? request.headers.host : '';
        const callbackTenant = tenantResolver.resolve(host);
        if (callbackTenant !== null && callbackTenant !== record.tenantId) {
          return failCallback(reply);
        }
        const provider = getProviders().get(record.providerId);
        if (!isLegacyRedirectProvider(provider)) {
          return failCallback(reply);
        }
        const redirectUri = callbackUrl(request, record.providerId, cookieOpts.cookieSecure, publicUrl);
        try {
          const result = await userAuthService.login(
            {
              providerId: record.providerId,
              input: { code, state, session: record.session, redirectUri },
            },
            record.tenantId,
            { ip: request.ip, userAgent: request.headers['user-agent'] as string | undefined },
          );
          setSessionCookies(
            reply,
            {
              accessToken: result.access.token,
              accessTtlSec: accessTtl(result),
              refreshToken: result.refresh.token,
              refreshTtlSec: refreshTtl(result),
              csrfToken: result.csrf,
            },
            cookieOpts,
          );
          clearOAuthStateCookie(reply, cookieOpts);
          return reply.redirect(record.returnTo, 302);
        } catch (err) {
          if (err instanceof AuthError) {
            return failCallback(reply);
          }
          throw err;
        }
      }

      return completeAuthTransactionCallback(request, reply, id, 'GET', query);
    },
  );

  // ── POST /auth/oauth/:id/callback (`S-398.3`, `S-398.7`–`S-398.9`) ──────────
  if (authTransactions) {
    void app.register(async function samlPostCallbackScope(postScope) {
      postScope.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'buffer', bodyLimit: MAX_CROSS_SITE_CALLBACK_POST_BYTES },
        (_req, body, done) => {
          try {
            const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
            assertCrossSitePostBodyWithinLimit(buf);
            done(null, parseFormUrlEncoded(buf.toString('utf8')));
          } catch (err) {
            done(err as Error);
          }
        },
      );

      postScope.post<{
        Params: { id: string };
        Querystring: Record<string, string | undefined>;
        Body: Record<string, string | undefined>;
      }>(
        '/auth/oauth/:id/callback',
        {
          config: { authScope: 'public' },
          bodyLimit: MAX_CROSS_SITE_CALLBACK_POST_BYTES,
          schema: { tags: ['Auth'], summary: 'Complete a cross-site form POST SAML/OIDC login flow' },
          preHandler: rateLimitGate('cb-post'),
        },
        async (request, reply) => {
          const rawContentType = String(request.headers['content-type'] ?? '').toLowerCase();
          if (
            rawContentType &&
            !rawContentType.startsWith('application/x-www-form-urlencoded') &&
            !rawContentType.startsWith('application/json')
          ) {
            return reply.code(415).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                message: 'Callback POST requires application/x-www-form-urlencoded.',
                correlationId: String(request.id),
              }),
            });
          }

          const form =
            request.body && typeof request.body === 'object' && !Array.isArray(request.body)
              ? request.body
              : {};
          return completeAuthTransactionCallback(
            request,
            reply,
            request.params.id,
            'POST',
            request.query ?? {},
            form,
          );
        },
      );
    });
  }
}

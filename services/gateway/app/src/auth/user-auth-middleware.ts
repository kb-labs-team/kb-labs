/**
 * @module @kb-labs/gateway-app/auth/user-auth-middleware
 *
 * Fastify onRequest hook for cookie-based user authentication
 * (ADR-0020, Phase 1.16).
 *
 * Runs BEFORE the existing machine-token middleware. Also accepts a user
 * access token via `Authorization: Bearer` when no `kb_access` cookie is
 * present — this is how the CLI (which has nowhere to hold a cookie) carries
 * a human session obtained from `POST /auth/login/cli`. User and machine
 * access tokens are disambiguated by an explicit `type` claim (`'user'` vs.
 * a machine token kind), so a machine Bearer token presented here simply
 * fails `verifyUserAccessToken` and falls through to the machine middleware
 * — see the Bearer branch below.
 *
 * Four outcomes:
 *
 * - **No `kb_access` cookie, no Bearer token** — middleware is a no-op.
 *   Downstream (Bearer-based machine auth) takes over.
 * - **Cookie or Bearer present, valid, user active in correct tenant** —
 *   sets `request.userAuthContext` with `{ type, userId, tenantId,
 *   familyId }` and lets the request through.
 * - **Cookie present but invalid in any way** — returns 401 WITHOUT
 *   falling through to machine auth. A tampered cookie must not
 *   silently bypass into the Bearer path.
 * - **Bearer token present but not a valid user token** (wrong `type`,
 *   bad signature, expired) — falls through silently (no 401) so a
 *   genuine machine Bearer token still reaches the machine middleware.
 *   Only a cookie failure is a hard stop; an absent/invalid Bearer value
 *   must not block the machine-auth path from getting its own chance.
 *
 * What this middleware enforces:
 *
 * - **CD-1**: `users.getById(userId).status === 'active'`. The PDP
 *   does not see this; without an explicit check a disabled user
 *   keeps acting for up to one access TTL.
 * - **Cross-tenant guard**: `payload.tenantId ===
 *   tenantResolver(req.host)`. A cookie from tenant A presented on
 *   tenant B's subdomain is rejected.
 */

import type { FastifyRequest, FastifyReply, FastifyError } from 'fastify';
import type { UsersStore, SessionsStore, ApiTokensStore, PlatformAppsStore, JwtConfig, TenantResolver, IPolicyDecisionPoint } from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { verifyUserAccessToken, verifyCsrfToken } from '@kb-labs/gateway-auth';
import { COOKIE_ACCESS, COOKIE_CSRF } from './user-cookies.js';
import { authRejectionEnvelope, extractBearerToken, gatewayRequestUrl, type AuthRejectionReason } from './tokens.js';

export interface UserAuthContext {
  type: 'user';
  source: 'cookie' | 'bearer' | 'api-token';
  userId: string;
  tenantId: string;
  familyId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    userAuthContext?: UserAuthContext;
  }
}

export interface UserAuthMiddlewareDeps {
  users: UsersStore;
  sessions: SessionsStore;
  apiTokens?: ApiTokensStore;
  platformApps?: PlatformAppsStore;
  pdp: IPolicyDecisionPoint;
  tenantResolver: TenantResolver;
  jwtConfig: JwtConfig;
}

const sendUnauthorized = (
  request: FastifyRequest,
  reply: FastifyReply,
  reason: AuthRejectionReason,
) => {
  request.log.warn({ event: 'gateway.auth.rejected', requestId: String(request.id), reason }, 'Gateway authentication rejected');
  return reply.code(401).send({ ok: false, error: authRejectionEnvelope(reason, gatewayRequestUrl(request), String(request.id)) });
};

export const createUserAuthMiddleware = (deps: UserAuthMiddlewareDeps) => {
  return async function userAuthMiddleware(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void | FastifyError> {
    const cookies = (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
    const cookieToken = cookies?.[COOKIE_ACCESS];
    const bearerToken = cookieToken ? undefined : extractBearerToken(request.headers.authorization);
    const token = cookieToken ?? bearerToken;
    if (!token) {
      // No user cookie, no Bearer token — let machine middleware handle it.
      return;
    }

    if (!cookieToken && bearerToken?.startsWith('kbl_app_')) {
      const appRecord = await deps.platformApps?.findActive(bearerToken);
      if (!appRecord) {return sendUnauthorized(request, reply, 'invalid');}
      const hostHeader = request.headers['host'];
      const resolvedTenant = deps.tenantResolver.resolve(typeof hostHeader === 'string' ? hostHeader : undefined);
      if (resolvedTenant !== null && resolvedTenant !== appRecord.tenantId) {
        return sendUnauthorized(request, reply, 'invalid');
      }
      request.authContext = {
        type: 'machine',
        source: 'platform-app',
        userId: appRecord.appId,
        appId: appRecord.appId,
        tokenId: appRecord.appId,
        namespaceId: appRecord.tenantId,
        projectId: appRecord.projectId,
        tier: 'free',
        permissions: [],
      };
      return;
    }

    const apiToken = deps.apiTokens && !cookieToken ? await deps.apiTokens.findActive(token) : null;
    if (apiToken) {
      const user = await deps.users.getById(apiToken.userId);
      if (!user || user.status !== 'active') {return sendUnauthorized(request, reply, 'inactive');}
      const resolvedTenant = deps.tenantResolver.resolve(typeof request.headers.host === 'string' ? request.headers.host : undefined);
      if (resolvedTenant !== null && resolvedTenant !== apiToken.tenantId) {return sendUnauthorized(request, reply, 'invalid');}
      request.userAuthContext = { type: 'user', source: 'api-token', userId: apiToken.userId, tenantId: apiToken.tenantId, familyId: apiToken.tokenId };
      const permissions = await deps.pdp.enumeratePermissions({ userId: apiToken.userId, tenantId: apiToken.tenantId, type: 'user' });
      request.authContext = { type: 'user', source: 'api-token', userId: apiToken.userId, tokenId: apiToken.tokenId, namespaceId: apiToken.tenantId, tier: 'free', permissions };
      return;
    }

    const verification = await verifyUserAccessToken(token, deps.jwtConfig);
    if (!verification.ok) {
      if (cookieToken) {
        // A tampered/expired cookie must not silently fall through.
        return sendUnauthorized(request, reply, verification.reason);
      }
      // Bearer token present but not a valid user token (e.g. a machine
      // JWT, which carries a different `type` claim) — fall through so
      // the machine middleware gets a chance to verify it instead.
      return;
    }
    const payload = verification.payload;

    // Cross-tenant guard. The cookie alone doesn't tell us "which
    // tenant origin" the browser thinks it's on — we re-derive from
    // Host so a stolen cookie cannot be presented on another tenant.
    //
    // Guard fires only when the Host resolves to a known tenant. When
    // resolvedTenant is null (localhost, raw IP, development, E2E), the
    // request is not subdomain-routed and we cannot enforce per-tenant
    // isolation — let it through. An attacker cannot fake a legitimate
    // tenant subdomain without also controlling DNS / TLS, so the guard
    // only needs to activate when the resolver returns a concrete slug.
    const hostHeader = request.headers['host'];
    const resolvedTenant = deps.tenantResolver.resolve(
      typeof hostHeader === 'string' ? hostHeader : undefined,
    );
    if (resolvedTenant !== null && resolvedTenant !== payload.tenantId) {
      return sendUnauthorized(request, reply, 'invalid');
    }

    // CD-1: explicit user.status check on every request. Without this
    // a disabled user keeps acting for the remaining access TTL.
    const user = await deps.users.getById(payload.userId);
    if (!user || user.status !== 'active') {
      return sendUnauthorized(request, reply, 'inactive');
    }
    if (!(await deps.sessions.hasActiveFamily(payload.familyId, payload.userId))) {
      return sendUnauthorized(request, reply, 'revoked');
    }

    request.userAuthContext = {
      type: 'user',
      source: cookieToken ? 'cookie' : 'bearer',
      userId: payload.userId,
      tenantId: payload.tenantId,
      familyId: payload.familyId,
    };
    const permissions = await deps.pdp.enumeratePermissions({ userId: payload.userId, tenantId: payload.tenantId, type: 'user' });
    // Unsafe browser requests need the same double-submit check as auth
    // mutations before they can exercise human-only approvals.
    const csrfHeader = request.headers['x-csrf-token'];
    const browserVerified = Boolean(cookieToken) &&
      (['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
        verifyCsrfToken(cookies?.[COOKIE_CSRF], typeof csrfHeader === 'string' ? csrfHeader : undefined));
    const authContext: AuthContext = {
      type: 'user',
      ...(browserVerified ? { source: 'browser-session' as const } : {}),
      userId: payload.userId,
      tokenId: payload.jti,
      namespaceId: payload.tenantId,
      tier: 'free',
      permissions,
    };
    request.authContext = authContext;
  };
};

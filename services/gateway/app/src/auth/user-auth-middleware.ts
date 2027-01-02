/**
 * @module @kb-labs/gateway-app/auth/user-auth-middleware
 *
 * Fastify onRequest hook for human cookie/CLI Bearer authentication,
 * scoped `kbl_pat_*` `PatPrincipal` authentication, `kbl_app_*` `PlatformAppPrincipal`,
 * and socket-CIDR trusted reverse-proxy `request` authentication (ADR-0020 + ADR-0063).
 */

import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AuthenticatedPrincipal,
  HumanAssurance,
  HumanPrincipal,
  PatPrincipal,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import type { IKVStore } from '@kb-labs/core-platform/adapters';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  GatewayAuthError,
  authenticateTrustedProxyRequest,
  inspectProxyIdentityHeaders,
  isTrustedProxyRemoteAddress,
  issueCsrfToken,
  verifyCsrfToken,
  verifyUserAccessToken,
  type AccountProvisioningConfig,
  type AccountResolver,
  type ApiTokenRealm,
  type ApiTokensStore,
  type AuthProviderInstancesStore,
  type IPolicyDecisionPoint,
  type JwtConfig,
  type PlatformAppsStore,
  type ProviderRegistry,
  type SessionsStore,
  type TenantResolver,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { readSessionAssuranceMeta, readSessionStepUp } from './session-assurance.js';
import { configuredPublicOrigin } from '../project-origin.js';
import {
  authRejectionEnvelope,
  extractBearerToken,
  gatewayRequestUrl,
  type AuthRejectionReason,
} from './tokens.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from './user-cookies.js';

export interface UserAuthContext {
  type: 'user';
  source: 'cookie' | 'bearer' | 'api-token' | 'proxy';
  userId: string;
  tenantId: string;
  familyId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    userAuthContext?: UserAuthContext;
    principal?: AuthenticatedPrincipal;
  }
}

export interface UserAuthMiddlewareDeps {
  users: UsersStore;
  sessions: SessionsStore;
  apiTokens?: ApiTokensStore;
  platformApps?: PlatformAppsStore;
  pdp: IPolicyDecisionPoint;
  tenantResolver: TenantResolver;
  bootstrapTenantId?: string;
  jwtConfig: JwtConfig;
  kv?: IKVStore;
  getProviders?: () => ProviderRegistry;
  providers?: ProviderRegistry;
  accountResolver?: AccountResolver;
  authProviderInstances?: AuthProviderInstancesStore;
  trustedProxyCidrs?: readonly string[];
  provisioning?: AccountProvisioningConfig;
  getProvisioning?: (tenantId?: string) => AccountProvisioningConfig;
  ensureAuthConfigFresh?: (tenantId: string) => Promise<unknown>;
  cookieSecure?: boolean;
  /** Operator-configured public URL; accepted as a valid Origin behind host-rewriting proxies. */
  publicUrl?: string;
}

function isUnifiedPdp(pdp: IPolicyDecisionPoint | null | undefined): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(pdp && 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function');
}

function resolveEffectiveRequestProto(request: FastifyRequest): 'http' | 'https' {
  if (request.protocol === 'https') {
    return 'https';
  }
  const forwarded = request.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string') {
    const first = forwarded.split(',')[0]?.trim().toLowerCase();
    if (first === 'https') {
      return 'https';
    }
  }
  return 'http';
}

export function hasDuplicateAuthorizationHeader(rawHeaders?: readonly string[]): boolean {
  if (!rawHeaders || rawHeaders.length === 0) {
    return false;
  }
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === 'authorization') {
      count += 1;
      if (count > 1) {
        return true;
      }
    }
  }
  return false;
}

export interface AuthenticatePatResult {
  readonly ok: boolean;
  readonly handled: boolean;
}

/**
 * Canonical fail-closed Personal Access Token (`kbl_pat_*`) authentication
 * shared across local HTTP, secured HTTP, and WebSocket entrypoints.
 *
 * Enforces:
 *  - Realm isolation (`local` vs `secured`).
 *  - Unified PDP availability (never falls back to unconstrained legacy enumeration).
 *  - Owner user active check and tenant mismatch check (secured rejects `'local'`).
 *  - Populates `request.principal`, `request.userAuthContext`, and `request.authContext`.
 */
export async function authenticatePatRequest(
  token: string,
  request: FastifyRequest,
  reply: FastifyReply,
  deps: Pick<UserAuthMiddlewareDeps, 'apiTokens' | 'users' | 'pdp' | 'tenantResolver'>,
  realm: ApiTokenRealm,
): Promise<AuthenticatePatResult> {
  if (!deps.apiTokens || !isUnifiedPdp(deps.pdp)) {
    void reply.code(503).send({
      ok: false,
      error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
        message: 'Token authentication dependencies are unavailable.',
        correlationId: String(request.id),
      }),
    });
    return { ok: false, handled: true };
  }

  const apiToken = await deps.apiTokens.findActive(token, { realm });
  if (!apiToken) {
    void sendUnauthorized(request, reply, 'invalid');
    return { ok: false, handled: true };
  }
  if (realm === 'secured' && apiToken.tenantId === 'local') {
    void sendUnauthorized(request, reply, 'invalid');
    return { ok: false, handled: true };
  }
  if (realm === 'local' && apiToken.tenantId !== 'local') {
    void sendUnauthorized(request, reply, 'invalid');
    return { ok: false, handled: true };
  }

  const user = await deps.users.getById(apiToken.userId);
  if (!user || user.status !== 'active') {
    void sendUnauthorized(request, reply, 'inactive');
    return { ok: false, handled: true };
  }

  if (realm === 'secured') {
    const resolvedTenant = deps.tenantResolver.resolve(
      typeof request.headers.host === 'string' ? request.headers.host : undefined,
    );
    if (resolvedTenant !== null && resolvedTenant !== apiToken.tenantId) {
      void sendUnauthorized(request, reply, 'invalid');
      return { ok: false, handled: true };
    }
  }

  const patPrincipal: PatPrincipal = {
    kind: 'pat',
    tokenId: apiToken.tokenId,
    ownerUserId: apiToken.userId,
    tenantId: apiToken.tenantId,
    allowedProjectIds: apiToken.allowedProjectIds ?? null,
    allowedPermissions: apiToken.allowedPermissions ?? null,
    assurance: 'none',
  };

  const scoped = await deps.pdp.enumerateScopedPermissions(patPrincipal);

  request.principal = patPrincipal;
  request.userAuthContext = {
    type: 'user',
    source: 'api-token',
    userId: apiToken.userId,
    tenantId: apiToken.tenantId,
    familyId: apiToken.tokenId,
  };
  request.authContext = {
    type: 'user',
    source: 'api-token',
    assurance: 'none',
    userId: apiToken.userId,
    tokenId: apiToken.tokenId,
    namespaceId: apiToken.tenantId,
    tier: 'free',
    permissions: scoped.permissions,
    ...(scoped.policyRevision !== undefined ? { policyRevision: scoped.policyRevision } : {}),
    ...(scoped.authorityValidUntil !== undefined
      ? { authorityValidUntil: scoped.authorityValidUntil }
      : {}),
    ...(apiToken.allowedProjectIds !== undefined && apiToken.allowedProjectIds !== null
      ? { patAllowedProjectIds: [...apiToken.allowedProjectIds] }
      : {}),
    ...(apiToken.allowedPermissions !== undefined && apiToken.allowedPermissions !== null
      ? { patAllowedPermissions: [...apiToken.allowedPermissions] }
      : {}),
  };
  return { ok: true, handled: true };
}

const sendUnauthorized = (
  request: FastifyRequest,
  reply: FastifyReply,
  reason: AuthRejectionReason,
) => {
  request.log.warn(
    { event: 'gateway.auth.rejected', requestId: String(request.id), reason },
    'Gateway authentication rejected',
  );
  return reply.code(401).send({
    ok: false,
    error: authRejectionEnvelope(reason, gatewayRequestUrl(request), String(request.id)),
  });
};

const sendForbidden = (
  request: FastifyRequest,
  reply: FastifyReply,
  permission: string,
  message: string,
) => {
  return reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission },
      message,
      correlationId: String(request.id),
    }),
  });
};

export const createUserAuthMiddleware = (deps: UserAuthMiddlewareDeps) => {
  return async function userAuthMiddleware(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void | FastifyError> {
    if (hasDuplicateAuthorizationHeader(request.raw.rawHeaders)) {
      return sendUnauthorized(request, reply, 'invalid');
    }
    const cookies = (
      request as FastifyRequest & { cookies?: Record<string, string | undefined> }
    ).cookies;
    const cookieToken = cookies?.[COOKIE_ACCESS];
    const bearerToken = extractBearerToken(request.headers.authorization);

    const activeProviders = deps.getProviders?.() ?? deps.providers;
    const requestAdapters = activeProviders?.listRequestAdapters() ?? [];
    const claimedProxyHeaders = activeProviders?.claimedIdentityHeaderNames() ?? [];

    // ── Trusted Reverse-Proxy `request` flow (`S-398.6`, `S-398.13`–`S-398.15`) ──
    if (claimedProxyHeaders.length > 0) {
      const inspection = inspectProxyIdentityHeaders(request.headers, claimedProxyHeaders);
      if (!inspection.ok) {
        return sendUnauthorized(request, reply, 'invalid');
      }
      if (inspection.present) {
        const trustedCidrs = deps.trustedProxyCidrs ?? [];
        const peerIp = request.raw.socket?.remoteAddress;
        if (!isTrustedProxyRemoteAddress(peerIp, trustedCidrs)) {
          // Untrusted peer attempting to supply proxy identity headers -> 401 (`S-398.6`)
          return sendUnauthorized(request, reply, 'invalid');
        }

        if (deps.accountResolver && requestAdapters.length > 0) {
          // Check if a simultaneous cookie or Bearer credential is ALSO present (`S-398.14`)
          let concurrentUserId: string | undefined;
          if (cookieToken) {
            const cv = await verifyUserAccessToken(cookieToken, deps.jwtConfig);
            if (!cv.ok) {
              return sendUnauthorized(request, reply, cv.reason);
            }
            const cu = await deps.users.getById(cv.payload.userId);
            if (!cu || cu.status !== 'active') {
              return sendUnauthorized(request, reply, 'inactive');
            }
            if (!(await deps.sessions.hasActiveFamily(cv.payload.familyId, cv.payload.userId))) {
              return sendUnauthorized(request, reply, 'revoked');
            }
            concurrentUserId = cv.payload.userId;
          } else if (bearerToken) {
            if (bearerToken.startsWith('kbl_pat_') && deps.apiTokens) {
              const pat = await deps.apiTokens.findActive(bearerToken, { realm: 'secured' });
              if (!pat || pat.tenantId === 'local') {
                return sendUnauthorized(request, reply, 'invalid');
              }
              concurrentUserId = pat.userId;
            } else {
              const bv = await verifyUserAccessToken(bearerToken, deps.jwtConfig);
              if (!bv.ok) {
                return sendUnauthorized(request, reply, 'invalid');
              }
              concurrentUserId = bv.payload.userId;
            }
          }

          const hostHeader = typeof request.headers.host === 'string' ? request.headers.host : undefined;
          const resolvedTenant = deps.tenantResolver.resolve(hostHeader);
          const tenantId = resolvedTenant ?? deps.bootstrapTenantId ?? 'default';
          const proto = resolveEffectiveRequestProto(request);
          const expectedOrigin = `${proto}://${hostHeader ?? 'localhost'}`;
          const csrfHeader =
            typeof request.headers['x-csrf-token'] === 'string'
              ? request.headers['x-csrf-token']
              : undefined;
          const isUnsafeMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(
            request.method.toUpperCase(),
          );

          for (const adapter of requestAdapters) {
            const adapterInspection = inspectProxyIdentityHeaders(
              request.headers,
              adapter.identityHeaderNames,
            );
            if (!adapterInspection.ok) {
              return sendUnauthorized(request, reply, 'invalid');
            }
            if (!adapterInspection.present) {
              continue;
            }

            const inst = deps.authProviderInstances
              ? await deps.authProviderInstances.getByProviderId(tenantId, adapter.id)
              : null;
            const providerNamespaceId = inst?.providerNamespaceId ?? `${tenantId}:${adapter.id}`;

            try {
              const proxyAuth = await authenticateTrustedProxyRequest({
                adapter,
                providerNamespaceId,
                tenantId,
                trustedProxyCidrs: trustedCidrs,
                request: {
                  tenantId,
                  remoteAddress: peerIp,
                  method: request.method,
                  url: request.url,
                  headers: request.headers,
                  protocol: proto,
                },
                accountResolver: deps.accountResolver,
                provisioning: deps.getProvisioning?.(tenantId) ?? deps.provisioning,
                ...(concurrentUserId !== undefined
                  ? { concurrentAuthenticatedUserId: concurrentUserId }
                  : {}),
                ...(isUnsafeMethod
                  ? {
                      enforceBrowserCsrf: {
                        expectedOrigin,
                        csrfCookie: cookies?.[COOKIE_CSRF],
                        csrfHeader,
                      },
                    }
                  : {}),
              });

              if (proxyAuth) {
                if (!isUnsafeMethod && !cookies?.[COOKIE_CSRF] && typeof reply.setCookie === 'function') {
                  reply.setCookie(COOKIE_CSRF, issueCsrfToken(), {
                    httpOnly: false,
                    secure: deps.cookieSecure ?? false,
                    sameSite: 'strict',
                    path: '/',
                  });
                }

                const scoped = isUnifiedPdp(deps.pdp)
                  ? await deps.pdp.enumerateScopedPermissions(proxyAuth.principal)
                  : {
                      permissions: await deps.pdp.enumeratePermissions({
                        userId: proxyAuth.userId,
                        tenantId,
                        type: 'user',
                      }),
                      policyRevision: proxyAuth.policyRevision,
                      authorityValidUntil: undefined,
                    };

                request.principal = proxyAuth.principal;
                request.userAuthContext = {
                  type: 'user',
                  source: 'proxy',
                  userId: proxyAuth.userId,
                  tenantId,
                  familyId: providerNamespaceId,
                };
                request.authContext = {
                  type: 'user',
                  source: 'proxy-session',
                  assurance: 'none',
                  userId: proxyAuth.userId,
                  tokenId: providerNamespaceId,
                  namespaceId: tenantId,
                  tier: 'free',
                  permissions: scoped.permissions,
                  ...(scoped.policyRevision !== undefined
                    ? { policyRevision: scoped.policyRevision }
                    : {}),
                  ...(scoped.authorityValidUntil !== undefined
                    ? { authorityValidUntil: scoped.authorityValidUntil }
                    : {}),
                };
                return;
              }
            } catch (err) {
              if (err instanceof GatewayAuthError) {
                if (err.code === 'KB_AUTH_CONFIG_SYNC_FAILED') {
                  return reply.code(503).send({
                    ok: false,
                    error: createErrorEnvelope('KB_AUTH_CONFIG_SYNC_FAILED', {
                      message: err.message,
                      correlationId: String(request.id),
                    }),
                  });
                }
                if (err.code === 'KB_AUTH_FORBIDDEN') {
                  return sendForbidden(request, reply, 'csrf', err.message);
                }
                return sendUnauthorized(request, reply, 'invalid');
              }
              throw err;
            }
          }

          return sendUnauthorized(request, reply, 'invalid');
        }
      }
    }

    const effectiveBearer = cookieToken ? undefined : bearerToken;
    const token = cookieToken ?? effectiveBearer;
    if (!token) {
      return;
    }

    // ── Platform App (`kbl_app_*`) ───────────────────────────────────────────
    if (!cookieToken && effectiveBearer?.startsWith('kbl_app_')) {
      const appRecord = await deps.platformApps?.findActive(effectiveBearer);
      if (!appRecord) {
        return sendUnauthorized(request, reply, 'invalid');
      }
      const hostHeader = request.headers.host;
      const resolvedTenant = deps.tenantResolver.resolve(
        typeof hostHeader === 'string' ? hostHeader : undefined,
      );
      if (resolvedTenant !== null && resolvedTenant !== appRecord.tenantId) {
        return sendUnauthorized(request, reply, 'invalid');
      }
      request.principal = {
        kind: 'platform-app',
        appId: appRecord.appId,
        tenantId: appRecord.tenantId,
        tokenId: appRecord.appId,
        ...(appRecord.projectId ? { projectId: appRecord.projectId } : {}),
        allowedPermissions: [],
      };
      request.authContext = {
        type: 'machine',
        source: 'platform-app',
        assurance: 'none',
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

    // ── Personal API Token (`kbl_pat_*`, `PatPrincipal` `S-400.4`, `S-401.6`, `S-401.8`) ──
    if (!cookieToken && effectiveBearer?.startsWith('kbl_pat_')) {
      await authenticatePatRequest(effectiveBearer, request, reply, deps, 'secured');
      return;
    }

    // ── Human Cookie / CLI Bearer JWT ────────────────────────────────────────
    const verification = await verifyUserAccessToken(token, deps.jwtConfig);
    if (!verification.ok) {
      if (cookieToken) {
        return sendUnauthorized(request, reply, verification.reason);
      }
      return;
    }
    const payload = verification.payload;

    const hostHeader = request.headers.host;
    const resolvedTenant = deps.tenantResolver.resolve(
      typeof hostHeader === 'string' ? hostHeader : undefined,
    );
    if (resolvedTenant !== null && resolvedTenant !== payload.tenantId) {
      return sendUnauthorized(request, reply, 'invalid');
    }

    const user = await deps.users.getById(payload.userId);
    if (!user || user.status !== 'active') {
      return sendUnauthorized(request, reply, 'inactive');
    }
    const family = await deps.sessions.getFamily(payload.familyId);
    if (!family || family.userId !== payload.userId) {
      return sendUnauthorized(request, reply, 'revoked');
    }

    const now = Date.now();
    if (typeof family.absoluteExpiresAt === 'number' && family.absoluteExpiresAt <= now) {
      return sendUnauthorized(request, reply, 'expired');
    }

    // H1 / M4: never infer session surface solely from credential transport (cookie vs Bearer).
    // If both the persisted family and JWT carry a surface, they must match.
    if (family.surface && payload.sfc && family.surface !== payload.sfc) {
      return sendUnauthorized(request, reply, 'invalid');
    }
    const authoritativeSurface = family.surface ?? payload.sfc;

    const stepUpFromFamily =
      typeof family.ownerStepUpUntil === 'number' && family.ownerStepUpUntil > now;
    const stepUpFromKv = stepUpFromFamily
      ? null
      : await readSessionStepUp(deps.kv, payload.familyId, now);
    const hasOwnerStepUp = Boolean(user.isOwner && (stepUpFromFamily || stepUpFromKv !== null));

    const recoveryMeta =
      authoritativeSurface === undefined
        ? await readSessionAssuranceMeta(deps.kv, payload.familyId, now)
        : null;
    const isRecoverySession =
      authoritativeSurface === 'recovery' || recoveryMeta?.kind === 'recovery';

    const csrfHeader = request.headers['x-csrf-token'];
    const isSafeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase());
    const rawOrigin = request.headers.origin;
    const hasOrigin = rawOrigin !== undefined;
    const originHeader = typeof rawOrigin === 'string' ? rawOrigin : undefined;
    const rawSecFetchSite = request.headers['sec-fetch-site'];
    const hasSecFetchSite = rawSecFetchSite !== undefined;
    const secFetchSite = typeof rawSecFetchSite === 'string' ? rawSecFetchSite : undefined;
    const publicOrigin = configuredPublicOrigin(deps.publicUrl);
    let originMatches = false;
    if (originHeader !== undefined) {
      if (publicOrigin && originHeader === publicOrigin) {
        originMatches = true;
      } else if (typeof hostHeader === 'string') {
        try {
          const expected = new URL(`${resolveEffectiveRequestProto(request)}://${hostHeader}`).origin;
          originMatches = originHeader === expected;
        } catch {
          originMatches = false;
        }
      } else {
        originMatches = false;
      }
    }

    const csrfValid =
      isSafeMethod ||
      verifyCsrfToken(
        cookies?.[COOKIE_CSRF],
        typeof csrfHeader === 'string' ? csrfHeader : undefined,
      );

    // Fail closed with 403 for all cookie-authenticated unsafe mutations
    // (browser, CLI-in-cookie, recovery, unclassified legacy) when Origin,
    // Sec-Fetch-Site, or double-submit CSRF fails validation.
    if (cookieToken && !isSafeMethod) {
      if (hasOrigin && !originMatches) {
        return sendForbidden(
          request,
          reply,
          'csrf',
          'Cross-origin cookie-authenticated mutation rejected.',
        );
      }
      if (hasSecFetchSite && secFetchSite !== 'same-origin') {
        return sendForbidden(
          request,
          reply,
          'csrf',
          'Cross-site cookie-authenticated mutation rejected.',
        );
      }
      if (!csrfValid) {
        return sendForbidden(
          request,
          reply,
          'csrf',
          'Missing or invalid CSRF token.',
        );
      }
    }

    let sameOriginOk: boolean;
    if (hasOrigin) {
      sameOriginOk = originMatches;
    } else if (isSafeMethod) {
      sameOriginOk = true;
    } else {
      // H1: for unsafe browser mutations with absent Origin, require explicit Sec-Fetch-Site: same-origin.
      sameOriginOk = secFetchSite === 'same-origin';
    }
    if (sameOriginOk && hasSecFetchSite && !isSafeMethod) {
      sameOriginOk = secFetchSite === 'same-origin';
    }

    const browserVerified = Boolean(cookieToken) && sameOriginOk && csrfValid;

    let authSource: AuthContext['source'];
    let assurance: HumanAssurance;

    if (authoritativeSurface === 'cli') {
      // A CLI-issued JWT presented as a cookie must NEVER gain browser-operator assurance (`H1`).
      authSource = 'cli-session';
      assurance = hasOwnerStepUp ? 'owner-reauthenticated' : 'human-session';
    } else if (isRecoverySession) {
      // Immutable recovery provenance (`M4`) — never converted into ordinary browser-session,
      // and NEVER granted `owner-reauthenticated` without an active step-up deadline (`R2-H3`).
      if (cookieToken) {
        authSource = browserVerified ? 'recovery-session' : undefined;
        assurance = browserVerified && hasOwnerStepUp ? 'owner-reauthenticated' : 'none';
      } else {
        authSource = 'recovery-session';
        assurance = hasOwnerStepUp ? 'owner-reauthenticated' : 'none';
      }
    } else if (authoritativeSurface === undefined) {
      // Conservative handling for legacy unclassified session families (`R2-M3`):
      // never elevate to `browser-operator` or `owner-reauthenticated` on cookie presentation.
      authSource = undefined;
      assurance = 'human-session';
    } else if (cookieToken) {
      if (browserVerified) {
        authSource = 'browser-session';
        assurance = hasOwnerStepUp ? 'owner-reauthenticated' : 'browser-operator';
      } else {
        authSource = undefined;
        assurance = 'none';
      }
    } else {
      authSource = 'cli-session';
      assurance = hasOwnerStepUp ? 'owner-reauthenticated' : 'human-session';
    }

    const humanPrincipal: HumanPrincipal = {
      kind: 'human',
      userId: payload.userId,
      tenantId: payload.tenantId,
      sessionFamilyId: payload.familyId,
      tokenId: payload.jti,
      ...(authSource === 'browser-session' ||
      authSource === 'cli-session' ||
      authSource === 'recovery-session'
        ? { source: authSource }
        : {}),
      assurance,
      isOwner: Boolean(user.isOwner),
    };

    const scoped = isUnifiedPdp(deps.pdp)
      ? await deps.pdp.enumerateScopedPermissions(humanPrincipal)
      : {
          permissions: await deps.pdp.enumeratePermissions({
            userId: payload.userId,
            tenantId: payload.tenantId,
            type: 'user',
          }),
          policyRevision: undefined,
          authorityValidUntil: undefined,
        };

    request.principal = humanPrincipal;
    request.userAuthContext = {
      type: 'user',
      source: cookieToken ? 'cookie' : 'bearer',
      userId: payload.userId,
      tenantId: payload.tenantId,
      familyId: payload.familyId,
    };

    const authContext: AuthContext = {
      type: 'user',
      ...(authSource ? { source: authSource } : {}),
      assurance,
      userId: payload.userId,
      tokenId: payload.jti,
      ...(payload.familyId ? { sessionFamilyId: payload.familyId } : {}),
      namespaceId: payload.tenantId,
      tier: 'free',
      permissions: scoped.permissions,
      ...(scoped.policyRevision !== undefined ? { policyRevision: scoped.policyRevision } : {}),
      ...(scoped.authorityValidUntil !== undefined
        ? { authorityValidUntil: scoped.authorityValidUntil }
        : {}),
    };
    request.authContext = authContext;
  };
};

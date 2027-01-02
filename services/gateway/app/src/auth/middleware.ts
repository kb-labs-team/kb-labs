import type { FastifyRequest, FastifyReply } from 'fastify';
import { createErrorEnvelope, type ICache } from '@kb-labs/core-platform';
import {
  forwardedIdentityHeaders,
  readForwardedIdentity,
  stripForwardedIdentityHeaders,
  type AuthContext,
} from '@kb-labs/gateway-contracts';
import {
  inspectProxyIdentityHeaders,
  isTrustedProxyRemoteAddress,
  stripUntrustedProxyHeaders,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import {
  authRejectionEnvelope,
  gatewayRequestUrl,
  resolveToken,
  extractBearerToken,
  type HostTokenResolver,
} from './tokens.js';
import {
  authenticatePatRequest,
  createUserAuthMiddleware,
  hasDuplicateAuthorizationHeader,
  type UserAuthMiddlewareDeps,
} from './user-auth-middleware.js';
import { isGatewayPath } from '../routes/path-classification.js';
import {
  hasDuplicateHostHeader,
  hasForwardingHeader,
  isLocalOperatorRequest,
  isSplitPortLocalStudioOrigin,
  isVerifiedLocalOperatorRequest,
} from './health-route.js';

export const LOCAL_ADMIN_CONTEXT: AuthContext = {
  type: 'machine',
  userId: 'local-admin',
  namespaceId: 'local',
  tier: 'enterprise',
  permissions: [WILDCARD_PERMISSION, ...Object.values(PERMISSIONS)],
};

const PUBLIC_ROUTES = new Map<string, ReadonlySet<string>>([
  ['/health', new Set(['GET', 'HEAD'])],
  ['/health/adapters', new Set(['GET', 'HEAD'])],
  ['/health/identity', new Set(['GET', 'HEAD'])],
  // The route has its own loopback-peer, loopback-Host, and no-forwarding-header guard.
  ['/health/auth', new Set(['GET', 'HEAD'])],
  ['/ready', new Set(['GET', 'HEAD'])],
  ['/', new Set(['GET', 'HEAD'])],
  ['/login', new Set(['GET', 'HEAD'])],
  ['/recover', new Set(['GET', 'HEAD'])],
  ['/device', new Set(['GET', 'HEAD'])],
  ['/favicon.ico', new Set(['GET', 'HEAD'])],
  ['/mf-manifest.json', new Set(['GET', 'HEAD'])],
  ['/studio', new Set(['GET', 'HEAD'])],
  ['/auth/token', new Set(['POST'])],
  ['/auth/refresh', new Set(['POST'])],
  ['/auth/login', new Set(['POST'])],
  ['/auth/login/cli', new Set(['POST'])],
  ['/auth/refresh/cli', new Set(['POST'])],
  ['/auth/logout/cli', new Set(['POST'])],
  ['/auth/activate', new Set(['POST'])],
  ['/auth/invites/inspect', new Set(['POST'])],
  ['/auth/invites/start-sso', new Set(['POST'])],
  ['/auth/password/reset', new Set(['POST'])],
  ['/auth/recover', new Set(['POST'])],
  ['/auth/providers', new Set(['GET'])],
  ['/auth/cli/sso/start', new Set(['POST'])],
  ['/auth/cli/sso/exchange', new Set(['POST'])],
  ['/auth/device/start', new Set(['POST'])],
  ['/auth/device/poll', new Set(['POST'])],
  ['/api/v1/platform/mcp/oauth/client-metadata.json', new Set(['GET', 'HEAD'])],
  ['/api/v1/platform/mcp/oauth/callback', new Set(['GET'])],
  ['/.well-known/security.txt', new Set(['GET', 'HEAD'])],
]);

type WebhookManifest = { pluginId: string; manifest: ManifestV3 };

const PUBLIC_SIGNUP_ROUTES = new Map<string, ReadonlySet<string>>([
  ['/auth/signup', new Set(['POST'])],
  ['/auth/recover/code', new Set(['POST'])],
  ['/auth/hub/login', new Set(['POST'])],
]);

export function isPlatformPublicRoute(
  method: string,
  routePath: string,
  options: { readonly authEnabled?: boolean; readonly publicSignupEnabled?: boolean } = {},
): boolean {
  const authEnabled = options.authEnabled ?? true;
  if (PUBLIC_ROUTES.get(routePath)?.has(method)) { return true; }
  if (options.publicSignupEnabled === true && PUBLIC_SIGNUP_ROUTES.get(routePath)?.has(method)) {
    return true;
  }
  if (['GET', 'HEAD'].includes(method) && isRegistryPublicReadRoute(routePath)) { return true; }
  const oauthSegments = routePath.split('/').filter(Boolean);
  if (oauthSegments[0] === 'auth' && oauthSegments[1] === 'oauth' && oauthSegments.length === 4) {
    const action = oauthSegments[3] ?? '';
    if (action === 'start' && method === 'GET') { return true; }
    if (action === 'callback' && (method === 'GET' || method === 'POST')) { return true; }
  }
  if (['GET', 'HEAD'].includes(method)) {
    if (/^\/(?:assets|static|studio\/assets)\/[^/]+(?:\/[^/]+)*\.[a-z0-9]{1,8}$/i.test(routePath)) {
      return true;
    }
    // S-402.9: plugin widget bundles are NEVER unauthenticated in secured mode!
    if (!authEnabled && routePath.startsWith('/plugins/') && /\/widgets\/[^/]+\.[a-z0-9]{1,8}$/i.test(routePath)) {
      return true;
    }
  }
  return false;
}

function isRegistryPublicReadRoute(routePath: string): boolean {
  const path = routePath.replace(/\/+$/, '') || '/';
  const publicReads = '(?:resolve|packages|packages/[^/]+/[^/]+(?:/stats|/channels|/versions|/[^/]+/tarball)?)';
  const apiReads = `api/v1/${publicReads}`;
  return new RegExp(`^/api/v1/registry/${publicReads}$`).test(path) ||
    new RegExp(`^/api/v1/marketplace-registry/${apiReads}$`).test(path) ||
    new RegExp(`^/api/v1/projects/[^/]+/marketplace-registry/${apiReads}$`).test(path);
}

function isStudioFallbackRoute(routePath: string): boolean {
  return !isGatewayPath(routePath) && !routePath.slice(1).includes('.');
}

export function isDeclaredWebhookRoute(method: string, routePath: string, manifests: WebhookManifest[]): boolean {
  if (method !== 'POST') { return false; }
  const parts = routePath.split('/').filter(Boolean);
  if (parts[0] !== 'webhooks' || (parts.length !== 3 && parts.length !== 4)) { return false; }
  let pluginId: string;
  try { pluginId = decodeURIComponent(parts[1] ?? ''); } catch { return false; }
  const event = parts[2];
  const multi = parts.length === 4;
  return manifests.some(({ pluginId: declaredId, manifest }) => declaredId === pluginId &&
    manifest.webhooks?.handlers.some((handler) => handler.event === event && Boolean(handler.multi) === multi && Boolean(handler.auth)));
}

function isCorsPreflight(request: FastifyRequest): boolean {
  return request.method === 'OPTIONS' && Boolean(request.headers.origin) &&
    typeof request.headers['access-control-request-method'] === 'string';
}

function isPublicCorsPreflightRoute(routePath: string, requestedMethod: string): boolean {
  if ((requestedMethod === 'GET' || requestedMethod === 'HEAD') && isRegistryPublicReadRoute(routePath)) {
    return true;
  }
  return (
    routePath === '/mcp' ||
    routePath.startsWith('/mcp/') ||
    routePath === '/api/v1/mcp' ||
    routePath.startsWith('/api/v1/mcp/') ||
    /^\/api\/v1\/projects\/[^/]+\/mcp(?:\/.*)?$/.test(routePath)
  );
}

function sendCorsPreflight(
  request: FastifyRequest,
  reply: FastifyReply,
  options: { readonly authEnabled: boolean },
): FastifyReply {
  const rawPath = new URL(request.url, 'http://localhost').pathname;
  const routePath = rawPath.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
  const requestedMethod = request.headers['access-control-request-method'];
  const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
  const method = typeof requestedMethod === 'string' && allowedMethods.has(requestedMethod.toUpperCase())
    ? requestedMethod.toUpperCase()
    : '';
  const requestedHeaders = request.headers['access-control-request-headers'];
  const allowedHeaders = new Set(['authorization', 'content-type', 'mcp-session-id']);
  const headers = typeof requestedHeaders === 'string'
    ? requestedHeaders.split(',').map((header) => header.trim().toLowerCase()).filter((header) => allowedHeaders.has(header))
    : [];

  const origin = request.headers.origin;
  let sameOrLocalStudioOrigin = false;
  if (typeof origin === 'string' && origin !== 'null' && origin.trim() === origin) {
    try {
      const parsedOrigin = new URL(origin);
      const exactOrigin = origin === parsedOrigin.origin;
      const hostHeader = typeof request.headers.host === 'string' ? request.headers.host.trim() : '';
      if (
        exactOrigin &&
        !hasDuplicateHostHeader(request.raw?.rawHeaders) &&
        !hasForwardingHeader(request.headers) &&
        hostHeader &&
        parsedOrigin.origin === new URL(`${request.protocol}://${hostHeader}`).origin
      ) {
        sameOrLocalStudioOrigin = true;
      } else if (
        exactOrigin &&
        !options.authEnabled &&
        request.protocol === 'http' &&
        isLocalOperatorRequest(request) &&
        isSplitPortLocalStudioOrigin(origin)
      ) {
        sameOrLocalStudioOrigin = true;
      }
    } catch {
      sameOrLocalStudioOrigin = false;
    }
  }

  reply.header('Vary', 'Origin');
  if (sameOrLocalStudioOrigin && typeof origin === 'string') {
    reply.header('Access-Control-Allow-Origin', origin);
    if (method) { reply.header('Access-Control-Allow-Methods', method); }
    if (headers.length > 0) { reply.header('Access-Control-Allow-Headers', headers.join(', ')); }
  } else if (isPublicCorsPreflightRoute(routePath, method)) {
    reply.header('Access-Control-Allow-Origin', '*');
    if (method) { reply.header('Access-Control-Allow-Methods', method); }
    if (headers.length > 0) { reply.header('Access-Control-Allow-Headers', headers.join(', ')); }
  }
  return reply.code(204).send();
}

declare module 'fastify' {
  interface FastifyRequest { authContext?: AuthContext; }
}

export function isPlatformAppAllowedRoute(method: string, routePath: string): boolean {
  const upperMethod = method.toUpperCase();
  if (routePath === '/api/v1/llm/chat/completions') {
    return upperMethod === 'POST';
  }
  if (routePath === '/platform/v1/quotas/self') {
    return upperMethod === 'GET';
  }
  if (routePath.startsWith('/platform/v1/quotas/')) {
    return false;
  }
  return routePath.startsWith('/platform/v1/') ||
    routePath.startsWith('/telemetry/v1/');
}

function isHostRunnerAllowedRoute(method: string, routePath: string, hostId: string): boolean {
  if (method === 'GET' && routePath === '/hosts') {
    return true;
  }
  const ownHostPath = `/hosts/${encodeURIComponent(hostId)}`;
  if ((method === 'GET' || method === 'DELETE') && routePath === ownHostPath) {
    return true;
  }
  if (method === 'POST' && routePath === `${ownHostPath}/leases/claim`) {
    return true;
  }
  if (method === 'POST' && routePath === `${ownHostPath}/logs`) {
    return true;
  }
  if (
    method === 'POST' &&
    routePath.startsWith(`${ownHostPath}/leases/`) &&
    (routePath.endsWith('/complete') || routePath.endsWith('/renew'))
  ) {
    const suffix = routePath.endsWith('/complete') ? '/complete' : '/renew';
    const leaseSegment = routePath.slice(`${ownHostPath}/leases/`.length, -suffix.length);
    if (leaseSegment.length > 0 && !leaseSegment.includes('/')) {
      return true;
    }
  }
  if (
    (method === 'PUT' || method === 'GET') &&
    routePath.startsWith(`${ownHostPath}/snapshots/`)
  ) {
    const parts = routePath.slice(`${ownHostPath}/snapshots/`.length).split('/');
    if (parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0) {
      return true;
    }
  }
  if (/^\/api\/v1\/projects\/[^/]+\/mcp(?:\/.*)?$/.test(routePath)) {
    return true;
  }
  return false;
}

function sendForbidden(reply: FastifyReply, permission: string, cause: string): FastifyReply {
  return reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission },
      cause,
    }),
  });
}

function isPrivilegedLocalRoute(routePath: string): boolean {
  return (
    routePath === '/auth/tokens' ||
    routePath.startsWith('/auth/tokens/') ||
    routePath === '/auth/token-profiles' ||
    routePath === '/auth/roles' ||
    routePath.startsWith('/auth/roles/') ||
    routePath === '/api/v1/admin/rbac/catalog' ||
    routePath === '/api/v1/projects' ||
    routePath.startsWith('/api/v1/projects/') ||
    routePath === '/api/v1/plugins' ||
    routePath.startsWith('/api/v1/plugins/') ||
    routePath === '/api/v1/marketplace' ||
    routePath.startsWith('/api/v1/marketplace/')
  );
}

/** Browser provenance is only meaningful on an unproxied loopback connection. */
function isLocalStudioRequest(request: FastifyRequest): boolean {
  if (!isLocalOperatorRequest(request) || request.headers.authorization !== undefined) {
    return false;
  }
  const rawSecFetchSite = request.headers['sec-fetch-site'];
  if (typeof rawSecFetchSite !== 'string') {
    return false;
  }
  const secFetchSite = rawSecFetchSite.toLowerCase();
  const origin = request.headers.origin;
  if (origin === undefined) {
    return secFetchSite === 'same-origin' && ['GET', 'HEAD'].includes(request.method);
  }
  if (typeof origin !== 'string' || typeof request.headers.host !== 'string') {
    return false;
  }
  try {
    const expected = new URL(`${request.protocol}://${request.headers.host}`).origin;
    if (origin === expected) {
      return secFetchSite === 'same-origin';
    }
    if (request.protocol === 'http' && isSplitPortLocalStudioOrigin(origin)) {
      return secFetchSite === 'same-origin' || secFetchSite === 'same-site';
    }
    return false;
  } catch {
    return false;
  }
}

function attachActorToRequestLogger(request: FastifyRequest, auth: AuthContext | undefined): void {
  if (!auth || !request.kbLogger) {
    return;
  }
  const actorType =
    auth.namespaceId === 'local'
      ? 'local'
      : auth.source === 'api-token' || auth.type === 'user'
        ? 'user'
        : 'machine';
  const bindings: Record<string, unknown> = {
    tenantId: auth.namespaceId,
    actorId: auth.userId,
    actorType,
    ...(auth.projectId ? { projectId: auth.projectId } : {}),
  };
  const logger = request.kbLogger as {
    with?: (ctx: Record<string, unknown>) => FastifyRequest['kbLogger'];
    child?: (ctx: Record<string, unknown>) => FastifyRequest['kbLogger'];
  };
  if (typeof logger.with === 'function') {
    request.kbLogger = logger.with(bindings);
  } else if (typeof logger.child === 'function') {
    request.kbLogger = logger.child(bindings);
  }
}

/** The single gateway authentication hook. It authenticates users first, then machine tokens. */
export function createAuthMiddleware(
  cache: ICache,
  jwtConfig: JwtConfig,
  options: {
    authEnabled?: boolean;
    internalSecret?: string;
    userAuth?: UserAuthMiddlewareDeps;
    webhookManifests?: WebhookManifest[];
    studioEnabled?: boolean;
    studioPublicAsset?: (method: string, path: string) => Promise<boolean>;
    hostTokenResolver?: HostTokenResolver;
    publicSignupEnabled?: boolean;
    localSimulatePermissions?: readonly string[];
    getLocalSimulatePermissions?: () => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  } = {},
) {
  const authEnabled = options.authEnabled !== false;
  const userAuth = options.userAuth ? createUserAuthMiddleware(options.userAuth) : undefined;
  return async function authMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const unauthorized = () => {
      request.log.warn({ event: 'gateway.auth.rejected', requestId: String(request.id), reason: 'missing' },
        'Gateway authentication rejected');
      return reply.code(401).send({ ok: false, error: authRejectionEnvelope(undefined, gatewayRequestUrl(request), String(request.id)) });
    };
    if (isCorsPreflight(request)) { sendCorsPreflight(request, reply, { authEnabled }); return; }
    // No registered route can dispatch this request; preserve the shared 404 instead of masking it as an auth failure.
    if (!request.routeOptions.url) { return; }
    const rawPath = new URL(request.url, 'http://localhost').pathname;
    const routePath = rawPath.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
    if (!routePath.startsWith('/internal/')) { stripForwardedIdentityHeaders(request.headers); }

    if (!authEnabled) {
      // Local mode also replaces identity headers on internal paths.
      stripForwardedIdentityHeaders(request.headers);

      if (hasDuplicateAuthorizationHeader(request.raw.rawHeaders)) {
        unauthorized();
        return;
      }

      if (routePath.startsWith('/internal/')) {
        const rawAuth = request.headers.authorization;
        if (rawAuth !== undefined) {
          const bearer = typeof rawAuth === 'string' ? extractBearerToken(rawAuth)?.trim() : undefined;
          if (bearer?.startsWith('kbl_pat_')) {
            return sendForbidden(reply, 'internal service', 'Personal API tokens cannot access internal service routes.');
          }
          unauthorized();
          return;
        }
        return;
      }

      // Fail-closed credential precedence: ANY supplied Authorization header in local mode
      // MUST validate strictly (or return 401); never fall back to `local-admin`.
      const rawAuthHeader = request.headers.authorization;
      if (rawAuthHeader !== undefined) {
        if (typeof rawAuthHeader !== 'string' || Array.isArray(rawAuthHeader)) {
          unauthorized();
          return;
        }
        const bearerToken = extractBearerToken(rawAuthHeader);
        if (!bearerToken || !bearerToken.trim()) {
          unauthorized();
          return;
        }
        const trimmedBearer = bearerToken.trim();
        if (
          request.method === 'POST' &&
          routePath === '/hosts/register' &&
          trimmedBearer.startsWith('kbl_enroll_')
        ) {
          return;
        }
        if (trimmedBearer.startsWith('kbl_host_')) {
          const verification = await resolveToken(
            trimmedBearer,
            cache,
            jwtConfig,
            options.hostTokenResolver,
          );
          if (!verification.ok || verification.payload.type !== 'machine') {
            request.log.warn(
              {
                event: 'gateway.auth.rejected',
                requestId: String(request.id),
                reason: verification.ok ? 'invalid' : verification.reason,
              },
              'Gateway authentication rejected',
            );
            return reply.code(401).send({
              ok: false,
              error: authRejectionEnvelope(
                verification.ok ? 'invalid' : verification.reason,
                gatewayRequestUrl(request),
                String(request.id),
              ),
            });
          }
          request.authContext = verification.payload;
          request.principal = {
            kind: 'machine',
            machineId: verification.payload.userId,
            tenantId: verification.payload.namespaceId,
            ...(verification.payload.tokenId ? { tokenId: verification.payload.tokenId } : {}),
            ...(verification.payload.projectId ? { projectId: verification.payload.projectId } : {}),
            allowedPermissions: verification.payload.permissions,
          };
          if (!isHostRunnerAllowedRoute(request.method, routePath, request.authContext.userId)) {
            return sendForbidden(
              reply,
              'host runner route',
              `Host runner credentials cannot access "${routePath}".`,
            );
          }
          Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
          return;
        }
        if (trimmedBearer.startsWith('kbl_pat_')) {
          if (!options.userAuth) {
            reply.code(503).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
                message: 'Token authentication dependencies are unavailable.',
                correlationId: String(request.id),
              }),
            });
            return;
          }
          const result = await authenticatePatRequest(trimmedBearer, request, reply, options.userAuth, 'local');
          if (result.ok && request.authContext) {
            Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
          }
          return;
        }
        unauthorized();
        return;
      }

      const isPublicLocalRoute =
        isPlatformPublicRoute(request.method, routePath, {
          authEnabled: false,
          publicSignupEnabled: options.publicSignupEnabled,
        }) ||
        Boolean(options.studioPublicAsset && await options.studioPublicAsset(request.method, routePath)) ||
        Boolean(options.studioEnabled && ['GET', 'HEAD'].includes(request.method) && isStudioFallbackRoute(routePath)) ||
        isDeclaredWebhookRoute(request.method, routePath, options.webhookManifests ?? []) ||
        (request.method === 'POST' && request.routeOptions.url === '/webhooks/v1/:connectionId');

      const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase());
      const isVerifiedLocalOp = isVerifiedLocalOperatorRequest(request, { mutating });

      if (!isPublicLocalRoute && !isVerifiedLocalOp) {
        return sendForbidden(
          reply,
          'local operator provenance',
          'Local operations require a verified same-origin loopback browser session or non-browser loopback CLI.',
        );
      }

      if (isPrivilegedLocalRoute(routePath)) {
        reply.header('Cache-Control', 'no-store');
      }

      const simulated =
        (await options.getLocalSimulatePermissions?.()) ?? options.localSimulatePermissions;
      const effectivePermissions =
        simulated !== undefined ? [...simulated] : LOCAL_ADMIN_CONTEXT.permissions;
      const baseCtx: AuthContext = {
        ...LOCAL_ADMIN_CONTEXT,
        permissions: effectivePermissions,
      };
      const isLocalStudio = isLocalStudioRequest(request);
      const assurance = isVerifiedLocalOp ? 'owner-reauthenticated' : 'none';
      request.principal = {
        kind: 'local',
        principalId: LOCAL_ADMIN_CONTEXT.userId,
        userId: LOCAL_ADMIN_CONTEXT.userId,
        tenantId: LOCAL_ADMIN_CONTEXT.namespaceId,
        ...(simulated !== undefined ? { simulatedPermissions: [...simulated] } : {}),
        assurance,
      };
      request.authContext = isLocalStudio && isVerifiedLocalOp
        ? { ...baseCtx, source: 'local-studio', assurance }
        : { ...baseCtx, assurance };
      attachActorToRequestLogger(request, request.authContext);
      Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
      return;
    }

    // Reconcile replica-fresh runtime auth configuration BEFORE the first provider registry
    // read, claimed-header stripping, and public-route early return (`S-507.9`).
    const isLivenessProbe = routePath === '/health' || routePath === '/ready';
    if (!isLivenessProbe && options.userAuth?.ensureAuthConfigFresh) {
      const hostHeader = typeof request.headers.host === 'string' ? request.headers.host : undefined;
      const tenantId =
        options.userAuth.tenantResolver.resolve(hostHeader) ??
        options.userAuth.bootstrapTenantId ??
        'default';
      try {
        await options.userAuth.ensureAuthConfigFresh(tenantId);
      } catch (err) {
        request.kbLogger?.error('Auth configuration synchronization failed', {
          error: err instanceof Error ? err.message : String(err),
          tenantId,
        });
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_CONFIG_SYNC_FAILED', {
            message: 'Authentication configuration could not be synchronized safely.',
            correlationId: String(request.id),
          }),
        });
      }
    }

    // Strip untrusted reverse-proxy claimed headers on public routes too so downstream never sees spoofed headers.
    const activeProviders = options.userAuth?.getProviders?.() ?? options.userAuth?.providers;
    const claimedProxyHeaders = activeProviders?.claimedIdentityHeaderNames() ?? [];
    const trustedCidrs = options.userAuth?.trustedProxyCidrs ?? [];
    const peerTrustedProxy =
      claimedProxyHeaders.length > 0 &&
      isTrustedProxyRemoteAddress(request.raw.socket?.remoteAddress, trustedCidrs);

    const registryPublicRead = ['GET', 'HEAD'].includes(request.method) && isRegistryPublicReadRoute(routePath);
    const query = request.query as Record<string, string | undefined>;
    const isAuthenticatedOauthStart =
      request.method === 'GET' &&
      /^\/auth\/oauth\/[^/]+\/start$/.test(routePath) &&
      (query['stepUp'] === '1' || query['link'] === '1');
    if (!isAuthenticatedOauthStart && isPlatformPublicRoute(request.method, routePath, {
      authEnabled,
      publicSignupEnabled: options.publicSignupEnabled,
    }) && !registryPublicRead) {
      if (claimedProxyHeaders.length > 0 && !peerTrustedProxy) {
        stripUntrustedProxyHeaders(request.headers as Record<string, unknown>, claimedProxyHeaders);
      }
      return;
    }
    const isHostRegister = request.method === 'POST' && routePath === '/hosts/register';
    const headerBearer = extractBearerToken(request.headers.authorization);
    if (isHostRegister) {
      if (headerBearer?.startsWith('kbl_enroll_')) { return; }
      if (!headerBearer && !request.headers.cookie) {
        return unauthorized();
      }
      // Fall through to normal userAuth / resolveToken check for authenticated registration.
    }
    if (options.studioPublicAsset && await options.studioPublicAsset(request.method, routePath)) { return; }
    if (!registryPublicRead && options.studioEnabled && ['GET', 'HEAD'].includes(request.method) && isStudioFallbackRoute(routePath)) { return; }
    const optionalRegistryToken = (request.query as Record<string, string | undefined>)['access_token'];
    const hasClaimedProxyHeaders =
      claimedProxyHeaders.length > 0 &&
      (() => {
        const insp = inspectProxyIdentityHeaders(request.headers, claimedProxyHeaders);
        return !insp.ok || insp.present;
      })();
    if (registryPublicRead && !headerBearer && !optionalRegistryToken && !request.headers.cookie && !hasClaimedProxyHeaders) {
      stripForwardedIdentityHeaders(request.headers);
      Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
      return;
    }
    if (routePath.startsWith('/internal/')) {
      if (readForwardedIdentity(request.headers, options.internalSecret).kind !== 'rejected') { return; }
      return unauthorized();
    }
    // These routes are admitted only from webhook manifest declarations. The
    // registered platform handler verifies the declaration's auth before dispatch.
    if (isDeclaredWebhookRoute(request.method, routePath, options.webhookManifests ?? [])) { return; }
    // Durable connection-backed webhook ingress (ADR-0071) authenticates each
    // delivery directly via the connection's HMAC/secret and is only mounted when
    // durable webhook dependencies are configured.
    if (request.method === 'POST' && request.routeOptions.url === '/webhooks/v1/:connectionId') { return; }

    if (userAuth) {
      await userAuth(request, reply);
      if (reply.sent) { return; }
      // Strip claimed proxy headers after userAuth verification so downstream only receives forwardedIdentityHeaders
      if (claimedProxyHeaders.length > 0) {
        stripUntrustedProxyHeaders(request.headers as Record<string, unknown>, claimedProxyHeaders);
      }
      if (request.authContext?.source === 'platform-app') {
        if (!isPlatformAppAllowedRoute(request.method, routePath)) {
          return sendForbidden(reply, 'platform app route', `Platform app credentials cannot access "${request.method} ${routePath}".`);
        }
        stripForwardedIdentityHeaders(request.headers);
        Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
        return;
      }
      if (
        request.userAuthContext?.source === 'cookie' ||
        request.userAuthContext?.source === 'bearer' ||
        request.userAuthContext?.source === 'api-token' ||
        request.userAuthContext?.source === 'proxy'
      ) {
        stripForwardedIdentityHeaders(request.headers);
        Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
        return;
      }
    }

    const queryToken = (request.query as Record<string, string | undefined>)['access_token'];
    const token = headerBearer ?? queryToken ?? null;
    if (!token && request.userAuthContext) { return; }
    if (
      request.userAuthContext?.source === 'bearer' ||
      request.userAuthContext?.source === 'api-token' ||
      request.userAuthContext?.source === 'proxy'
    ) {
      return;
    }
    if (!token) {
      if (registryPublicRead) {
        stripForwardedIdentityHeaders(request.headers);
        Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
        return;
      }
      return unauthorized();
    }
    const verification = await resolveToken(token, cache, jwtConfig, options.hostTokenResolver);
    if (!verification.ok) {
      request.log.warn({
        event: 'gateway.auth.rejected',
        requestId: String(request.id),
        reason: verification.reason,
      }, 'Gateway authentication rejected');
      return reply.code(401).send({ ok: false, error: authRejectionEnvelope(verification.reason, gatewayRequestUrl(request), String(request.id)) });
    }
    request.authContext = verification.payload;
    request.principal = {
      kind: 'machine',
      machineId: verification.payload.userId,
      tenantId: verification.payload.namespaceId,
      ...(verification.payload.tokenId ? { tokenId: verification.payload.tokenId } : {}),
      ...(verification.payload.projectId ? { projectId: verification.payload.projectId } : {}),
      allowedPermissions: verification.payload.permissions,
    };
    if (request.authContext.source === 'host-runner' && !isHostRunnerAllowedRoute(request.method, routePath, request.authContext.userId)) {
      return sendForbidden(reply, 'host runner route', `Host runner credentials cannot access "${routePath}".`);
    }
    stripForwardedIdentityHeaders(request.headers);
    Object.assign(request.headers, forwardedIdentityHeaders(request.authContext, options.internalSecret));
  };
}

/**
 * @module gateway-app/ws/gateway-ws
 *
 * Unified WebSocket upgrade handler for the gateway.
 *
 * Supports ADR-0063 socket-CIDR trusted proxy `request` authentication (`S-398.6`,
 * `S-398.13`, `S-398.14`), credential-discriminated `PatPrincipal` (`kbl_pat_*`),
 * and `HumanPrincipal` (`browser-session` / `cli-session` / `recovery-session`).
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { HumanPrincipal, PatPrincipal } from '@kb-labs/core-contracts';
import type { ICache, ILogger } from '@kb-labs/core-platform';
import type { IEventBus, IKVStore } from '@kb-labs/core-platform/adapters';
import {
  forwardedIdentityHeaders,
  stripForwardedIdentityHeaders,
  type AuthContext,
} from '@kb-labs/gateway-contracts';
import {
  GatewayAuthError,
  authenticateTrustedProxyRequest,
  inspectProxyIdentityHeaders,
  isTrustedProxyRemoteAddress,
  stripUntrustedProxyHeaders,
  verifyUserAccessToken,
  type AccountProvisioningConfig,
  type AccountResolver,
  type ApiTokensStore,
  type AuthProviderInstancesStore,
  type IPolicyDecisionPoint,
  type JwtConfig,
  type ProviderRegistry,
  type SessionsStore,
  type TenantResolver,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { readSessionAssuranceMeta } from '../auth/session-assurance.js';
import { extractBearerToken, resolveToken } from '../auth/tokens.js';
import { hasDuplicateAuthorizationHeader } from '../auth/user-auth-middleware.js';
import { COOKIE_ACCESS } from '../auth/user-cookies.js';
import { createClientWsHandler } from '../clients/ws-handler.js';
import type { HostRegistry } from '../hosts/registry.js';
import { createWsHandler } from '../hosts/ws-handler.js';
import { isTrustedGatewayOrigin } from '../project-origin.js';
import { pumpBidirectional } from './pump.js';

const GATEWAY_WS_PATHS = new Set(['/hosts/connect', '/clients/connect']);

export interface SocketWsUpstream {
  prefix: string;
  rewritePrefix: string;
  socketPath: string;
}

export interface ProjectWsDispatcher {
  emit(event: 'upgrade', req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
}

export interface GatewayWsUserAuthDeps {
  users: Pick<UsersStore, 'getById'>;
  sessions: Pick<SessionsStore, 'hasActiveFamily'>;
  apiTokens?: Pick<ApiTokensStore, 'findActive'> & Partial<Pick<ApiTokensStore, 'findActiveById'>>;
  pdp: Pick<IPolicyDecisionPoint, 'enumeratePermissions'> | UnifiedPolicyDecisionPoint;
  tenantResolver: Pick<TenantResolver, 'resolve'>;
  bootstrapTenantId?: string;
  kv?: IKVStore;
  eventBus?: IEventBus;
  getProviders?: () => ProviderRegistry;
  providers?: ProviderRegistry;
  accountResolver?: AccountResolver;
  authProviderInstances?: AuthProviderInstancesStore;
  trustedProxyCidrs?: readonly string[];
  provisioning?: AccountProvisioningConfig;
  getProvisioning?: (tenantId?: string) => AccountProvisioningConfig;
  ensureAuthConfigFresh?: (tenantId: string) => Promise<unknown>;
}

export interface GatewayWsOptions {
  authEnabled?: boolean;
  allowHelloProjectScope?: boolean;
  publicUrl?: string;
  internalSecret?: string;
  userAuth?: GatewayWsUserAuthDeps;
}

const FORWARDED_WS_HEADERS = [
  'authorization',
  'cookie',
  'x-request-id',
  'x-trace-id',
  'sec-websocket-protocol',
] as const;

function isUnifiedPdp(
  pdp: Pick<IPolicyDecisionPoint, 'enumeratePermissions'> | UnifiedPolicyDecisionPoint,
): pdp is UnifiedPolicyDecisionPoint {
  return 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function';
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) {
      continue;
    }
    if (part.slice(0, idx).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

type WsAuthResult =
  | { kind: 'ok'; auth: AuthContext }
  | { kind: 'unauthorized' }
  | { kind: 'forbidden' }
  | { kind: 'service_unavailable' };

async function authenticateWsUpgrade(
  req: IncomingMessage,
  cache: ICache,
  jwtConfig: JwtConfig,
  options?: GatewayWsOptions,
  hostRegistry?: HostRegistry,
  wsOptions?: { allowQueryToken?: boolean },
): Promise<WsAuthResult> {
  let queryToken: string | undefined;
  if (wsOptions?.allowQueryToken) {
    try {
      queryToken = new URL(req.url ?? '/', 'http://localhost').searchParams.get('access_token')?.trim() || undefined;
    } catch {
      return { kind: 'unauthorized' };
    }
  }
  const cookieToken = parseCookieValue(req.headers.cookie, COOKIE_ACCESS);
  // Match clients/ws-handler precedence: Authorization > cookie > query token.
  const bearer = extractBearerToken(req.headers.authorization) ?? (cookieToken ? undefined : queryToken);
  const userAuth = options?.userAuth;
  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;

  // Reconcile replica-fresh runtime auth config BEFORE the first provider registry read (`S-506.9`).
  if (userAuth?.ensureAuthConfigFresh) {
    const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
    const tenantId = resolvedTenant ?? userAuth.bootstrapTenantId ?? 'default';
    try {
      await userAuth.ensureAuthConfigFresh(tenantId);
    } catch {
      return { kind: 'service_unavailable' };
    }
  }

  const activeProviders = userAuth?.getProviders?.() ?? userAuth?.providers;
  const claimedProxyHeaders = activeProviders?.claimedIdentityHeaderNames() ?? [];

  // ── Trusted Reverse-Proxy `request` flow on WS upgrades (`S-398.6`, `S-398.13`, `S-398.14`) ──
  if (claimedProxyHeaders.length > 0 && userAuth) {
    const inspection = inspectProxyIdentityHeaders(req.headers, claimedProxyHeaders);
    if (!inspection.ok) {
      return { kind: 'unauthorized' };
    }
    if (inspection.present) {
      const trustedCidrs = userAuth.trustedProxyCidrs ?? [];
      const peerIp = req.socket?.remoteAddress;
      if (!isTrustedProxyRemoteAddress(peerIp, trustedCidrs)) {
        return { kind: 'unauthorized' };
      }

      if (userAuth.accountResolver && activeProviders) {
        let concurrentUserId: string | undefined;
        if (cookieToken) {
          const cv = await verifyUserAccessToken(cookieToken, jwtConfig);
          if (!cv.ok) {
            return { kind: 'unauthorized' };
          }
          concurrentUserId = cv.payload.userId;
        } else if (bearer) {
          if (bearer.startsWith('kbl_pat_') && userAuth.apiTokens) {
            const pat = await userAuth.apiTokens.findActive(bearer, { realm: 'secured' });
            if (!pat) {
              return { kind: 'unauthorized' };
            }
            concurrentUserId = pat.userId;
          } else {
            const bv = await verifyUserAccessToken(bearer, jwtConfig);
            if (!bv.ok) {
              return { kind: 'unauthorized' };
            }
            concurrentUserId = bv.payload.userId;
          }
        }

        const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
        const tenantId = resolvedTenant ?? userAuth.bootstrapTenantId ?? 'default';

        for (const adapter of activeProviders.listRequestAdapters()) {
          const adapterInspection = inspectProxyIdentityHeaders(
            req.headers,
            adapter.identityHeaderNames,
          );
          if (!adapterInspection.ok) {
            return { kind: 'unauthorized' };
          }
          if (!adapterInspection.present) {
            continue;
          }

          const inst = userAuth.authProviderInstances
            ? await userAuth.authProviderInstances.getByProviderId(tenantId, adapter.id)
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
                method: req.method ?? 'GET',
                url: req.url,
                headers: req.headers,
              },
              accountResolver: userAuth.accountResolver,
              provisioning: userAuth.getProvisioning?.(tenantId) ?? userAuth.provisioning,
              ...(concurrentUserId !== undefined
                ? { concurrentAuthenticatedUserId: concurrentUserId }
                : {}),
            });
            if (proxyAuth) {
              stripUntrustedProxyHeaders(
                req.headers as Record<string, unknown>,
                claimedProxyHeaders,
              );
              const scoped = isUnifiedPdp(userAuth.pdp)
                ? await userAuth.pdp.enumerateScopedPermissions(proxyAuth.principal)
                : {
                    permissions: await userAuth.pdp.enumeratePermissions({
                      userId: proxyAuth.userId,
                      tenantId,
                      type: 'user',
                    }),
                    policyRevision: proxyAuth.policyRevision,
                    authorityValidUntil: undefined,
                  };
              return {
                kind: 'ok',
                auth: {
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
                },
              };
            }
          } catch (err) {
            if (err instanceof GatewayAuthError && err.code === 'KB_AUTH_CONFIG_SYNC_FAILED') {
              return { kind: 'service_unavailable' };
            }
            if (err instanceof GatewayAuthError && err.code === 'KB_AUTH_FORBIDDEN') {
              return { kind: 'forbidden' };
            }
            return { kind: 'unauthorized' };
          }
        }
        return { kind: 'unauthorized' };
      }
    }
  }

  if (bearer) {
    if (bearer.startsWith('kbl_host_') || bearer.startsWith('kbl_app_')) {
      return { kind: 'forbidden' };
    }
    if (userAuth?.apiTokens) {
      if (bearer.startsWith('kbl_pat_') && !isUnifiedPdp(userAuth.pdp)) {
        return { kind: 'unauthorized' };
      }
      const apiToken = await userAuth.apiTokens.findActive(bearer, { realm: 'secured' });
      if (apiToken && apiToken.tenantId !== 'local') {
        if (!isUnifiedPdp(userAuth.pdp)) {
          return { kind: 'unauthorized' };
        }
        const user = await userAuth.users.getById(apiToken.userId);
        if (!user || user.status !== 'active') {
          return { kind: 'unauthorized' };
        }
        const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
        if (resolvedTenant !== null && resolvedTenant !== apiToken.tenantId) {
          return { kind: 'unauthorized' };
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
        const scoped = await userAuth.pdp.enumerateScopedPermissions(patPrincipal);
        return {
          kind: 'ok',
          auth: {
            type: 'user',
            source: 'api-token',
            assurance: 'none',
            userId: apiToken.userId,
            tokenId: apiToken.tokenId,
            namespaceId: apiToken.tenantId,
            tier: 'free',
            permissions: scoped.permissions,
            ...(scoped.policyRevision !== undefined
              ? { policyRevision: scoped.policyRevision }
              : {}),
            ...(scoped.authorityValidUntil !== undefined
              ? { authorityValidUntil: scoped.authorityValidUntil }
              : {}),
            ...(apiToken.allowedProjectIds
              ? { patAllowedProjectIds: [...apiToken.allowedProjectIds] }
              : {}),
            ...(apiToken.allowedPermissions
              ? { patAllowedPermissions: [...apiToken.allowedPermissions] }
              : {}),
          },
        };
      }
    }
    const userVerification = await verifyUserAccessToken(bearer, jwtConfig);
    if (userVerification.ok) {
      if (!userAuth) {
        return { kind: 'unauthorized' };
      }
      const payload = userVerification.payload;
      const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
      if (resolvedTenant !== null && resolvedTenant !== payload.tenantId) {
        return { kind: 'unauthorized' };
      }
      const user = await userAuth.users.getById(payload.userId);
      if (!user || user.status !== 'active') {
        return { kind: 'unauthorized' };
      }
      if (!(await userAuth.sessions.hasActiveFamily(payload.familyId, payload.userId))) {
        return { kind: 'unauthorized' };
      }
      const sessionMeta = await readSessionAssuranceMeta(userAuth.kv, payload.familyId);
      const assurance =
        user.isOwner && sessionMeta?.kind === 'step-up'
          ? 'owner-reauthenticated'
          : 'human-session';
      const humanPrincipal: HumanPrincipal = {
        kind: 'human',
        userId: payload.userId,
        tenantId: payload.tenantId,
        sessionFamilyId: payload.familyId,
        tokenId: payload.jti,
        source: 'cli-session',
        assurance,
        isOwner: Boolean(user.isOwner),
      };
      const scoped = isUnifiedPdp(userAuth.pdp)
        ? await userAuth.pdp.enumerateScopedPermissions(humanPrincipal)
        : {
            permissions: await userAuth.pdp.enumeratePermissions({
              userId: payload.userId,
              tenantId: payload.tenantId,
              type: 'user',
            }),
            policyRevision: undefined,
            authorityValidUntil: undefined,
          };
      return {
        kind: 'ok',
        auth: {
          type: 'user',
          source: 'cli-session',
          assurance,
          userId: payload.userId,
          tokenId: payload.jti,
          namespaceId: payload.tenantId,
          tier: 'free',
          permissions: scoped.permissions,
          ...(scoped.policyRevision !== undefined ? { policyRevision: scoped.policyRevision } : {}),
          ...(scoped.authorityValidUntil !== undefined
            ? { authorityValidUntil: scoped.authorityValidUntil }
            : {}),
        },
      };
    }

    const verification = await resolveToken(bearer, cache, jwtConfig, hostRegistry);
    if (!verification.ok) {
      return { kind: 'unauthorized' };
    }
    const source = verification.payload.source as string | undefined;
    if (source === 'host-runner' || source === 'platform-app') {
      return { kind: 'forbidden' };
    }
    return { kind: 'ok', auth: verification.payload };
  }

  if (cookieToken) {
    if (req.headers.origin === undefined) {
      return { kind: 'forbidden' };
    }
    if (!userAuth) {
      return { kind: 'unauthorized' };
    }
    const verification = await verifyUserAccessToken(cookieToken, jwtConfig);
    if (!verification.ok) {
      return { kind: 'unauthorized' };
    }
    const payload = verification.payload;
    const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
    if (resolvedTenant !== null && resolvedTenant !== payload.tenantId) {
      return { kind: 'unauthorized' };
    }
    const user = await userAuth.users.getById(payload.userId);
    if (!user || user.status !== 'active') {
      return { kind: 'unauthorized' };
    }
    if (!(await userAuth.sessions.hasActiveFamily(payload.familyId, payload.userId))) {
      return { kind: 'unauthorized' };
    }
    const sessionMeta = await readSessionAssuranceMeta(userAuth.kv, payload.familyId);
    const source = sessionMeta?.kind === 'recovery' ? 'recovery-session' : 'browser-session';
    const assurance =
      user.isOwner && (sessionMeta?.kind === 'recovery' || sessionMeta?.kind === 'step-up')
        ? 'owner-reauthenticated'
        : 'browser-operator';
    const humanPrincipal: HumanPrincipal = {
      kind: 'human',
      userId: payload.userId,
      tenantId: payload.tenantId,
      sessionFamilyId: payload.familyId,
      tokenId: payload.jti,
      source,
      assurance,
      isOwner: Boolean(user.isOwner),
    };
    const scoped = isUnifiedPdp(userAuth.pdp)
      ? await userAuth.pdp.enumerateScopedPermissions(humanPrincipal)
      : {
          permissions: await userAuth.pdp.enumeratePermissions({
            userId: payload.userId,
            tenantId: payload.tenantId,
            type: 'user',
          }),
          policyRevision: undefined,
          authorityValidUntil: undefined,
        };
    return {
      kind: 'ok',
      auth: {
        type: 'user',
        source,
        assurance,
        userId: payload.userId,
        tokenId: payload.jti,
        namespaceId: payload.tenantId,
        tier: 'free',
        permissions: scoped.permissions,
        ...(scoped.policyRevision !== undefined ? { policyRevision: scoped.policyRevision } : {}),
        ...(scoped.authorityValidUntil !== undefined
          ? { authorityValidUntil: scoped.authorityValidUntil }
          : {}),
      },
    };
  }

  return { kind: 'unauthorized' };
}

export function pickSocketWsUpstream(
  pathname: string,
  upstreams: SocketWsUpstream[],
): SocketWsUpstream | undefined {
  return upstreams.find((u) => pathname === u.prefix || pathname.startsWith(`${u.prefix}/`));
}

export function buildUpstreamWsUrl(
  upstream: SocketWsUpstream,
  pathname: string,
  search: string,
): string {
  const rewritten = upstream.rewritePrefix + pathname.slice(upstream.prefix.length);
  return `ws+unix://${upstream.socketPath}:${rewritten}${search}`;
}

export function forwardWsHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_WS_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') {
      out[name] = value;
    }
  }
  return out;
}

export function attachGatewayWs(
  server: Server,
  cache: ICache,
  jwtConfig: JwtConfig,
  logger: ILogger,
  hostRegistry?: HostRegistry,
  socketWsUpstreams: SocketWsUpstream[] = [],
  projectWsDispatcher?: ProjectWsDispatcher,
  options?: GatewayWsOptions,
): void {
  const wss = new WebSocketServer({ noServer: true });
  const allowHelloProjectScope =
    options?.allowHelloProjectScope ?? (options?.authEnabled === false);
  const hostsHandler = createWsHandler(cache, jwtConfig, logger, hostRegistry, {
    allowHelloProjectScope,
  });
  const clientsHandler = createClientWsHandler(cache, jwtConfig, logger, options?.userAuth ? {
    ...options.userAuth,
    localMode: options?.authEnabled === false,
  } : undefined);

  const existingListeners = server.listeners('upgrade').slice() as Array<
    (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  >;
  server.removeAllListeners('upgrade');

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    stripForwardedIdentityHeaders(req.headers as Record<string, unknown>);
    const rawPath = (req.url ?? '/').split('?', 1)[0] ?? '/';

    if (rawPath === '/api/v1/projects' || rawPath.startsWith('/api/v1/projects/')) {
      const dispatchProjectWs = (): void => {
        if (projectWsDispatcher) {
          projectWsDispatcher.emit('upgrade', req, socket, head);
        } else {
          socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        }
      };

      // audit: S-337.4 — enforce pre-101 upgrade auth on all project WS paths in secured mode
      // before delegating to @fastify/websocket (routes like /api/v1/projects/:id/ws have no
      // wsHandler preHandler and would otherwise accept the HTTP 101 handshake unauthenticated).
      if (options?.authEnabled === true) {
        if (hasDuplicateAuthorizationHeader(req.rawHeaders)) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        if (req.headers.origin !== undefined) {
          const trustedOrigin = isTrustedGatewayOrigin(
            {
              origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
              host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
              peerAddress: req.socket?.remoteAddress,
              localPort: req.socket?.localPort,
            },
            { authEnabled: true, publicUrl: options.publicUrl },
          );
          if (!trustedOrigin) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
        }
        authenticateWsUpgrade(req, cache, jwtConfig, options, hostRegistry)
          .then((result) => {
            if (socket.destroyed) {
              return;
            }
            if (result.kind === 'service_unavailable') {
              socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              return;
            }
            if (result.kind === 'forbidden') {
              socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              return;
            }
            if (result.kind !== 'ok') {
              socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              return;
            }
            dispatchProjectWs();
          })
          .catch((err) => {
            logger.error(
              'Project WS upgrade auth error',
              err instanceof Error ? err : new Error(String(err)),
              { rawPath },
            );
            if (!socket.destroyed) {
              const status =
                err instanceof GatewayAuthError && err.code === 'KB_AUTH_CONFIG_SYNC_FAILED'
                  ? '503 Service Unavailable'
                  : '500 Internal Server Error';
              socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
            }
          });
        return;
      }

      dispatchProjectWs();
      return;
    }
    if (rawPath.startsWith('/api/v1/ws/plugins/')) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname.startsWith('/api/v1/ws/plugins/')) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    if (GATEWAY_WS_PATHS.has(pathname)) {
      const upgradeToGatewayWs = (): void => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          const handlerPromise =
            pathname === '/hosts/connect' ? hostsHandler(ws, req) : clientsHandler(ws, req);
          handlerPromise.catch((err) => {
            logger.error(
              'Unhandled WS handler error',
              err instanceof Error ? err : new Error(String(err)),
              { pathname },
            );
            try {
              ws.close(1011, 'Internal error');
            } catch {
              /* already closed */
            }
          });
        });
      };

      // audit: F-GW-05 — enforce pre-101 upgrade auth on /clients/connect in secured mode.
      if (pathname === '/clients/connect' && options?.authEnabled === true) {
        if (hasDuplicateAuthorizationHeader(req.rawHeaders)) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        if (req.headers.origin !== undefined) {
          const trustedOrigin = isTrustedGatewayOrigin(
            {
              origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
              host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
              peerAddress: req.socket?.remoteAddress,
              localPort: req.socket?.localPort,
            },
            { authEnabled: true, publicUrl: options.publicUrl },
          );
          if (!trustedOrigin) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
        }
        authenticateWsUpgrade(req, cache, jwtConfig, options, hostRegistry, {
          allowQueryToken: true,
        })
          .then((result) => {
            if (socket.destroyed) {
              return;
            }
            if (result.kind === 'service_unavailable') {
              socket.end(
                'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
              );
              return;
            }
            if (result.kind === 'forbidden') {
              socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              return;
            }
            if (result.kind !== 'ok') {
              socket.end(
                'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
              );
              return;
            }
            upgradeToGatewayWs();
          })
          .catch((err) => {
            logger.error(
              'WS upgrade auth error',
              err instanceof Error ? err : new Error(String(err)),
              { pathname },
            );
            if (!socket.destroyed) {
              const status =
                err instanceof GatewayAuthError && err.code === 'KB_AUTH_CONFIG_SYNC_FAILED'
                  ? '503 Service Unavailable'
                  : '500 Internal Server Error';
              socket.end(
                `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
              );
            }
          });
        return;
      }

      upgradeToGatewayWs();
      return;
    }

    const socketUpstream = pickSocketWsUpstream(pathname, socketWsUpstreams);

    const dispatchRelay = (authCtx?: AuthContext): void => {
      const identityHeaders =
        (options?.authEnabled === true || authCtx?.source === 'api-token') && authCtx
          ? forwardedIdentityHeaders(authCtx, options?.internalSecret)
          : {};

      if (socketUpstream) {
        const { search } = new URL(req.url ?? '/', 'http://localhost');
        const upstreamUrl = buildUpstreamWsUrl(socketUpstream, pathname, search);
        wss.handleUpgrade(req, socket, head, (clientWs) => {
          const requestId =
            typeof req.headers['x-request-id'] === 'string'
              ? req.headers['x-request-id']
              : randomUUID();
          const traceId =
            typeof req.headers['x-trace-id'] === 'string' ? req.headers['x-trace-id'] : randomUUID();
          const connectionId = randomUUID();
          const connectionLogger =
            logger.child({
              requestId,
              traceId,
              'network.transport': 'websocket',
              'network.connection_id': connectionId,
              'http.route': pathname,
            }) ?? logger;
          connectionLogger.info('Gateway WebSocket relay opened', {
            event: 'websocket.relay.opened',
          });
          const upstreamWs = new WebSocket(upstreamUrl, {
            headers: {
              ...forwardWsHeaders(req),
              ...identityHeaders,
              'x-request-id': requestId,
              'x-trace-id': traceId,
            },
          });
          pumpBidirectional(clientWs, upstreamWs, connectionLogger);
        });
        return;
      }

      stripForwardedIdentityHeaders(req.headers as Record<string, unknown>);
      if ((options?.authEnabled === true || authCtx?.source === 'api-token') && authCtx) {
        Object.assign(req.headers, identityHeaders);
      }
      for (const listener of existingListeners) {
        listener.call(server, req, socket, head);
      }
    };

    if (hasDuplicateAuthorizationHeader(req.rawHeaders)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    if (options?.authEnabled !== true) {
      if (req.headers.origin !== undefined) {
        const trustedOrigin = isTrustedGatewayOrigin(
          {
            origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
            host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
            peerAddress: req.socket?.remoteAddress,
            localPort: req.socket?.localPort,
          },
          { authEnabled: false, publicUrl: options?.publicUrl },
        );
        if (!trustedOrigin) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
      }
      const queryToken = new URL(req.url ?? '/', 'http://localhost').searchParams.get('access_token');
      const authHeader = req.headers.authorization;
      if (authHeader !== undefined || queryToken !== null) {
        let token: string | undefined;
        if (authHeader !== undefined) {
          if (typeof authHeader !== 'string') {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          const match = authHeader.match(/^Bearer\s+(.+)$/i);
          token = match?.[1]?.trim();
        } else {
          token = queryToken?.trim();
        }
        if (!token || !token.startsWith('kbl_pat_') || !options?.userAuth?.apiTokens || !isUnifiedPdp(options.userAuth.pdp)) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        try {
          const apiToken = await options.userAuth.apiTokens.findActive(token, { realm: 'local' });
          if (!apiToken || apiToken.tenantId !== 'local') {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          const user = await options.userAuth.users.getById(apiToken.userId);
          if (!user || user.status !== 'active') {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          const patPrincipal: PatPrincipal = {
            kind: 'pat',
            tokenId: apiToken.tokenId,
            ownerUserId: apiToken.userId,
            tenantId: 'local',
            allowedProjectIds: apiToken.allowedProjectIds ?? null,
            allowedPermissions: apiToken.allowedPermissions ?? null,
            assurance: 'none',
          };
          const scoped = await options.userAuth.pdp.enumerateScopedPermissions(patPrincipal);
          const patCtx: AuthContext = {
            type: 'user',
            source: 'api-token',
            assurance: 'none',
            userId: apiToken.userId,
            tokenId: apiToken.tokenId,
            namespaceId: 'local',
            tier: 'free',
            permissions: scoped.permissions,
            ...(scoped.policyRevision !== undefined ? { policyRevision: scoped.policyRevision } : {}),
            ...(scoped.authorityValidUntil !== undefined ? { authorityValidUntil: scoped.authorityValidUntil } : {}),
            ...(apiToken.allowedProjectIds !== undefined && apiToken.allowedProjectIds !== null
              ? { patAllowedProjectIds: [...apiToken.allowedProjectIds] }
              : {}),
            ...(apiToken.allowedPermissions !== undefined && apiToken.allowedPermissions !== null
              ? { patAllowedPermissions: [...apiToken.allowedPermissions] }
              : {}),
          };
          dispatchRelay(patCtx);
          return;
        } catch (err) {
          logger.error(
            'Local WS PAT auth error',
            err instanceof Error ? err : new Error(String(err)),
            { pathname },
          );
          if (!socket.destroyed) {
            socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          }
          return;
        }
      }
      dispatchRelay();
      return;
    }

    if (req.headers.origin !== undefined) {
      const trustedOrigin = isTrustedGatewayOrigin(
        {
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
          peerAddress: req.socket?.remoteAddress,
          localPort: req.socket?.localPort,
        },
        { authEnabled: true, publicUrl: options.publicUrl },
      );
      if (!trustedOrigin) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
    }

    authenticateWsUpgrade(req, cache, jwtConfig, options, hostRegistry)
      .then((result) => {
        if (socket.destroyed) {
          return;
        }
        if (result.kind === 'service_unavailable') {
          socket.end(
            'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
          );
          return;
        }
        if (result.kind === 'forbidden') {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        if (result.kind !== 'ok') {
          socket.end(
            'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
          );
          return;
        }
        dispatchRelay(result.auth);
      })
      .catch((err) => {
        logger.error(
          'WS upgrade auth error',
          err instanceof Error ? err : new Error(String(err)),
          { pathname },
        );
        if (!socket.destroyed) {
          const status =
            err instanceof GatewayAuthError && err.code === 'KB_AUTH_CONFIG_SYNC_FAILED'
              ? '503 Service Unavailable'
              : '500 Internal Server Error';
          socket.end(
            `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
          );
        }
      });
  });

  logger.info('Gateway WS endpoints attached', { paths: [...GATEWAY_WS_PATHS] });
}

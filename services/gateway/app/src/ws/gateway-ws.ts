/**
 * @module gateway-app/ws/gateway-ws
 *
 * Unified WebSocket upgrade handler for the gateway.
 *
 * Intercepts upgrade requests BEFORE @fastify/http-proxy:
 *   - Gateway-own WS paths (/hosts/connect, /clients/connect) → raw ws handlers
 *   - Everything else → delegated to @fastify/http-proxy for upstream WS proxy
 *
 * This eliminates the conflict between @fastify/websocket and @fastify/http-proxy
 * which both try to attach 'upgrade' listeners and call assignSocket().
 */

import type { Server, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import type { ICache, ILogger } from '@kb-labs/core-platform';
import {
  forwardedIdentityHeaders,
  stripForwardedIdentityHeaders,
  type AuthContext,
} from '@kb-labs/gateway-contracts';
import { verifyUserAccessToken, type ApiTokensStore, type IPolicyDecisionPoint, type JwtConfig, type SessionsStore, type TenantResolver, type UsersStore } from '@kb-labs/gateway-auth';
import { extractBearerToken, resolveToken } from '../auth/tokens.js';
import { COOKIE_ACCESS } from '../auth/user-cookies.js';
import { isTrustedGatewayOrigin } from '../project-origin.js';
import { createWsHandler } from '../hosts/ws-handler.js';
import { createClientWsHandler } from '../clients/ws-handler.js';
import type { HostRegistry } from '../hosts/registry.js';
import { pumpBidirectional } from './pump.js';

const GATEWAY_WS_PATHS = new Set(['/hosts/connect', '/clients/connect']);

/**
 * A WS-enabled upstream reachable over a Unix domain socket. @fastify/http-proxy
 * cannot proxy WS upgrades over unix sockets, so the gateway dials these itself.
 */
export interface SocketWsUpstream {
  /** Gateway-side path prefix, e.g. "/api/v1". */
  prefix: string;
  /** Upstream-side prefix replacement (http-proxy rewritePrefix semantics). */
  rewritePrefix: string;
  /** Absolute unix socket path the upstream service is bound to. */
  socketPath: string;
}

/** Separate Fastify upgrade dispatcher that runs project auth hooks. */
export interface ProjectWsDispatcher {
  emit(event: 'upgrade', req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
}

export interface GatewayWsUserAuthDeps {
  users: Pick<UsersStore, 'getById'>;
  sessions: Pick<SessionsStore, 'hasActiveFamily'>;
  apiTokens?: Pick<ApiTokensStore, 'findActive'>;
  pdp: Pick<IPolicyDecisionPoint, 'enumeratePermissions'>;
  tenantResolver: Pick<TenantResolver, 'resolve'>;
}

export interface GatewayWsOptions {
  authEnabled?: boolean;
  publicUrl?: string;
  internalSecret?: string;
  userAuth?: GatewayWsUserAuthDeps;
}

/** Headers forwarded to the upstream WS handshake (auth, correlation, subprotocol). */
const FORWARDED_WS_HEADERS = [
  'authorization',
  'cookie',
  'x-request-id',
  'x-trace-id',
  'sec-websocket-protocol',
] as const;

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) { return undefined; }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) { continue; }
    if (part.slice(0, idx).trim() !== name) { continue; }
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
  | { kind: 'forbidden' };

async function authenticateWsUpgrade(
  req: IncomingMessage,
  cache: ICache,
  jwtConfig: JwtConfig,
  options?: GatewayWsOptions,
): Promise<WsAuthResult> {
  const bearer = extractBearerToken(req.headers.authorization);
  const userAuth = options?.userAuth;
  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;

  if (bearer) {
    if (bearer.startsWith('kbl_host_') || bearer.startsWith('kbl_app_')) {
      return { kind: 'forbidden' };
    }
    if (userAuth?.apiTokens) {
      const apiToken = await userAuth.apiTokens.findActive(bearer);
      if (apiToken) {
        const user = await userAuth.users.getById(apiToken.userId);
        if (!user || user.status !== 'active') { return { kind: 'unauthorized' }; }
        const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
        if (resolvedTenant !== null && resolvedTenant !== apiToken.tenantId) {
          return { kind: 'unauthorized' };
        }
        const permissions = await userAuth.pdp.enumeratePermissions({
          userId: apiToken.userId,
          tenantId: apiToken.tenantId,
          type: 'user',
        });
        return {
          kind: 'ok',
          auth: {
            type: 'user',
            source: 'api-token',
            userId: apiToken.userId,
            tokenId: apiToken.tokenId,
            namespaceId: apiToken.tenantId,
            tier: 'free',
            permissions,
          },
        };
      }
    }
    const userVerification = await verifyUserAccessToken(bearer, jwtConfig);
    if (userVerification.ok) {
      if (!userAuth) { return { kind: 'unauthorized' }; }
      const payload = userVerification.payload;
      const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
      if (resolvedTenant !== null && resolvedTenant !== payload.tenantId) {
        return { kind: 'unauthorized' };
      }
      const user = await userAuth.users.getById(payload.userId);
      if (!user || user.status !== 'active') { return { kind: 'unauthorized' }; }
      if (!(await userAuth.sessions.hasActiveFamily(payload.familyId, payload.userId))) {
        return { kind: 'unauthorized' };
      }
      const permissions = await userAuth.pdp.enumeratePermissions({
        userId: payload.userId,
        tenantId: payload.tenantId,
        type: 'user',
      });
      return {
        kind: 'ok',
        auth: {
          type: 'user',
          userId: payload.userId,
          tokenId: payload.jti,
          namespaceId: payload.tenantId,
          tier: 'free',
          permissions,
        },
      };
    }

    const verification = await resolveToken(bearer, cache, jwtConfig);
    if (!verification.ok) { return { kind: 'unauthorized' }; }
    const source = verification.payload.source as string | undefined;
    if (source === 'host-runner' || source === 'platform-app') {
      return { kind: 'forbidden' };
    }
    return { kind: 'ok', auth: verification.payload };
  }

  const cookieToken = parseCookieValue(req.headers.cookie, COOKIE_ACCESS);
  if (cookieToken) {
    // Cookie-authenticated WS upgrades require a trusted Origin header (CSWSH defense).
    if (req.headers.origin === undefined) {
      return { kind: 'forbidden' };
    }
    if (!userAuth) {
      return { kind: 'unauthorized' };
    }
    const verification = await verifyUserAccessToken(cookieToken, jwtConfig);
    if (!verification.ok) { return { kind: 'unauthorized' }; }
    const payload = verification.payload;
    const resolvedTenant = userAuth.tenantResolver.resolve(hostHeader);
    if (resolvedTenant !== null && resolvedTenant !== payload.tenantId) {
      return { kind: 'unauthorized' };
    }
    const user = await userAuth.users.getById(payload.userId);
    if (!user || user.status !== 'active') { return { kind: 'unauthorized' }; }
    if (!(await userAuth.sessions.hasActiveFamily(payload.familyId, payload.userId))) {
      return { kind: 'unauthorized' };
    }
    const permissions = await userAuth.pdp.enumeratePermissions({
      userId: payload.userId,
      tenantId: payload.tenantId,
      type: 'user',
    });
    return {
      kind: 'ok',
      auth: {
        type: 'user',
        userId: payload.userId,
        tokenId: payload.jti,
        namespaceId: payload.tenantId,
        tier: 'free',
        permissions,
      },
    };
  }

  return { kind: 'unauthorized' };
}

/**
 * Pick the socket upstream that owns this pathname. Matches on a path boundary
 * (exact prefix or prefix followed by "/"), so "/api/v1x" does not match "/api/v1".
 */
export function pickSocketWsUpstream(
  pathname: string,
  upstreams: SocketWsUpstream[],
): SocketWsUpstream | undefined {
  return upstreams.find(
    (u) => pathname === u.prefix || pathname.startsWith(`${u.prefix}/`),
  );
}

/**
 * Build the `ws+unix://<socket>:<path>` URL — the only form the `ws` client
 * accepts for a unix socket (the `socketPath` option is ignored by ws). The
 * gateway prefix is rewritten to the upstream prefix, query string preserved.
 */
export function buildUpstreamWsUrl(
  upstream: SocketWsUpstream,
  pathname: string,
  search: string,
): string {
  const rewritten = upstream.rewritePrefix + pathname.slice(upstream.prefix.length);
  return `ws+unix://${upstream.socketPath}:${rewritten}${search}`;
}

/** Extract the subset of request headers forwarded to the upstream WS handshake. */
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

/**
 * Attach gateway-own WebSocket endpoints using raw `ws` package.
 *
 * Must be called AFTER `app.ready()` (so http-proxy has registered its
 * upgrade listener) but BEFORE `app.listen()`.
 *
 * Captures all existing 'upgrade' listeners, removes them, then installs
 * a single unified handler that dispatches:
 *   - Gateway WS paths → raw ws handlers
 *   - All other paths → delegated to captured listeners (http-proxy)
 */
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
  const hostsHandler = createWsHandler(cache, jwtConfig, logger, hostRegistry);
  const clientsHandler = createClientWsHandler(cache, jwtConfig, logger, options?.userAuth);

  // Capture @fastify/http-proxy's upgrade listener(s)
  const existingListeners = server.listeners('upgrade').slice() as Array<
    (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  >;
  server.removeAllListeners('upgrade');

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    stripForwardedIdentityHeaders(req.headers as Record<string, unknown>);
    const rawPath = (req.url ?? '/').split('?', 1)[0] ?? '/';

    // Claim raw project paths before URL parsing can normalize dot segments or
    // encoded separators into a legacy/global route.
    if (rawPath === '/api/v1/projects' || rawPath.startsWith('/api/v1/projects/')) {
      if (projectWsDispatcher) {
        projectWsDispatcher.emit('upgrade', req, socket, head);
      } else {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
      return;
    }
    // Plugin channels are project runtime resources. Reject legacy unscoped
    // WebSocket URLs instead of allowing an accidental platform-wide fallback.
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
      // Gateway-own WS — handle directly with raw ws
      wss.handleUpgrade(req, socket, head, (ws) => {
        const handlerPromise = pathname === '/hosts/connect'
          ? hostsHandler(ws, req)
          : clientsHandler(ws, req);
        handlerPromise.catch((err) => {
          logger.error('Unhandled WS handler error', err instanceof Error ? err : new Error(String(err)), { pathname });
          try { ws.close(1011, 'Internal error'); } catch { /* already closed */ }
        });
      });
      return;
    }

    const socketUpstream = pickSocketWsUpstream(pathname, socketWsUpstreams);

    const dispatchRelay = (authCtx?: AuthContext): void => {
      const identityHeaders = options?.authEnabled === true && authCtx
        ? forwardedIdentityHeaders(authCtx, options.internalSecret)
        : {};

      // Socket-bound upstream WS: @fastify/http-proxy can't dial unix sockets for
      // upgrades, so the gateway opens the upstream WS itself (ws+unix://) and
      // relays frames. TCP upstreams fall through to http-proxy below.
      if (socketUpstream) {
        const { search } = new URL(req.url ?? '/', 'http://localhost');
        const upstreamUrl = buildUpstreamWsUrl(socketUpstream, pathname, search);
        wss.handleUpgrade(req, socket, head, (clientWs) => {
          const requestId = typeof req.headers['x-request-id'] === 'string'
            ? req.headers['x-request-id']
            : randomUUID();
          const traceId = typeof req.headers['x-trace-id'] === 'string'
            ? req.headers['x-trace-id']
            : randomUUID();
          const connectionId = randomUUID();
          const connectionLogger = logger.child({
            requestId,
            traceId,
            'network.transport': 'websocket',
            'network.connection_id': connectionId,
            'http.route': pathname,
          }) ?? logger;
          connectionLogger.info('Gateway WebSocket relay opened', { event: 'websocket.relay.opened' });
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

      // Delegate to @fastify/http-proxy for TCP upstream WS proxy
      stripForwardedIdentityHeaders(req.headers as Record<string, unknown>);
      if (options?.authEnabled === true && authCtx) {
        Object.assign(req.headers, identityHeaders);
      }
      for (const listener of existingListeners) {
        listener.call(server, req, socket, head);
      }
    };

    if (options?.authEnabled !== true) {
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

    authenticateWsUpgrade(req, cache, jwtConfig, options)
      .then((result) => {
        if (socket.destroyed) { return; }
        if (result.kind === 'forbidden') {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        if (result.kind !== 'ok') {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        dispatchRelay(result.auth);
      })
      .catch((err) => {
        logger.error('WS upgrade auth error', err instanceof Error ? err : new Error(String(err)), { pathname });
        if (!socket.destroyed) {
          socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        }
      });
  });

  logger.info('Gateway WS endpoints attached', { paths: [...GATEWAY_WS_PATHS] });
}

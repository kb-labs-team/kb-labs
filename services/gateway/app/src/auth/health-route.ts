/**
 * @module gateway-app/auth/health-route
 *
 * `GET /health/auth` — local-operator view of auth readiness, consumed by
 * `kb-dev doctor` (and readable with curl on the host).
 *
 * The body says things an attacker would love to know ("no admin exists",
 * "tokens are signed with the public dev secret"), so unlike `/health` and
 * `/health/adapters` this route is NOT public. It answers only a request that
 * demonstrably originates on this machine, and answers everyone else with a
 * plain 404 so it does not even advertise itself. Three independent checks
 * must all pass, so one misconfigured layer is not enough to expose it:
 *
 * 1. the TCP peer is a loopback address (not `request.ip`, which
 *    `trustProxy` derives from client-supplied headers);
 * 2. no proxy/forwarding header is present — a reverse proxy on the same
 *    host makes the peer look like loopback for every visitor;
 * 3. the `Host` header names a loopback host — a proxy forwards the public
 *    name, a local operator addresses `localhost`/`127.0.0.1`.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { GatewayAuthHealthResponseSchema } from '@kb-labs/gateway-contracts';
import type { AuthReadiness } from '@kb-labs/gateway-auth';
import { sendGatewayNotFound } from '../ux-boundary.js';

const FORWARDING_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto'] as const;

/** A complete IPv4 literal in 127.0.0.0/8 — a prefix match would accept `127.0.0.1.evil.example`. */
const LOOPBACK_IPV4 = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const isLoopbackIp = (ip: string): boolean => {
  const a = ip.toLowerCase();
  return a === '::1' || LOOPBACK_IPV4.test(a) || (a.startsWith('::ffff:') && LOOPBACK_IPV4.test(a.slice(7)));
};

const isLoopbackAddress = (address: string | undefined): boolean => address !== undefined && isLoopbackIp(address);

const hostnameOf = (hostHeader: string): string => {
  const h = hostHeader.trim().toLowerCase();
  // "[::1]:4000" → "::1"; "localhost:4000" → "localhost"; "127.0.0.1" → "127.0.0.1"
  if (h.startsWith('[')) {return h.slice(1, h.indexOf(']'));}
  const colon = h.indexOf(':');
  return colon === -1 ? h : h.slice(0, colon);
};

const isLoopbackHostname = (hostname: string): boolean => hostname === 'localhost' || isLoopbackIp(hostname);

/** True only for a request that originates on this machine and was not proxied. */
export const isLocalOperatorRequest = (request: FastifyRequest): boolean => {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {return false;}
  if (FORWARDING_HEADERS.some((name) => request.headers[name] !== undefined)) {return false;}
  const host = request.headers.host;
  return typeof host === 'string' && isLoopbackHostname(hostnameOf(host));
};

/**
 * Stricter provenance check for privileged local-mode management surfaces
 * (`/auth/tokens*`, `/auth/token-profiles`, `/auth/roles*`, RBAC catalog).
 *
 * Defends against cross-origin browser CSRF and DNS rebinding when no auth
 * cookie exists:
 *  - Loopback socket peer + zero forwarding headers + strict loopback Host.
 *  - If `Origin` is supplied, it must be non-null and match the exact `Host:port`.
 *  - If `Sec-Fetch-Site` is supplied, reject `cross-site` and `same-site`
 *    (mutations require `same-origin` when Fetch Metadata is present).
 */
export const isVerifiedLocalOperatorRequest = (
  request: FastifyRequest,
  options: { readonly mutating?: boolean } = {},
): boolean => {
  if (!isLocalOperatorRequest(request)) {
    return false;
  }
  const hostHeader = typeof request.headers.host === 'string' ? request.headers.host.trim() : '';
  if (!hostHeader) {
    return false;
  }
  const originHeader = request.headers.origin;
  if (originHeader !== undefined) {
    if (typeof originHeader !== 'string' || originHeader === 'null' || !originHeader.trim()) {
      return false;
    }
    try {
      const parsedOrigin = new URL(originHeader);
      const expected = new URL(`${request.protocol}://${hostHeader}`);
      if (parsedOrigin.origin !== expected.origin) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const secFetchSite = request.headers['sec-fetch-site'];
  if (secFetchSite !== undefined) {
    if (typeof secFetchSite !== 'string') {
      return false;
    }
    const normalized = secFetchSite.toLowerCase();
    if (options.mutating) {
      if (normalized !== 'same-origin') {
        return false;
      }
    } else if (normalized !== 'same-origin' && normalized !== 'none') {
      return false;
    }
  }
  return true;
};

export const registerAuthHealthRoute = (
  app: Pick<FastifyInstance, 'get'>,
  getReadiness: () => Promise<AuthReadiness>,
): void => {
  app.get(
    '/health/auth',
    { schema: { tags: ['System'], summary: 'Auth readiness (local operator only)' } },
    async (request, reply) => {
      if (!isLocalOperatorRequest(request)) {
        return sendGatewayNotFound(reply, String(request.id));
      }
      const readiness = await getReadiness();
      return GatewayAuthHealthResponseSchema.parse({
        ok: readiness.ok,
        authEnabled: readiness.authEnabled,
        tenantId: readiness.tenantId,
        activeAdmins: readiness.activeAdmins,
        bootstrap: readiness.bootstrap,
        issues: readiness.issues,
      });
    },
  );
};

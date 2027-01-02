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

const FORWARDING_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-server',
  'x-original-forwarded-for',
  'x-cluster-client-ip',
  'via',
  'cf-connecting-ip',
  'true-client-ip',
  'fly-client-ip',
  'x-proxy-user',
  'x-remote-user',
  'x-auth-request-user',
] as const;

const LOCAL_STUDIO_DEV_PORTS = new Set(['3000', '5173']);

/** A complete IPv4 literal in 127.0.0.0/8 — a prefix match would accept `127.0.0.1.evil.example`. */
const LOOPBACK_IPV4 = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const isLoopbackIp = (ip: string): boolean => {
  const a = ip.toLowerCase();
  return a === '::1' || LOOPBACK_IPV4.test(a) || (a.startsWith('::ffff:') && LOOPBACK_IPV4.test(a.slice(7)));
};

const isLoopbackAddress = (address: string | undefined): boolean => address !== undefined && isLoopbackIp(address);

const isLoopbackHostname = (hostname: string): boolean => hostname === 'localhost' || isLoopbackIp(hostname);

export const hasForwardingHeader = (headers: FastifyRequest['headers']): boolean => {
  for (const name of FORWARDING_HEADERS) {
    if (headers[name] !== undefined) {
      return true;
    }
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('x-forwarded-') && headers[key] !== undefined) {
      return true;
    }
  }
  return false;
};

export const hasDuplicateHostHeader = (rawHeaders: readonly string[] | undefined): boolean => {
  if (!Array.isArray(rawHeaders)) {
    return false;
  }
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === 'host') {
      count += 1;
      if (count > 1) {
        return true;
      }
    }
  }
  return false;
};

const parseStrictLoopbackHost = (hostHeader: unknown): URL | undefined => {
  if (typeof hostHeader !== 'string' || !hostHeader || hostHeader.trim() !== hostHeader) {
    return undefined;
  }
  if (/[\s/?#@\\]/.test(hostHeader)) {
    return undefined;
  }
  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return undefined;
    }
    const rawHostname = parsed.hostname.toLowerCase();
    const unbracketed = rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;
    if (!isLoopbackHostname(unbracketed)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
};

/**
 * Matches direct loopback split-port local Studio origins (`UX-01`):
 * `http://localhost:3000`, `http://localhost:5173`, `http://127.0.0.1:3000`,
 * `http://127.0.0.1:5173`, `http://[::1]:3000`, `http://[::1]:5173`.
 */
export const isSplitPortLocalStudioOrigin = (originHeader: string): boolean => {
  if (!originHeader || originHeader === 'null' || originHeader.trim() !== originHeader) {
    return false;
  }
  try {
    const parsed = new URL(originHeader);
    if (
      parsed.protocol !== 'http:' ||
      parsed.origin !== originHeader ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    const rawHostname = parsed.hostname.toLowerCase();
    const unbracketed = rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;
    return isLoopbackHostname(unbracketed) && LOCAL_STUDIO_DEV_PORTS.has(parsed.port);
  } catch {
    return false;
  }
};

/** True only for a request that originates on this machine and was not proxied. */
export const isLocalOperatorRequest = (request: FastifyRequest): boolean => {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {return false;}
  if (hasForwardingHeader(request.headers)) {return false;}
  if (hasDuplicateHostHeader(request.raw?.rawHeaders)) {return false;}
  return parseStrictLoopbackHost(request.headers.host) !== undefined;
};

/**
 * Stricter provenance check for privileged local-mode management surfaces
 * (`/auth/tokens*`, `/auth/token-profiles`, `/auth/roles*`, RBAC catalog).
 *
 * Defends against cross-origin browser CSRF and DNS rebinding when no auth
 * cookie exists:
 *  - Loopback socket peer + zero forwarding headers + single strict loopback Host.
 *  - If `Origin` is supplied, it must be non-null and either match the exact
 *    `Host:port` origin or be a direct split-port local Studio origin (`UX-01`:
 *    `http://localhost:3000`, `http://localhost:5173`, `http://127.0.0.1:3000/5173`,
 *    `http://[::1]:3000/5173` on `http:`).
 *  - If `Sec-Fetch-Site` is supplied, reject `cross-site` (exact-origin mutations
 *    require `same-origin`; split-port loopback Studio allows `same-origin`/`same-site`).
 */
export const isVerifiedLocalOperatorRequest = (
  request: FastifyRequest,
  options: { readonly mutating?: boolean } = {},
): boolean => {
  if (!isLocalOperatorRequest(request)) {
    return false;
  }
  const hostHeader = typeof request.headers.host === 'string' ? request.headers.host.trim() : '';
  if (!parseStrictLoopbackHost(hostHeader)) {
    return false;
  }
  let isSplitPortOrigin = false;
  const originHeader = request.headers.origin;
  if (originHeader !== undefined) {
    if (typeof originHeader !== 'string' || originHeader === 'null' || !originHeader.trim()) {
      return false;
    }
    try {
      const parsedOrigin = new URL(originHeader);
      const expected = new URL(`${request.protocol}://${hostHeader}`);
      if (parsedOrigin.origin === expected.origin && originHeader === parsedOrigin.origin) {
        isSplitPortOrigin = false;
      } else if (request.protocol === 'http' && isSplitPortLocalStudioOrigin(originHeader)) {
        isSplitPortOrigin = true;
      } else {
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
    if (isSplitPortOrigin) {
      if (normalized !== 'same-origin' && normalized !== 'same-site') {
        return false;
      }
    } else if (options.mutating) {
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
    { schema: { tags: ['System'], summary: 'Auth readiness (local operator only)' }, config: { authScope: 'internal-service' } },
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

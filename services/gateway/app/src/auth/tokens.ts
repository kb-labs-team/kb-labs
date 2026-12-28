import { createErrorEnvelope, type ErrorEnvelope, type ICache } from '@kb-labs/core-platform';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { AuthService, type JwtConfig } from '@kb-labs/gateway-auth';
import type { TokenVerification } from '@kb-labs/gateway-auth';
import { HOST_TOKEN_HASH_PREFIX, hashHostToken } from '@kb-labs/gateway-core';
import type { FastifyRequest } from 'fastify';
import { configuredPublicOrigin } from '../project-origin.js';

export type AuthRejectionReason = 'expired' | 'invalid' | 'unknown-issuer' | 'inactive' | 'revoked' | 'reissue-required';

export function gatewayRequestUrl(request: FastifyRequest): string {
  return `${request.protocol}://${request.headers.host ?? request.hostname}`;
}

/**
 * Resolve the external origin for generated auth links (invites, password reset,
 * OAuth callbacks, CLI SSO/device URLs). Prefers the operator-configured
 * `publicUrl` so a reverse proxy rewriting upstream `Host` never leaks an
 * internal hostname into user-facing URLs.
 */
export function resolveAuthBaseOrigin(
  request: FastifyRequest,
  cookieSecure: boolean,
  publicUrl?: string,
): string {
  const configured = configuredPublicOrigin(publicUrl);
  if (configured) {
    return configured;
  }
  const host = typeof request.headers.host === 'string' ? request.headers.host : 'localhost';
  const proto = cookieSecure ? 'https' : 'http';
  return `${proto}://${host}`;
}

export function authRejectionEnvelope(
  reason: AuthRejectionReason | undefined,
  gatewayUrl: string,
  correlationId: string,
): ErrorEnvelope {
  const code = reason === 'expired'
    ? 'KB_AUTH_TOKEN_EXPIRED'
    : reason === 'reissue-required'
      ? 'KB_AUTH_TOKEN_REISSUE_REQUIRED'
    : reason === 'revoked'
      ? 'KB_AUTH_SESSION_REVOKED'
      : reason === 'inactive'
        ? 'KB_AUTH_USER_INACTIVE'
        : 'KB_AUTH_REQUIRED';
  return createErrorEnvelope(code, {
    details: { gatewayUrl, ...(reason ? { reason } : {}) },
    correlationId,
  });
}

export interface HostTokenResolver {
  resolveToken(token: string): Promise<{ hostId: string; namespaceId: string } | null>;
}

/**
 * Resolve a Bearer token to an AuthContext.
 *
 * Priority:
 *   1. JWT verification (machine tokens issued via /auth/token).
 *   2. Host-registry opaque token (issued by /hosts/register, stored in cache
 *      as host:token:sha256:<hex> with optional durable fallback via hostTokenResolver).
 *      These are runtime-issued tokens for WebSocket agents, distinct from the
 *      removed static pre-seeded config tokens.
 */
export async function resolveToken(
  token: string,
  cache: ICache,
  jwtConfig: JwtConfig,
  hostTokenResolver?: HostTokenResolver,
): Promise<TokenVerification<AuthContext>> {
  // Reject empty or pre-hashed verifier inputs (prevents pass-the-hash via cache/store).
  if (!token || token.startsWith(HOST_TOKEN_HASH_PREFIX)) {
    return { ok: false, reason: 'invalid' };
  }

  const authService = new AuthService(cache, jwtConfig);

  // Try JWT first (tokens issued via /auth/token).
  const jwtContext = await authService.verify(token);
  if (jwtContext.ok) {return jwtContext;}

  // Fallback: host-registry opaque token (issued by /hosts/register).
  // Lookup strictly by SHA-256 verifier key (host:token:sha256:<hex>); never accept plaintext keys.
  // Permissions default to ['host:connect'] for backward compatibility.
  type CachedHostTokenEntry = {
    hostId: string;
    namespaceId: string;
    permissions?: string[];
    kind?: string;
  };
  const hashedTokenKey = `host:token:${hashHostToken(token)}`;
  let hostEntry = await cache.get<CachedHostTokenEntry>(hashedTokenKey);
  if (!hostEntry && hostTokenResolver) {
    const stored = await hostTokenResolver.resolveToken(token);
    if (stored) {
      hostEntry = {
        hostId: stored.hostId,
        namespaceId: stored.namespaceId,
        kind: 'host-runner',
      };
    }
  }
  if (hostEntry) {
    const isHostRunner = token.startsWith('kbl_host_') || hostEntry.kind === 'host-runner';
    return { ok: true, payload: {
      type: 'machine',
      ...(isHostRunner ? { source: 'host-runner' as const } : {}),
      userId: hostEntry.hostId,
      namespaceId: hostEntry.namespaceId,
      tier: 'free',
      permissions: hostEntry.permissions ?? ['host:connect'],
    } };
  }

  return jwtContext;
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {return null;}
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? (match[1] ?? null) : null;
}

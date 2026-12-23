import type { FastifyRequest, FastifyReply } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { readForwardedIdentity, type AuthContext } from '@kb-labs/gateway-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';

export type RegistryAccessClass = 'public' | 'service' | 'user' | 'admin';

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
  }

  interface FastifyContextConfig {
    registryAccess?: RegistryAccessClass;
  }
}

export type AuthenticatedRegistryRequest = FastifyRequest & { authContext: AuthContext };

export function requireRegistryAuth(request: FastifyRequest): AuthenticatedRegistryRequest {
  const authContext = request.authContext;
  if (!authContext) {
    // The route-access middleware admits only identities to user/admin routes, so a
    // missing context here is a server invariant breach, not a caller auth failure.
    throw new Error(`Marketplace route ${request.method} ${request.routeOptions.url} reached its handler without an authenticated identity; declare registryAccess 'user' or 'admin' on it`);
  }
  return Object.assign(request, { authContext });
}

function isAuthorityActive(auth: AuthContext): boolean {
  return auth.authorityValidUntil === undefined || Date.now() < auth.authorityValidUntil;
}

function hasRegistryAdminPermission(permissions: readonly string[]): boolean {
  return (
    permissionSetAllows(permissions, PERMISSIONS.REGISTRY_ADMIN) ||
    permissionSetAllows(permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)
  );
}

export function createRegistryAuthMiddleware(internalSecret?: string) {
  return async function registryGatewayIdentity(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const access = request.routeOptions.config.registryAccess;
    const forwarded = readForwardedIdentity(request.headers, internalSecret);
    const activeIdentity =
      forwarded.kind === 'identity' && isAuthorityActive(forwarded.auth);
    const allowed = access === 'public'
      ? forwarded.kind === 'service' || activeIdentity
      : access === 'service'
        ? forwarded.kind === 'service'
        : access === 'user'
          ? activeIdentity
          : access === 'admin'
            ? activeIdentity && hasRegistryAdminPermission(forwarded.auth.permissions)
            : false;

    if (!allowed) {
      const forbidden = access === 'admin' && activeIdentity;
      if (forbidden) {
        return reply.code(403).send({ ok: false, error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: PERMISSIONS.REGISTRY_ADMIN },
          correlationId: String(request.id),
        }) });
      }
      return reply.code(401).send({ ok: false, error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        details: { gatewayUrl: '<url>' },
        correlationId: String(request.id),
      }) });
    }

    if (forwarded.kind === 'identity' && activeIdentity) { request.authContext = forwarded.auth; }
  };
}

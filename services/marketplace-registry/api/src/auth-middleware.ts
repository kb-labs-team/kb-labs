import type { FastifyRequest, FastifyReply } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { readForwardedIdentity, type AuthContext } from '@kb-labs/gateway-contracts';
import type { RegistryPublisherPrincipal } from '@kb-labs/marketplace-registry-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';

export type RegistryAccessClass = 'public' | 'service' | 'user' | 'publisher' | 'admin';

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
    registryPublisher?: RegistryPublisherPrincipal;
  }

  interface FastifyContextConfig {
    registryAccess?: RegistryAccessClass;
  }
}

export type AuthenticatedRegistryRequest = FastifyRequest & {
  authContext: AuthContext;
  registryPublisher: RegistryPublisherPrincipal;
};

/**
 * Derive an authoritative, server-side ownership principal for the Registry.
 * Human users in the same tenant are strictly isolated (`user:<tenantId>:<userId>`);
 * legacy machine identities remain scoped to their machine `namespaceId`.
 */
export function deriveRegistryPublisherId(auth: AuthContext): string {
  if (auth.type === 'user') {
    return `user:${auth.namespaceId}:${auth.userId}`;
  }
  return auth.namespaceId;
}

export function resolveRegistryPrincipalId(auth?: AuthContext): string | null {
  return auth ? deriveRegistryPublisherId(auth) : null;
}

/**
 * Enforce `registry:publish` independently on both effective user permissions
 * AND scoped PAT constraints (`patAllowedPermissions`) when present (P0.2).
 */
export function hasRegistryPublishPermission(auth: AuthContext): boolean {
  if (!permissionSetAllows(auth.permissions, PERMISSIONS.REGISTRY_PUBLISH)) {
    return false;
  }
  if (auth.patAllowedPermissions !== undefined) {
    return permissionSetAllows(auth.patAllowedPermissions, PERMISSIONS.REGISTRY_PUBLISH);
  }
  return true;
}

function toPublisherPrincipal(auth: AuthContext, handle?: string): RegistryPublisherPrincipal {
  return {
    publisherId: deriveRegistryPublisherId(auth),
    handle: handle ?? auth.userId,
    permissions: [...auth.permissions],
  };
}

export function requireRegistryAuth(request: FastifyRequest): AuthenticatedRegistryRequest {
  const authContext = request.authContext;
  if (!authContext) {
    // The route-access middleware admits only identities to user/publisher/admin routes, so a
    // missing context here is a server invariant breach, not a caller auth failure.
    throw new Error(`Marketplace route ${request.method} ${request.routeOptions.url} reached its handler without an authenticated identity; declare registryAccess 'user', 'publisher', or 'admin' on it`);
  }
  const registryPublisher = request.registryPublisher ?? toPublisherPrincipal(authContext);
  return Object.assign(request, { authContext, registryPublisher });
}

export function requireRegistryPublisher(request: FastifyRequest): AuthenticatedRegistryRequest {
  return requireRegistryAuth(request);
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

/**
 * Enforce `registry:admin` (or `platform:settings:write`) independently on both
 * effective user permissions AND scoped PAT constraints (`patAllowedPermissions`).
 */
export function hasEffectiveRegistryAdminPermission(auth: AuthContext): boolean {
  if (!hasRegistryAdminPermission(auth.permissions)) {
    return false;
  }
  if (auth.patAllowedPermissions !== undefined) {
    return hasRegistryAdminPermission(auth.patAllowedPermissions);
  }
  return true;
}

/**
 * Authorize official (`@kb-labs/*`) publishing when either the exact
 * publisher principal (`user:<tenant>:<userId>` or machine `namespaceId`) is
 * allowlisted OR a human user holds effective registry admin authority inside
 * an allowlisted official tenant `namespaceId`.
 */
export function isAuthorizedOfficialPublisher(
  auth: AuthContext,
  isOfficialNamespace: (candidate: string) => boolean,
): boolean {
  const publisherId = deriveRegistryPublisherId(auth);
  if (isOfficialNamespace(publisherId)) {
    return true;
  }
  return (
    auth.type === 'user' &&
    hasEffectiveRegistryAdminPermission(auth) &&
    isOfficialNamespace(auth.namespaceId)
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
          : access === 'publisher'
            ? activeIdentity && hasRegistryPublishPermission(forwarded.auth)
            : access === 'admin'
              ? activeIdentity && hasEffectiveRegistryAdminPermission(forwarded.auth)
              : false;

    if (!allowed) {
      if (access === 'admin' && activeIdentity) {
        return reply.code(403).send({ ok: false, error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: PERMISSIONS.REGISTRY_ADMIN },
          correlationId: String(request.id),
        }) });
      }
      if (access === 'publisher' && activeIdentity) {
        return reply.code(403).send({ ok: false, error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: PERMISSIONS.REGISTRY_PUBLISH },
          message: 'This credential does not have Hub publishing permission (registry:publish). Platform sessions and read-only tokens cannot publish packages.',
          hint: 'Sign in with a Hub publisher account via `kb hub auth login --registry <url> --token-stdin`.',
          correlationId: String(request.id),
        }) });
      }
      return reply.code(401).send({ ok: false, error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        details: { gatewayUrl: '<url>' },
        correlationId: String(request.id),
      }) });
    }

    if (forwarded.kind === 'identity' && activeIdentity) {
      request.authContext = forwarded.auth;
      const headerHandle = typeof request.headers['x-author-handle'] === 'string'
        ? request.headers['x-author-handle']
        : undefined;
      request.registryPublisher = toPublisherPrincipal(forwarded.auth, headerHandle);
    }
  };
}

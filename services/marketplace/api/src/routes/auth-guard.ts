/**
 * @module @kb-labs/marketplace-api/routes/auth-guard
 * Shared authentication and origin guards for mutating Marketplace routes.
 */

import type { FastifyReply } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { readForwardedIdentity, type ForwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { MarketplaceScope } from '@kb-labs/marketplace-contracts';

function rejectCrossOrigin(headers: ForwardedIdentityHeaders, reply: FastifyReply): boolean {
  if (headers.origin === undefined) { return false; }
  reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      message: 'Cross-origin Marketplace mutations are forbidden.',
      hint: 'Send Marketplace writes through Gateway without a browser Origin header.',
    }),
  });
  return true;
}

function isSecuredTopology(): boolean {
  return process.env.KB_SECURED_MODE === 'true' || process.env.KB_TOPOLOGY === 'secured';
}

function rejectMissingInternalSecret(reply: FastifyReply): void {
  reply.code(503).send({
    ok: false,
    error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
      message: 'GATEWAY_INTERNAL_SECRET is required in secured topology.',
    }),
  });
}

function isDisallowedSource(source: string | undefined): boolean {
  return source === 'host-runner' || source === 'platform-app';
}

export function requirePlatformSettingsWrite(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): boolean {
  if (rejectCrossOrigin(headers, reply)) { return false; }
  const permission = PERMISSIONS.PLATFORM_SETTINGS_WRITE;
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret && isSecuredTopology()) {
    rejectMissingInternalSecret(reply);
    return false;
  }
  const identity = readForwardedIdentity(headers, secret);
  if (
    identity.kind === 'identity' &&
    !isDisallowedSource(identity.auth.source) &&
    permissionSetAllows(identity.auth.permissions, permission)
  ) { return true; }
  const hint = identity.kind === 'identity'
    ? undefined
    : 'Send platform-scope Marketplace writes through Gateway. A direct Marketplace URL does not carry a verified user identity.';
  reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission },
      ...(hint ? { hint } : {}),
    }),
  });
  return false;
}

const MARKETPLACE_READ_PERMISSIONS = [
  PERMISSIONS.MARKETPLACE_READ,
  PERMISSIONS.PLUGINS_WRITE,
  PERMISSIONS.PLATFORM_SETTINGS_READ,
  PERMISSIONS.PLATFORM_SETTINGS_WRITE,
] as const;

export function requireMarketplaceReadIdentity(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): boolean {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret) {
    if (isSecuredTopology()) {
      rejectMissingInternalSecret(reply);
      return false;
    }
    return true;
  }
  const identity = readForwardedIdentity(headers, secret);
  if (identity.kind !== 'identity') {
    reply.code(401).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authenticated identity is required.',
        hint: 'Send Marketplace requests through Gateway with a verified identity.',
      }),
    });
    return false;
  }
  if (isDisallowedSource(identity.auth.source)) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'marketplace access' },
        cause: `Credential source "${identity.auth.source}" cannot access Marketplace routes.`,
      }),
    });
    return false;
  }
  const canRead = MARKETPLACE_READ_PERMISSIONS.some((permission) =>
    permissionSetAllows(identity.auth.permissions, permission),
  );
  if (!canRead) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.MARKETPLACE_READ },
        message: 'Marketplace access requires marketplace:read or an equivalent administrative permission.',
      }),
    });
    return false;
  }
  return true;
}

export function requireMutatingScopeIdentity(
  scope: MarketplaceScope,
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
  targetProjectId?: string,
): boolean {
  if (rejectCrossOrigin(headers, reply)) { return false; }
  if (scope === 'platform') {
    return requirePlatformSettingsWrite(headers, reply);
  }
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret) {
    if (isSecuredTopology()) {
      rejectMissingInternalSecret(reply);
      return false;
    }
    return true;
  }
  const identity = readForwardedIdentity(headers, secret);
  if (identity.kind !== 'identity') {
    reply.code(401).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authenticated project identity is required.',
        hint: 'Send project-scope Marketplace writes through Gateway with a verified user identity.',
      }),
    });
    return false;
  }
  if (isDisallowedSource(identity.auth.source) || !permissionSetAllows(identity.auth.permissions, PERMISSIONS.PLUGINS_WRITE)) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.PLUGINS_WRITE },
        ...(isDisallowedSource(identity.auth.source)
          ? { cause: `Credential source "${identity.auth.source}" cannot mutate Marketplace packages.` }
          : {}),
      }),
    });
    return false;
  }
  // Prevent cross-project RBAC bypass when caller identity is bound to a specific project (S-431.3).
  const isPlatformAdmin = permissionSetAllows(identity.auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
  if (!isPlatformAdmin) {
    const allowedProjects = identity.auth.patAllowedProjectIds;
    const isProjectBound = Boolean(identity.auth.projectId)
      || Boolean(allowedProjects && !allowedProjects.includes('*'));
    if (isProjectBound && !targetProjectId) {
      reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: PERMISSIONS.PLUGINS_WRITE },
          message: 'Project-scoped credentials require an explicit authorized projectId.',
        }),
      });
      return false;
    }
    if (targetProjectId && identity.auth.projectId && identity.auth.projectId !== targetProjectId) {
      reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: PERMISSIONS.PLUGINS_WRITE },
          message: `Caller identity is scoped to project "${identity.auth.projectId}" and cannot mutate project "${targetProjectId}".`,
        }),
      });
      return false;
    }
    if (targetProjectId && allowedProjects && !allowedProjects.includes('*') && !allowedProjects.includes(targetProjectId)) {
      reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: PERMISSIONS.PLUGINS_WRITE },
          message: `API token is not authorized for project "${targetProjectId}".`,
        }),
      });
      return false;
    }
  }
  return true;
}

export function isOwnerReauthenticatedHeaders(headers: ForwardedIdentityHeaders): boolean {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret && !isSecuredTopology()) {
    return true;
  }
  const identity = readForwardedIdentity(headers, secret);
  return (
    identity.kind === 'identity' &&
    !isDisallowedSource(identity.auth.source) &&
    identity.auth.assurance === 'owner-reauthenticated'
  );
}

export function requireMarketplaceTrustIdentity(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): { ok: true; grantedBy: string } | { ok: false } {
  if (rejectCrossOrigin(headers, reply)) { return { ok: false }; }
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret) {
    if (isSecuredTopology()) {
      rejectMissingInternalSecret(reply);
      return { ok: false };
    }
    return { ok: true, grantedBy: 'local-admin' };
  }
  const identity = readForwardedIdentity(headers, secret);
  if (identity.kind !== 'identity') {
    reply.code(401).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authenticated identity is required.',
        hint: 'Send trust changes through Gateway with a verified identity.',
      }),
    });
    return { ok: false };
  }
  if (
    isDisallowedSource(identity.auth.source)
    || !permissionSetAllows(identity.auth.permissions, PERMISSIONS.MARKETPLACE_TRUST)
  ) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.MARKETPLACE_TRUST },
        message: 'Granting or revoking package trust requires marketplace:trust permission.',
      }),
    });
    return { ok: false };
  }
  const auth = identity.auth;
  const userId = auth.userId?.trim();
  const tokenId = auth.tokenId?.trim();
  let grantedBy: string | undefined;
  if (auth.source === 'api-token') {
    grantedBy = tokenId && userId ? `pat:${tokenId}:${userId}` : userId ? `pat:${userId}` : undefined;
  } else if (
    auth.type === 'machine' &&
    userId === 'local-admin' &&
    auth.namespaceId === 'local' &&
    !tokenId &&
    !isSecuredTopology()
  ) {
    grantedBy = 'local-admin';
  } else if (auth.type === 'machine') {
    grantedBy = userId ? `machine:${userId}` : undefined;
  } else {
    grantedBy = userId || undefined;
  }
  if (!grantedBy) {
    reply.code(401).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authenticated identity is missing a caller identifier.',
        hint: 'Send trust changes through Gateway with a verified identity.',
      }),
    });
    return { ok: false };
  }
  return { ok: true, grantedBy };
}

export function requireOwnerReauthenticatedForAuthProvider(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): boolean {
  if (rejectCrossOrigin(headers, reply)) { return false; }
  if (isOwnerReauthenticatedHeaders(headers)) {
    return true;
  }
  reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: 'owner-reauthenticated' },
      message: 'Installing, replacing, or mutating an authProvider adapter package requires an owner-reauthenticated session.',
    }),
  });
  return false;
}

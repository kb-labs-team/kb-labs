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

function isDisallowedSource(source: string | undefined): boolean {
  return source === 'host-runner' || source === 'platform-app';
}

export function requirePlatformSettingsWrite(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): boolean {
  if (rejectCrossOrigin(headers, reply)) { return false; }
  const permission = PERMISSIONS.PLATFORM_SETTINGS_WRITE;
  const identity = readForwardedIdentity(headers, process.env.GATEWAY_INTERNAL_SECRET);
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

export function requireMarketplaceReadIdentity(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): boolean {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret) { return true; }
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
  return true;
}

export function requireMutatingScopeIdentity(
  scope: MarketplaceScope,
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): boolean {
  if (rejectCrossOrigin(headers, reply)) { return false; }
  if (scope === 'platform') {
    return requirePlatformSettingsWrite(headers, reply);
  }
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret) { return true; }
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
  return true;
}

export function isOwnerReauthenticatedHeaders(headers: ForwardedIdentityHeaders): boolean {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret && process.env.KB_SECURED_MODE !== 'true') {
    return true;
  }
  const identity = readForwardedIdentity(headers, secret);
  return (
    identity.kind === 'identity' &&
    !isDisallowedSource(identity.auth.source) &&
    identity.auth.assurance === 'owner-reauthenticated'
  );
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

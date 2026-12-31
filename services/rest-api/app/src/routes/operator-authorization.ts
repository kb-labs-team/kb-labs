import type { FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS, permissionSetAllows, type Permission } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { readForwardedIdentity } from '@kb-labs/gateway-contracts';

export function isSecuredRestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const isSecuredTopology = env.KB_SECURED_MODE === 'true' || env.KB_TOPOLOGY === 'secured';
  if (env.KB_MCP_AUTH_MODE === 'local' && !isSecuredTopology) {
    return false;
  }
  return Boolean(env.GATEWAY_INTERNAL_SECRET) || isSecuredTopology;
}

export interface RestLogAccessScope {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly permissions: readonly string[];
}

/**
 * Authorize REST log/audit routes with explicit `logs:read` or `audit:read` permission
 * and return the verified server-side tenant/project scope.
 */
export async function requireRestLogPermission(
  request: FastifyRequest,
  reply: FastifyReply,
  permission: Permission | readonly Permission[] = PERMISSIONS.LOGS_READ,
): Promise<RestLogAccessScope | null> {
  if (!isSecuredRestMode()) {
    return {
      tenantId: undefined,
      projectId: undefined,
      userId: 'local-admin',
      permissions: ['*'],
    };
  }
  const identity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
  if (
    identity.kind === 'identity' &&
    identity.auth.source !== 'host-runner' &&
    identity.auth.source !== 'platform-app'
  ) {
    const requiredList = Array.isArray(permission) ? permission : [permission];
    const allowed = requiredList.some((perm) =>
      permissionSetAllows(identity.auth.permissions, perm),
    );
    if (allowed) {
      return {
        tenantId: identity.auth.namespaceId,
        projectId: identity.auth.projectId,
        userId: identity.auth.userId,
        permissions: identity.auth.permissions,
      };
    }
    await reply.code(403).send({
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        correlationId: String(request.id),
        details: { permission: requiredList[0] },
      }),
    });
    return null;
  }

  const statusCode = identity.kind === 'rejected' ? 401 : 403;
  const code = identity.kind === 'rejected' ? 'KB_AUTH_REQUIRED' : 'KB_AUTH_FORBIDDEN';
  await reply.code(statusCode).send({
    error: createErrorEnvelope(code, {
      correlationId: String(request.id),
      ...(code === 'KB_AUTH_FORBIDDEN'
        ? { details: { permission: Array.isArray(permission) ? permission[0] : permission } }
        : {}),
      ...(code === 'KB_AUTH_REQUIRED'
        ? { hint: 'Run `kb auth login --help` to configure Gateway authentication, then retry.' }
        : {}),
    }),
  });
  return null;
}

/** Require a Gateway-verified tenant administrator for REST operator surfaces in secured mode (and always deny delegated PATs lacking `USERS_READ`). */
export async function requireRestOperator(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const identity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
  const isPatCaller = identity.kind === 'identity' && identity.auth.source === 'api-token';
  if (!isSecuredRestMode() && !isPatCaller) {
    return;
  }
  if (
    identity.kind === 'identity' &&
    identity.auth.source !== 'host-runner' &&
    identity.auth.source !== 'platform-app' &&
    permissionSetAllows(identity.auth.permissions, PERMISSIONS.USERS_READ)
  ) {
    return;
  }

  const statusCode = identity.kind === 'rejected' ? 401 : 403;
  const code = identity.kind === 'rejected' ? 'KB_AUTH_REQUIRED' : 'KB_AUTH_FORBIDDEN';
  return reply.code(statusCode).send({
    error: createErrorEnvelope(code, {
      correlationId: String(request.id),
      ...(code === 'KB_AUTH_FORBIDDEN' ? { details: { permission: PERMISSIONS.USERS_READ } } : {}),
      ...(code === 'KB_AUTH_REQUIRED' ? { hint: 'Run `kb auth login --help` to configure Gateway authentication, then retry.' } : {}),
    }),
  });
}

/** Require a Gateway-verified non-host/non-app identity when secured mode is active. */
export async function requireRestIdentityWhenSecured(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  if (!isSecuredRestMode()) {
    return;
  }
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  const identity = readForwardedIdentity(request.headers, secret);
  if (
    identity.kind === 'identity' &&
    identity.auth.source !== 'host-runner' &&
    identity.auth.source !== 'platform-app'
  ) {
    return;
  }
  const statusCode = identity.kind === 'identity' ? 403 : 401;
  const code = statusCode === 403 ? 'KB_AUTH_FORBIDDEN' : 'KB_AUTH_REQUIRED';
  return reply.code(statusCode).send({
    error: createErrorEnvelope(code, {
      correlationId: String(request.id),
      ...(code === 'KB_AUTH_REQUIRED' ? { hint: 'Run `kb auth login --help` to configure Gateway authentication, then retry.' } : {}),
    }),
  });
}

/** Require a Gateway-verified operator when secured mode is active (or when a PAT is presented). */
export async function requireRestOperatorWhenSecured(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  return requireRestOperator(request, reply);
}

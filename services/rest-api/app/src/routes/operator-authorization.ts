import type { FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { readForwardedIdentity } from '@kb-labs/gateway-contracts';

/** Require a Gateway-verified tenant administrator for REST operator surfaces. */
export async function requireRestOperator(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const identity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
  if (
    identity.kind === 'identity' &&
    identity.auth.source !== 'host-runner' &&
    identity.auth.source !== 'platform-app' &&
    identity.auth.permissions.includes(PERMISSIONS.USERS_READ)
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

/** Require a Gateway-verified non-host/non-app identity when GATEWAY_INTERNAL_SECRET is configured. */
export async function requireRestIdentityWhenSecured(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret) {
    return;
  }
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

/** Require a Gateway-verified operator when GATEWAY_INTERNAL_SECRET is configured. */
export async function requireRestOperatorWhenSecured(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  if (!process.env.GATEWAY_INTERNAL_SECRET) {
    return;
  }
  return requireRestOperator(request, reply);
}

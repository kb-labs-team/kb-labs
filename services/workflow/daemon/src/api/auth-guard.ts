/**
 * @module @kb-labs/workflow-daemon/api/auth-guard
 * Shared forwarded-identity guard for Workflow daemon API routes.
 */

import type { FastifyReply } from 'fastify';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  readForwardedIdentity,
  type ForwardedIdentityHeaders,
  type ForwardedIdentityResult,
} from '@kb-labs/gateway-contracts';

export type WorkflowRequestIdentity =
  | { kind: 'local' }
  | Extract<ForwardedIdentityResult, { kind: 'identity' }>;

export function requireWorkflowIdentity(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): WorkflowRequestIdentity | null {
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!secret && process.env.KB_SECURED_MODE !== 'true') {
    return { kind: 'local' };
  }
  const identity = readForwardedIdentity(headers, secret);
  if (identity.kind !== 'identity') {
    reply.code(401).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authenticated project identity is required.',
        hint: 'Send Workflow requests through Gateway with a verified project identity.',
      }),
    });
    return null;
  }
  if (identity.auth.source === 'host-runner' || identity.auth.source === 'platform-app') {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'workflow access' },
        cause: `Credential source "${identity.auth.source}" cannot access Workflow routes.`,
      }),
    });
    return null;
  }
  return identity;
}

/**
 * @module @kb-labs/workflow-daemon/api/auth-guard
 * Shared forwarded-identity guard for Workflow daemon API routes.
 */

import type { FastifyReply } from 'fastify';
import {
  permissionSetAllows,
  type InitiatingPrincipalRef,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  readForwardedIdentity,
  type ForwardedIdentityHeaders,
  type ForwardedIdentityResult,
} from '@kb-labs/gateway-contracts';

export type WorkflowRequestIdentity =
  | { kind: 'local' }
  | Extract<ForwardedIdentityResult, { kind: 'identity' }>;

export function isWorkflowSecuredMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const isSecuredTopology = env.KB_SECURED_MODE === 'true' || env.KB_TOPOLOGY === 'secured';
  const explicitLocal =
    (env.KB_DEPLOYMENT_MODE === 'local' || env.KB_MCP_AUTH_MODE === 'local') &&
    !isSecuredTopology;
  if (explicitLocal) {
    return false;
  }
  return isSecuredTopology || Boolean(env.GATEWAY_INTERNAL_SECRET);
}

export function requireWorkflowIdentity(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
): WorkflowRequestIdentity | null {
  const securedMode = isWorkflowSecuredMode();
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!securedMode) {
    if (!secret) {
      return { kind: 'local' };
    }
    const hasForwardedHeaders = Object.keys(headers).some((name) => {
      const lower = name.toLowerCase();
      return (lower.startsWith('x-kb-auth-') || lower === 'x-internal-secret') && headers[name] !== undefined;
    });
    if (!hasForwardedHeaders) {
      return { kind: 'local' };
    }
    const identity = readForwardedIdentity(headers, secret);
    if (identity.kind === 'service') {
      return { kind: 'local' };
    }
    if (identity.kind !== 'identity') {
      reply.code(401).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          message: 'Invalid forwarded project identity.',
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

export function requireWorkflowPermission(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
  requiredPermission: string,
  options: { readonly projectId?: string } = {},
): WorkflowRequestIdentity | null {
  const identity = requireWorkflowIdentity(headers, reply);
  if (!identity || identity.kind === 'local') {
    return identity;
  }
  const enforceRbac =
    identity.auth.source === 'api-token' ||
    isWorkflowSecuredMode() ||
    Boolean(options.projectId && identity.auth.projectId);
  if (!enforceRbac) {
    return identity;
  }
  if (
    options.projectId &&
    identity.auth.projectId &&
    identity.auth.projectId !== options.projectId
  ) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: requiredPermission },
        message: `Forwarded identity is scoped to project "${identity.auth.projectId}", not "${options.projectId}".`,
      }),
    });
    return null;
  }
  if (!permissionSetAllows(identity.auth.permissions, requiredPermission)) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: requiredPermission },
        message: `Caller lacks required permission "${requiredPermission}".`,
      }),
    });
    return null;
  }
  return identity;
}

/**
 * Build a sanitized `InitiatingPrincipalRef` (`ADR-0063` §4.5, `S-403.7`) —
 * NEVER stores raw bearer tokens, cookies, or secrets.
 */
export function buildInitiatingPrincipalRef(
  identity: WorkflowRequestIdentity,
  projectId?: string,
): InitiatingPrincipalRef | undefined {
  if (identity.kind !== 'identity') {
    return undefined;
  }
  const auth = identity.auth;
  const resolvedProjectId = projectId ?? auth.projectId;
  if (!resolvedProjectId) {
    return undefined;
  }
  if (auth.source === 'api-token') {
    const tokenId = auth.tokenId ?? auth.userId;
    return {
      tenantId: auth.namespaceId,
      projectId: resolvedProjectId,
      principalKind: 'pat',
      principalId: tokenId,
      credentialId: tokenId,
      initiatorUserId: auth.userId,
      credentialConstraints: {
        allowedProjectIds:
          auth.patAllowedProjectIds !== undefined
            ? [...auth.patAllowedProjectIds]
            : [resolvedProjectId],
        allowedPermissions:
          auth.patAllowedPermissions !== undefined ? [...auth.patAllowedPermissions] : null,
      },
      submittedExecutionCeiling: [...auth.permissions],
    };
  }
  if (
    !isWorkflowSecuredMode() &&
    auth.type === 'machine' &&
    auth.userId === 'local-admin' &&
    auth.namespaceId === 'local' &&
    !auth.tokenId
  ) {
    return {
      tenantId: auth.namespaceId,
      projectId: resolvedProjectId,
      principalKind: 'local',
      principalId: 'local-admin',
      credentialId: 'local-admin',
      initiatorUserId: 'local-admin',
      submittedExecutionCeiling: [...auth.permissions],
    };
  }
  if (auth.type === 'machine') {
    return {
      tenantId: auth.namespaceId,
      projectId: resolvedProjectId,
      principalKind: 'machine',
      principalId: auth.userId,
      credentialId: auth.tokenId ?? `machine:${auth.userId}`,
      initiatorUserId: auth.userId,
      submittedExecutionCeiling: [...auth.permissions],
    };
  }
  if (auth.source === 'proxy-session') {
    return {
      tenantId: auth.namespaceId,
      projectId: resolvedProjectId,
      principalKind: 'proxy-session',
      principalId: auth.userId,
      credentialId: auth.tokenId ?? `proxy:${auth.userId}`,
      initiatorUserId: auth.userId,
      submittedExecutionCeiling: [...auth.permissions],
    };
  }
  return {
    tenantId: auth.namespaceId,
    projectId: resolvedProjectId,
    principalKind: 'human',
    principalId: auth.userId,
    credentialId: auth.tokenId ?? `user:${auth.userId}`,
    initiatorUserId: auth.userId,
    submittedExecutionCeiling: [...auth.permissions],
  };
}

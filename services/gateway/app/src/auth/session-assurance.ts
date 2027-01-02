/**
 * @module @kb-labs/gateway-app/auth/session-assurance
 *
 * Per-session-family human assurance metadata (`recovery-session` vs `owner-reauthenticated`
 * step-up elevation), `AuthContext` -> `AuthenticatedPrincipal` reconstruction, and
 * catalogued `GatewayAuthError` HTTP response helper (`ADR-0063` §3.1, §3.4).
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  WILDCARD_PERMISSION,
  type AuthenticatedPrincipal,
  type HumanAssurance,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import type { IKVStore } from '@kb-labs/core-platform/adapters';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import type { GatewayAuthError, SessionsStore } from '@kb-labs/gateway-auth';
import { gatewayRequestUrl } from './tokens.js';

export const SESSION_ASSURANCE_KV_PREFIX = 'auth:session_meta:' as const;
export const SESSION_STEP_UP_KV_PREFIX = 'auth:session_stepup:' as const;
export const DEFAULT_OWNER_STEP_UP_TTL_MS = 10 * 60 * 1000; // 10m
export const DEFAULT_RECOVERY_SESSION_TTL_MS = 60 * 60 * 1000; // 60m

export interface SessionAssuranceMeta {
  readonly kind: 'recovery' | 'step-up';
  readonly expiresAt: number;
}

export interface MarkOwnerStepUpOptions {
  /** Authoritative session store where `ownerStepUpUntil` is persisted without mutating `surface` (`M4`). */
  readonly sessions?: Pick<SessionsStore, 'markOwnerStepUp'>;
}

const fallbackSessionMeta = new Map<string, SessionAssuranceMeta>();
const fallbackStepUpMeta = new Map<string, SessionAssuranceMeta>();

export async function markRecoverySession(
  kv: IKVStore | undefined,
  familyId: string,
  ttlMs: number = DEFAULT_RECOVERY_SESSION_TTL_MS,
  now: number = Date.now(),
): Promise<void> {
  const entry: SessionAssuranceMeta = { kind: 'recovery', expiresAt: now + ttlMs };
  if (kv) {
    await kv.set(`${SESSION_ASSURANCE_KV_PREFIX}${familyId}`, entry, { ttlMs });
    return;
  }
  fallbackSessionMeta.set(familyId, entry);
}

/**
 * Record Owner step-up expiry without overwriting immutable recovery provenance (`M4`).
 * Persists `ownerStepUpUntil` on the authoritative `SessionFamily` when `sessions` is supplied,
 * and stores the KV cache entry under a separate `auth:session_stepup:` key.
 */
export async function markOwnerStepUp(
  kv: IKVStore | undefined,
  familyId: string,
  ttlMs: number = DEFAULT_OWNER_STEP_UP_TTL_MS,
  now: number = Date.now(),
  options: MarkOwnerStepUpOptions = {},
): Promise<number> {
  const expiresAt = now + ttlMs;
  if (options.sessions) {
    await options.sessions.markOwnerStepUp(familyId, expiresAt);
  }
  const entry: SessionAssuranceMeta = { kind: 'step-up', expiresAt };
  if (kv) {
    await kv.set(`${SESSION_STEP_UP_KV_PREFIX}${familyId}`, entry, { ttlMs });
  } else {
    fallbackStepUpMeta.set(familyId, entry);
  }
  return expiresAt;
}

export async function readSessionStepUp(
  kv: IKVStore | undefined,
  familyId: string,
  now: number = Date.now(),
): Promise<SessionAssuranceMeta | null> {
  if (!familyId) {
    return null;
  }
  if (kv) {
    const stored = await kv.get<SessionAssuranceMeta>(`${SESSION_STEP_UP_KV_PREFIX}${familyId}`);
    if (!stored || stored.expiresAt <= now) {
      return null;
    }
    return stored;
  }
  const entry = fallbackStepUpMeta.get(familyId);
  if (!entry || entry.expiresAt <= now) {
    fallbackStepUpMeta.delete(familyId);
    return null;
  }
  return entry;
}

export async function readSessionAssuranceMeta(
  kv: IKVStore | undefined,
  familyId: string,
  now: number = Date.now(),
): Promise<SessionAssuranceMeta | null> {
  if (!familyId) {
    return null;
  }
  if (kv) {
    const recovery = await kv.get<SessionAssuranceMeta>(`${SESSION_ASSURANCE_KV_PREFIX}${familyId}`);
    if (recovery && recovery.expiresAt > now) {
      return recovery;
    }
    const stepUp = await kv.get<SessionAssuranceMeta>(`${SESSION_STEP_UP_KV_PREFIX}${familyId}`);
    if (stepUp && stepUp.expiresAt > now) {
      return stepUp;
    }
    return null;
  }
  const entry = fallbackSessionMeta.get(familyId);
  if (entry && entry.expiresAt > now) {
    return entry;
  }
  if (entry) {
    fallbackSessionMeta.delete(familyId);
  }
  const stepUp = fallbackStepUpMeta.get(familyId);
  if (stepUp && stepUp.expiresAt > now) {
    return stepUp;
  }
  if (stepUp) {
    fallbackStepUpMeta.delete(familyId);
  }
  return null;
}

export function authContextToPrincipal(
  auth: AuthContext,
  options: {
    readonly isOwner?: boolean;
    readonly sessionFamilyId?: string;
    readonly localSimulatePermissions?: readonly string[];
  } = {},
): AuthenticatedPrincipal {
  if (auth.source === 'api-token') {
    return {
      kind: 'pat',
      tokenId: auth.tokenId ?? auth.userId,
      ownerUserId: auth.userId,
      tenantId: auth.namespaceId,
      allowedProjectIds:
        auth.patAllowedProjectIds !== undefined ? auth.patAllowedProjectIds : null,
      allowedPermissions:
        auth.patAllowedPermissions !== undefined ? auth.patAllowedPermissions : null,
      assurance: 'none',
    };
  }

  if (auth.source === 'proxy-session') {
    return {
      kind: 'proxy-session',
      userId: auth.userId,
      tenantId: auth.namespaceId,
      providerNamespaceId: auth.tokenId ?? 'proxy',
      assurance: auth.assurance ?? 'none',
    };
  }

  if (auth.source === 'platform-app') {
    return {
      kind: 'platform-app',
      appId: auth.appId ?? auth.userId,
      tenantId: auth.namespaceId,
      ...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
      ...(auth.projectId ? { projectId: auth.projectId } : {}),
      allowedPermissions: auth.permissions,
    };
  }

  if (auth.source === 'host-runner') {
    return {
      kind: 'host-runner',
      hostId: auth.userId,
      tenantId: auth.namespaceId,
      ...(auth.projectId ? { projectId: auth.projectId } : {}),
    };
  }

  if (auth.source === 'automation') {
    return {
      kind: 'automation',
      automationId: auth.automationId ?? auth.userId,
      tenantId: auth.namespaceId,
      projectId: auth.projectId ?? '',
      trigger: 'cron',
      allowedPermissions: auth.permissions,
    };
  }

  const isSecured =
    process.env.KB_SECURED_MODE === 'true' ||
    process.env.KB_TOPOLOGY === 'secured';
  if (
    !isSecured &&
    (auth.source === 'local-studio' ||
      (auth.type === 'machine' && auth.userId === 'local-admin' && auth.namespaceId === 'local' && !auth.tokenId))
  ) {
    return {
      kind: 'local',
      principalId: auth.userId,
      userId: auth.userId,
      tenantId: auth.namespaceId,
      ...(auth.projectId ? { projectId: auth.projectId } : {}),
      ...(options.localSimulatePermissions !== undefined
        ? { simulatedPermissions: options.localSimulatePermissions }
        : !auth.permissions.includes(WILDCARD_PERMISSION)
          ? { simulatedPermissions: auth.permissions }
          : {}),
      assurance: auth.assurance ?? 'owner-reauthenticated',
    };
  }

  if (auth.type === 'machine') {
    return {
      kind: 'machine',
      machineId: auth.userId,
      tenantId: auth.namespaceId,
      ...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
      ...(auth.projectId ? { projectId: auth.projectId } : {}),
      allowedPermissions: auth.permissions,
    };
  }

  const inferredAssurance: HumanAssurance =
    auth.assurance ??
    (auth.source === 'recovery-session'
      ? 'owner-reauthenticated'
      : auth.source === 'browser-session'
        ? 'browser-operator'
        : auth.source === 'cli-session'
          ? 'human-session'
          : 'none');

  const isOwner =
    options.isOwner ??
    (inferredAssurance === 'owner-reauthenticated' || auth.permissions.includes(WILDCARD_PERMISSION));

  return {
    kind: 'human',
    userId: auth.userId,
    tenantId: auth.namespaceId,
    ...(options.sessionFamilyId ? { sessionFamilyId: options.sessionFamilyId } : {}),
    ...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
    ...(auth.source === 'browser-session' ||
    auth.source === 'cli-session' ||
    auth.source === 'recovery-session'
      ? { source: auth.source }
      : {}),
    assurance: inferredAssurance,
    isOwner,
  };
}

export function sendGatewayAuthError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: GatewayAuthError,
): FastifyReply {
  const correlationId = String(request.id);
  const status = error.httpStatus;

  if (status === 429) {
    const retryAfter =
      typeof error.details?.retryAfterSec === 'number' ? error.details.retryAfterSec : 60;
    reply.header('Retry-After', String(retryAfter));
    return reply.code(429).send({
      ok: false,
      error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
        message: error.message,
        correlationId,
      }),
    });
  }

  switch (error.code) {
    case 'KB_AUTH_FORBIDDEN': {
      const permission =
        typeof error.details?.permission === 'string'
          ? error.details.permission
          : typeof error.details?.minimumAssurance === 'string'
            ? error.details.minimumAssurance
            : 'rbac';
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission },
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    }
    case 'KB_AUTH_REQUIRED':
    case 'KB_AUTH_SESSION_REVOKED':
    case 'KB_AUTH_TOKEN_EXPIRED':
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope(error.code, {
          details: { gatewayUrl: gatewayRequestUrl(request) },
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    case 'KB_AUTH_OWNER_PROTECTED': {
      const operation =
        typeof error.details?.operation === 'string' ? error.details.operation : undefined;
      const reason =
        typeof error.details?.reason === 'string' ? error.details.reason : undefined;
      const details =
        operation !== undefined || reason !== undefined
          ? {
              ...(operation !== undefined ? { operation } : {}),
              ...(reason !== undefined ? { reason } : {}),
            }
          : undefined;
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_OWNER_PROTECTED', {
          ...(details ? { details } : {}),
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    }
    case 'KB_AUTH_CONFIG_CONFLICT': {
      const expectedRevision =
        error.details?.expectedRevision !== undefined
          ? String(error.details.expectedRevision)
          : undefined;
      const currentRevision =
        error.details?.currentRevision !== undefined
          ? String(error.details.currentRevision)
          : undefined;
      const details =
        expectedRevision !== undefined || currentRevision !== undefined
          ? {
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              ...(currentRevision !== undefined ? { currentRevision } : {}),
            }
          : undefined;
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_CONFIG_CONFLICT', {
          ...(details ? { details } : {}),
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    }
    case 'KB_AUTH_CONFIG_SYNC_FAILED':
    case 'KB_AUTH_CONFIG_MANAGED':
    case 'KB_AUTH_OWNER_LOCKOUT_PREVENTED':
    case 'KB_AUTH_LAST_METHOD_LOCKOUT':
    case 'KB_AUTH_VAULT_KEY_MISSING':
    case 'KB_AUTH_PRIVILEGE_ESCALATION':
    case 'KB_AUTH_PROJECT_SCOPE_REQUIRED':
    case 'KB_AUTH_RECOVERY_INVALID':
    case 'KB_AUTH_IDENTITY_CONFLICT':
    case 'KB_AUTH_INVALID_CREDENTIALS':
    case 'KB_AUTH_INVALID_INVITE':
    case 'KB_AUTH_LOCKED_OUT':
    case 'KB_AUTH_LAST_ADMIN':
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope(error.code, {
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    case 'KB_RUNTIME_RESOURCE_NOT_FOUND': {
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    }
    case 'KB_UPDATE_CONFLICT': {
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope('KB_UPDATE_CONFLICT', {
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    }
    default: {
      const field = typeof error.details?.field === 'string' ? error.details.field : undefined;
      return reply.code(status).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          ...(field ? { details: { field } } : {}),
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
          correlationId,
        }),
      });
    }
  }
}

/**
 * @module @kb-labs/gateway-auth/continuation-auth
 *
 * ADR-0063 continuation authorization for paused runs exceeding 24 hours (`S-423.3`).
 *
 * Never silently trusts an expired initiator token or expired authority window.
 * Revalidates live initiator status and scoped permissions against `UsersStore` +
 * `UnifiedPolicyDecisionPoint`, intersects with any submitted permissions ceiling,
 * and fails closed unless either live revalidation (with active credential proof
 * when `authorityValidUntil <= now`) succeeds OR an active verified `browser-operator`
 * (`source === 'browser-session'`) explicitly authorizes continuation with a
 * required `SecurityAuditStore`.
 */

import {
  permissionSetAllows,
  type HumanPrincipal,
  type PatPrincipal,
  type ProxySessionPrincipal,
} from '@kb-labs/core-contracts';
import {
  doesPrincipalSatisfyAssurance,
  type UnifiedPolicyDecisionPoint,
} from './policy-pdp.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import type { UsersStore } from './users-store.js';

export interface PausedRunContinuationInput {
  readonly runId?: string;
  readonly tenantId: string;
  readonly projectId?: string;
  readonly initiatorUserId: string;
  readonly initiatorPrincipalType?: string;
  readonly initiatorCredentialId?: string;
  readonly initiatorSource?: HumanPrincipal['source'];
  readonly initiatorAssurance?: HumanPrincipal['assurance'];
  readonly initiatorPermissionsCeiling?: readonly string[];
  readonly initiatorTokenExpiresAt?: number;
  readonly authorityValidUntil?: number;
  readonly credentialValidated?: boolean;
  readonly requiredPermissions: readonly string[];
  readonly approver?: HumanPrincipal;
  readonly explicitContinuationAuthorized?: boolean;
}

export interface PausedRunContinuationDeps {
  readonly users: UsersStore;
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly audit?: SecurityAuditStore;
  readonly requireAudit?: boolean;
  readonly now?: () => number;
}

export interface PausedRunContinuationResult {
  readonly authorized: true;
  readonly mode: 'initiator-revalidated' | 'operator-continuation-authorized';
  readonly effectivePrincipal: HumanPrincipal;
  readonly policyRevision: number;
}

function findMissingPermission(
  grantedPermissions: readonly string[],
  requiredPermissions: readonly string[],
): string | undefined {
  for (const required of requiredPermissions) {
    if (!permissionSetAllows(grantedPermissions, required)) {
      return required;
    }
  }
  return undefined;
}

export async function authorizePausedRunContinuation(
  input: PausedRunContinuationInput,
  deps: PausedRunContinuationDeps,
): Promise<PausedRunContinuationResult> {
  if (deps.requireAudit === true && !deps.audit) {
    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      'Paused run continuation requires an audit store.',
      {
        details: {
          reason: 'audit_store_required',
          ...(input.projectId ? { projectId: input.projectId } : {}),
        },
      },
    );
  }

  const now = (deps.now ?? Date.now)();
  const scope = input.projectId !== undefined ? { projectId: input.projectId } : undefined;
  const targetId = input.runId ?? input.projectId ?? input.initiatorUserId;
  const tokenExpired =
    input.initiatorTokenExpiresAt !== undefined && now >= input.initiatorTokenExpiresAt;

  // 1. Live revalidation of the original initiator (never trust expired tokens or authority silently).
  let initiatorDenialReason: string | undefined;
  let missingPermission: string | undefined;
  const initiator = await deps.users.getById(input.initiatorUserId);

  if (!initiator || initiator.tenantId !== input.tenantId) {
    initiatorDenialReason = 'initiator_not_found';
  } else if (initiator.status !== 'active') {
    initiatorDenialReason = 'initiator_inactive';
  } else {
    let pdpPrincipal: HumanPrincipal | PatPrincipal | ProxySessionPrincipal;
    let initiatorPrincipal: HumanPrincipal;

    if (input.initiatorPrincipalType === 'pat') {
      pdpPrincipal = {
        kind: 'pat',
        tokenId: input.initiatorCredentialId ?? initiator.userId,
        ownerUserId: initiator.userId,
        tenantId: initiator.tenantId,
        allowedProjectIds: input.projectId ? [input.projectId] : null,
        allowedPermissions: input.initiatorPermissionsCeiling
          ? [...input.initiatorPermissionsCeiling]
          : null,
        assurance: 'none',
      };
      initiatorPrincipal = {
        kind: 'human',
        userId: initiator.userId,
        tenantId: initiator.tenantId,
        source: input.initiatorSource ?? 'cli-session',
        assurance: input.initiatorAssurance ?? 'none',
        ...(initiator.isOwner !== undefined ? { isOwner: initiator.isOwner } : {}),
      };
    } else if (input.initiatorPrincipalType === 'proxy-session') {
      pdpPrincipal = {
        kind: 'proxy-session',
        userId: initiator.userId,
        providerNamespaceId: `${initiator.tenantId}:proxy`,
        tenantId: initiator.tenantId,
        assurance: 'none',
      };
      initiatorPrincipal = {
        kind: 'human',
        userId: initiator.userId,
        tenantId: initiator.tenantId,
        source: input.initiatorSource ?? 'cli-session',
        assurance: input.initiatorAssurance ?? 'none',
        ...(initiator.isOwner !== undefined ? { isOwner: initiator.isOwner } : {}),
      };
    } else {
      initiatorPrincipal = {
        kind: 'human',
        userId: initiator.userId,
        tenantId: initiator.tenantId,
        source: input.initiatorSource ?? 'browser-session',
        assurance: input.initiatorAssurance ?? 'human-session',
        ...(initiator.isOwner !== undefined ? { isOwner: initiator.isOwner } : {}),
      };
      pdpPrincipal = initiatorPrincipal;
    }

    const initiatorScoped = await deps.pdp.enumerateScopedPermissions(pdpPrincipal, scope);
    const effectiveAuthorityValidUntil =
      input.authorityValidUntil !== undefined && initiatorScoped.authorityValidUntil !== undefined
        ? Math.min(input.authorityValidUntil, initiatorScoped.authorityValidUntil)
        : (input.authorityValidUntil ?? initiatorScoped.authorityValidUntil);

    const authorityExpired =
      effectiveAuthorityValidUntil !== undefined && effectiveAuthorityValidUntil <= now;

    if ((authorityExpired || tokenExpired) && input.credentialValidated !== true) {
      initiatorDenialReason = authorityExpired
        ? 'initiator_authority_expired'
        : 'initiator_token_expired';
    } else {
      missingPermission = findMissingPermission(
        initiatorScoped.permissions,
        input.requiredPermissions,
      );
      if (missingPermission !== undefined) {
        initiatorDenialReason = 'initiator_missing_permission';
      } else if (input.initiatorPermissionsCeiling !== undefined) {
        // Never exceed the submitted initiator permissions ceiling.
        const ceilingMissing = findMissingPermission(
          input.initiatorPermissionsCeiling,
          input.requiredPermissions,
        );
        if (ceilingMissing !== undefined) {
          missingPermission = ceilingMissing;
          initiatorDenialReason = 'initiator_ceiling_exceeded';
        }
      }

      if (initiatorDenialReason === undefined) {
        await deps.audit?.append({
          tenantId: input.tenantId,
          action: 'workflow.continuation.initiator_revalidated',
          actorId: initiator.userId,
          targetId,
          outcome: 'allow',
          details: {
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            initiatorUserId: input.initiatorUserId,
            ...(input.initiatorPrincipalType !== undefined
              ? { initiatorPrincipalType: input.initiatorPrincipalType }
              : {}),
            ...(input.initiatorCredentialId !== undefined
              ? { initiatorCredentialId: input.initiatorCredentialId }
              : {}),
            hasPermissionsCeiling: input.initiatorPermissionsCeiling !== undefined,
            credentialValidated: input.credentialValidated === true,
            tokenExpired,
            requiredPermissions: [...input.requiredPermissions],
            policyRevision: initiatorScoped.policyRevision,
          },
        });

        return {
          authorized: true,
          mode: 'initiator-revalidated',
          effectivePrincipal: initiatorPrincipal,
          policyRevision: initiatorScoped.policyRevision,
        };
      }
    }
  }

  // 2. Fallback: explicit audited continuation by an active verified browser-operator.
  const approver = input.approver;
  if (
    input.explicitContinuationAuthorized === true &&
    approver !== undefined &&
    approver.kind === 'human' &&
    approver.tenantId === input.tenantId &&
    approver.source === 'browser-session' &&
    doesPrincipalSatisfyAssurance(approver, 'browser-operator', {
      excludeRecoverySession: true,
    })
  ) {
    // Fail closed if auditStore is missing — operator continuation must always be audited.
    if (!deps.audit) {
      throw new GatewayAuthError(
        'KB_AUTH_FORBIDDEN',
        'Paused run operator continuation requires an audit store.',
        {
          details: {
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            reason: 'audit_store_required',
          },
        },
      );
    }

    const approverUser = await deps.users.getById(approver.userId);
    if (approverUser && approverUser.tenantId === input.tenantId && approverUser.status === 'active') {
      const approverScoped = await deps.pdp.enumerateScopedPermissions(approver, scope);
      const approverAuthorityFresh =
        approverScoped.authorityValidUntil === undefined ||
        now < approverScoped.authorityValidUntil;
      const approverMissing = findMissingPermission(
        approverScoped.permissions,
        input.requiredPermissions,
      );

      if (approverAuthorityFresh && approverMissing === undefined) {
        await deps.audit.append({
          tenantId: input.tenantId,
          action: 'workflow.continuation.operator_authorized',
          actorId: approver.userId,
          targetId,
          outcome: 'allow',
          details: {
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            initiatorUserId: input.initiatorUserId,
            ...(input.initiatorPrincipalType !== undefined
              ? { initiatorPrincipalType: input.initiatorPrincipalType }
              : {}),
            ...(input.initiatorCredentialId !== undefined
              ? { initiatorCredentialId: input.initiatorCredentialId }
              : {}),
            approverUserId: approver.userId,
            initiatorDenialReason,
            tokenExpired,
            explicitContinuationAuthorized: true,
            requiredPermissions: [...input.requiredPermissions],
            policyRevision: approverScoped.policyRevision,
          },
        });

        return {
          authorized: true,
          mode: 'operator-continuation-authorized',
          effectivePrincipal: approver,
          policyRevision: approverScoped.policyRevision,
        };
      }
    }
  }

  // 3. Fail closed and record denial audit event.
  const reason = initiatorDenialReason ?? 'continuation_denied';
  await deps.audit?.append({
    tenantId: input.tenantId,
    action: 'workflow.continuation.denied',
    actorId: approver?.userId ?? input.initiatorUserId,
    targetId,
    outcome: 'deny',
    code: 'KB_AUTH_FORBIDDEN',
    details: {
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      initiatorUserId: input.initiatorUserId,
      ...(approver !== undefined ? { approverUserId: approver.userId } : {}),
      reason,
      tokenExpired,
      explicitContinuationAuthorized: input.explicitContinuationAuthorized === true,
      requiredPermissions: [...input.requiredPermissions],
    },
  });

  throw new GatewayAuthError(
    'KB_AUTH_FORBIDDEN',
    `Paused run continuation denied (${reason}).`,
    {
      details: {
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(missingPermission !== undefined ? { permission: missingPermission } : {}),
        reason,
      },
    },
  );
}

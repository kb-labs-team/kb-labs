/**
 * @module @kb-labs/workflow-daemon/api/approvals-api
 * REST API endpoints for workflow approval management
 *
 * Provides endpoints for:
 * - Listing pending approvals for a run
 * - Resolving (approve/reject) a pending approval step
 */

import { PERMISSIONS, WILDCARD_PERMISSION, permissionSetAllows } from '@kb-labs/core-contracts';
import {
  GatewayAuthError,
  authorizePausedRunContinuation,
  type HumanPrincipal,
  type InitiatingPrincipalRef,
} from '@kb-labs/gateway-auth';
import { localActivityIdentity, activityIdentity } from '@kb-labs/gateway-contracts';
import type { FastifyInstance } from 'fastify';
import {
  ActivityError,
  activityErrorEnvelope,
  createErrorEnvelope,
  getCatalogEntry,
  isErrorCode,
  type ILogger,
} from '@kb-labs/core-platform';
import { createUxFailureResult } from '@kb-labs/core-platform/ux-result';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { redactSecretsDeep, type WorkflowEngine } from '@kb-labs/workflow-engine';
import type { OperationObserver } from '@kb-labs/shared-http';
import type { WorkflowHostService } from '../host/workflow-host-service.js';
import type { WorkflowDaemonRbacDeps } from '../rbac-deps.js';
import { isWorkflowSecuredMode, requireWorkflowPermission, type WorkflowRequestIdentity } from './auth-guard.js';
import { fail, ok } from './response.js';

function getRunProjectId(run: WorkflowRun, fallbackProjectId?: string): string | undefined {
  const direct = (run as { projectId?: unknown }).projectId;
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }
  const initiatingProjectId = run.metadata?.initiatingPrincipal?.projectId;
  if (typeof initiatingProjectId === 'string' && initiatingProjectId.length > 0) {
    return initiatingProjectId;
  }
  return fallbackProjectId;
}

function enforceRunProjectScope(
  identity: WorkflowRequestIdentity,
  headers: Parameters<typeof requireWorkflowPermission>[0],
  reply: Parameters<typeof requireWorkflowPermission>[1],
  requiredPermission: string,
  runProjectId: string | undefined,
  optionsProjectId: string | undefined,
): boolean {
  if (identity.kind !== 'identity') {
    return true;
  }
  if (isWorkflowSecuredMode() && identity.auth.projectId) {
    if (!runProjectId || runProjectId !== identity.auth.projectId) {
      reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: requiredPermission },
          message: runProjectId
            ? `Forwarded identity is scoped to project "${identity.auth.projectId}", not "${runProjectId}".`
            : `Forwarded identity is scoped to project "${identity.auth.projectId}" and cannot access a run without a verified projectId.`,
        }),
      });
      return false;
    }
  }
  if (
    runProjectId &&
    runProjectId !== optionsProjectId &&
    !requireWorkflowPermission(headers, reply, requiredPermission, { projectId: runProjectId })
  ) {
    return false;
  }
  return true;
}

export interface ApprovalsAPIOptions {
  server: FastifyInstance;
  hostService: WorkflowHostService;
  engine: WorkflowEngine;
  logger: ILogger;
  observability: OperationObserver;
  projectId?: string;
  rbac?: WorkflowDaemonRbacDeps;
  now?: () => number;
}

const LONG_PAUSE_CONTINUATION_THRESHOLD_MS = 24 * 60 * 60 * 1000;

type InitiatingPrincipalRefWithDeadline = InitiatingPrincipalRef & {
  readonly authorityValidUntil?: number;
};

function intersectPermissionSets(
  sets: ReadonlyArray<readonly string[]>,
): readonly string[] | undefined {
  if (sets.length === 0) {
    return undefined;
  }
  if (sets.every((set) => set.includes(WILDCARD_PERMISSION))) {
    return [WILDCARD_PERMISSION];
  }
  const candidates = new Set<string>();
  for (const set of sets) {
    for (const perm of set) {
      if (typeof perm === 'string' && perm.trim() !== '' && perm !== WILDCARD_PERMISSION) {
        candidates.add(perm);
      }
    }
  }
  const result: string[] = [];
  for (const perm of candidates) {
    if (sets.every((set) => permissionSetAllows(set, perm))) {
      result.push(perm);
    }
  }
  return result;
}

async function isInitiatingCredentialActive(
  rbac: WorkflowDaemonRbacDeps,
  ref: InitiatingPrincipalRefWithDeadline,
  nowMs: number,
): Promise<{ active: boolean; tokenExpiresAt?: number }> {
  if (ref.principalKind === 'pat') {
    if (!rbac.apiTokens) {
      return { active: false };
    }
    const stored = await rbac.apiTokens.getById(ref.credentialId);
    const activeToken = await rbac.apiTokens.findActiveById(ref.credentialId, ref.tenantId);
    if (!activeToken) {
      return { active: false, ...(stored?.expiresAt !== undefined ? { tokenExpiresAt: stored.expiresAt } : {}) };
    }
    const owner = await rbac.users.getById(ref.initiatorUserId ?? activeToken.userId);
    return {
      active: Boolean(owner && owner.status === 'active' && owner.tenantId === ref.tenantId),
      ...(activeToken.expiresAt !== undefined ? { tokenExpiresAt: activeToken.expiresAt } : {}),
    };
  }
  if (
    ref.principalKind === 'proxy-session' ||
    ref.credentialId.startsWith('proxy:') ||
    ref.credentialId.startsWith('user:')
  ) {
    const userId = ref.initiatorUserId ?? ref.principalId;
    const user = await rbac.users.getById(userId);
    if (!user || user.status !== 'active' || user.tenantId !== ref.tenantId) {
      return { active: false };
    }
    if (
      typeof ref.authorityValidUntil === 'number' &&
      Number.isFinite(ref.authorityValidUntil) &&
      nowMs < ref.authorityValidUntil
    ) {
      return { active: true };
    }
    return {
      active: false,
      tokenExpiresAt:
        typeof ref.authorityValidUntil === 'number' && Number.isFinite(ref.authorityValidUntil)
          ? ref.authorityValidUntil
          : 0,
    };
  }
  if (ref.principalKind === 'human') {
    const userId = ref.initiatorUserId ?? ref.principalId;
    const user = await rbac.users.getById(userId);
    if (!user || user.status !== 'active' || user.tenantId !== ref.tenantId) {
      return { active: false };
    }
    if (!rbac.sessions) {
      return { active: false };
    }
    return { active: await rbac.sessions.hasActiveFamily(ref.credentialId, userId) };
  }
  if (ref.principalKind === 'local') {
    return {
      active: !isWorkflowSecuredMode() && !process.env.GATEWAY_INTERNAL_SECRET,
    };
  }
  return { active: false };
}

/**
 * Register approval management endpoints.
 *
 * Endpoints:
 * - GET  /api/v1/runs/:runId/approvals         - List steps waiting for approval
 * - POST /api/v1/runs/:runId/approvals/resolve - Approve or reject a pending step
 */
export function registerApprovalsAPI(options: ApprovalsAPIOptions): void {
  const { server, hostService, engine, logger, observability } = options;

  // GET /api/v1/runs/:runId/approvals
  server.get<{
    Params: { runId: string };
  }>('/api/v1/runs/:runId/approvals', { schema: { tags: ['Approvals'], summary: 'List pending approvals for a run' } }, async (request, reply) => {
    const identity = requireWorkflowPermission(
      request.headers,
      reply,
      PERMISSIONS.WORKFLOWS_READ,
      { projectId: options.projectId },
    );
    if (!identity) { return; }
    if (identity.kind === 'identity' && identity.auth.source === 'recovery-session') {
      return fail(reply, {
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Break-glass recovery sessions cannot resolve operational workflow approvals.',
      });
    }
    const tenantId = identity.kind === 'identity' ? identity.auth.namespaceId : undefined;
    try {
      const { runId: rawId } = request.params;
      const run = await observability.observeOperation('workflow.approval.list', () =>
        tenantId !== undefined ? hostService.getRun(rawId, tenantId) : hostService.getRun(rawId),
      );

      if (!run) {
        return fail(reply, { code: 'KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND', message: `Workflow run ${rawId} was not found.`, details: { runId: rawId } });
      }
      const runProjectId = getRunProjectId(run, options.projectId);
      if (
        !enforceRunProjectScope(
          identity,
          request.headers,
          reply,
          PERMISSIONS.WORKFLOWS_READ,
          runProjectId,
          options.projectId,
        )
      ) {
        return;
      }

      const pending: Array<{
        jobId: string;
        stepId: string;
        stepName: string;
        specId?: string;
        approvalInteractionId?: string;
        context: Record<string, unknown>;
        waitingSince?: string;
      }> = [];

      for (const job of run.jobs) {
        for (const step of job.steps) {
          if ((step.status as string) === 'waiting_approval') {
            pending.push({
              jobId: job.id,
              stepId: step.id,
              stepName: step.name,
              specId: step.spec.id,
              ...(step.approvalInteractionId ? { approvalInteractionId: step.approvalInteractionId } : {}),
              context: redactSecretsDeep(
                (step.resolvedInputs ?? step.spec.with ?? {}) as Record<string, unknown>,
              ) as Record<string, unknown>,
              waitingSince: step.startedAt,
            });
          }
        }
      }

      return ok({ runId: run.id, pending });
    } catch (error) {
      logger.error('[approvals-api] Error listing pending approvals', error instanceof Error ? error : undefined);
      return fail(reply, { code: 'KB_RUNTIME_APPROVAL_LIST_FAILED', message: error instanceof Error ? error.message : 'Failed to list pending approvals' });
    }
  });

  // POST /api/v1/runs/:runId/approvals/resolve
  server.post<{
    Params: { runId: string };
    Body: {
      jobId: string;
      stepId: string;
      action: 'approve' | 'reject';
      comment?: string;
      data?: Record<string, unknown>;
      explicitContinuationAuthorized?: boolean;
    };
  }>('/api/v1/runs/:runId/approvals/resolve', { schema: { tags: ['Approvals'], summary: 'Approve or reject a pending step' } }, async (request, reply) => {
    const identity = requireWorkflowPermission(
      request.headers,
      reply,
      PERMISSIONS.WORKFLOWS_WRITE,
      { projectId: options.projectId },
    );
    if (!identity) { return; }
    if (identity.kind === 'identity' && identity.auth.source === 'recovery-session') {
      return fail(reply, {
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Break-glass recovery sessions cannot resolve operational workflow approvals.',
      });
    }
    const tenantId = identity.kind === 'identity' ? identity.auth.namespaceId : undefined;
    try {
      const { runId: rawId } = request.params;
      const { jobId, stepId, action, comment, data } = request.body;

      if (!jobId || !stepId || !action) {
        return fail(reply, { code: 'KB_RUNTIME_APPROVAL_INPUT_INVALID', message: 'Missing required fields: jobId, stepId, action' });
      }

      if (action !== 'approve' && action !== 'reject') {
        return fail(reply, { code: 'KB_RUNTIME_APPROVAL_INPUT_INVALID', message: 'action must be "approve" or "reject"' });
      }

      const run = await observability.observeOperation('workflow.approval.get', () =>
        tenantId !== undefined ? hostService.getRun(rawId, tenantId) : hostService.getRun(rawId),
      );
      if (!run) {
        return fail(reply, { code: 'KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND', message: `Workflow run ${rawId} was not found.`, details: { runId: rawId } });
      }
      const runProjectId = getRunProjectId(run, options.projectId);
      if (
        !enforceRunProjectScope(
          identity,
          request.headers,
          reply,
          PERMISSIONS.WORKFLOWS_WRITE,
          runProjectId,
          options.projectId,
        )
      ) {
        return;
      }

      const job = run.jobs.find(j => j.id === jobId);
      if (!job) {
        return fail(reply, { code: 'KB_RUNTIME_JOB_NOT_FOUND', message: 'Job not found' });
      }

      const step = job.steps.find(s => s.id === stepId);
      if (!step) {
        return fail(reply, { code: 'KB_RUNTIME_WORKFLOW_STEP_NOT_FOUND', message: 'Step not found', details: { stepId } });
      }

      if ((step.status as string) !== 'waiting_approval') {
        return fail(reply, { code: 'KB_RUNTIME_APPROVAL_NOT_PENDING', message: `Step is not waiting for approval (current status: ${step.status})` });
      }

      const isSecured = isWorkflowSecuredMode();
      const nowMs = (options.now ?? Date.now)();
      const runTimestamps = run as { startedAt?: string; createdAt?: string };
      const pausedSinceIso = step.startedAt ?? runTimestamps.startedAt ?? runTimestamps.createdAt;
      const pausedSinceMs =
        typeof pausedSinceIso === 'string' ? Date.parse(pausedSinceIso) : Number.NaN;
      const isLongPausedRun =
        !Number.isFinite(pausedSinceMs) ||
        nowMs - pausedSinceMs >= LONG_PAUSE_CONTINUATION_THRESHOLD_MS;
      const requiresContinuationGate =
        isLongPausedRun || request.body.explicitContinuationAuthorized !== undefined;
      if (action === 'approve' && isSecured && requiresContinuationGate) {
        if (!options.rbac) {
          return fail(reply, {
            code: 'KB_AUTH_FORBIDDEN',
            message: 'Workflow approval continuation in secured mode requires RBAC configuration.',
          });
        }
        const runMeta = run.metadata as Record<string, unknown> | undefined;
        const initiatingRef = runMeta?.initiatingPrincipal as
          | InitiatingPrincipalRefWithDeadline
          | undefined;
        const rawExecutionAuthority = runMeta?.executionAuthority as
          | {
              kind?: unknown;
              grantId?: unknown;
              automationId?: unknown;
              trigger?: unknown;
            }
          | undefined;
        const metadataRequiredPermissions = Array.isArray(runMeta?.requiredPermissions)
          ? runMeta.requiredPermissions.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        const requiredPermissions = [
          PERMISSIONS.WORKFLOWS_WRITE,
          ...metadataRequiredPermissions.filter((perm) => perm !== PERMISSIONS.WORKFLOWS_WRITE),
        ];

        if (!initiatingRef && rawExecutionAuthority?.kind === 'automation') {
          const grantId =
            typeof rawExecutionAuthority.grantId === 'string'
              ? rawExecutionAuthority.grantId.trim()
              : '';
          const automationId =
            typeof rawExecutionAuthority.automationId === 'string'
              ? rawExecutionAuthority.automationId.trim()
              : '';
          const trigger = rawExecutionAuthority.trigger;
          const validTrigger = trigger === 'cron' || trigger === 'webhook' || trigger === 'event';
          const grantTenantId =
            (run as { activityTenantId?: string; tenantId?: string }).activityTenantId ??
            (run as { tenantId?: string }).tenantId ??
            tenantId ??
            options.rbac.defaultTenantId;

          if (!grantId || !automationId || !validTrigger || !options.projectId) {
            return fail(reply, {
              code: 'KB_AUTH_FORBIDDEN',
              message: 'Automation run is missing valid AutomationGrant metadata required for continuation.',
            });
          }

          const liveGrant = await options.rbac.automationGrants.getGrant(grantTenantId, grantId);
          if (
            !liveGrant ||
            liveGrant.projectId !== options.projectId ||
            liveGrant.automationId !== automationId ||
            liveGrant.trigger !== trigger
          ) {
            return fail(reply, {
              code: 'KB_AUTH_FORBIDDEN',
              message: `AutomationGrant "${grantId}" is missing, revoked, or does not match this run.`,
            });
          }

          const scoped = await options.rbac.pdp.enumerateScopedPermissions(
            {
              kind: 'automation',
              grantId: liveGrant.grantId,
              automationId: liveGrant.automationId,
              tenantId: grantTenantId,
              projectId: options.projectId,
              trigger: liveGrant.trigger,
              assurance: 'none',
            },
            { projectId: options.projectId },
          );
          let effectivePermissions = scoped.permissions;
          if (Array.isArray(runMeta?.parentExecutionAuthority)) {
            const parentSet = new Set(
              runMeta.parentExecutionAuthority.filter(
                (entry): entry is string => typeof entry === 'string',
              ),
            );
            effectivePermissions = effectivePermissions.filter((perm) => parentSet.has(perm));
          }
          const missingPerm = requiredPermissions.find(
            (perm) => !permissionSetAllows(effectivePermissions, perm),
          );
          if (missingPerm) {
            return fail(reply, {
              code: 'KB_AUTH_FORBIDDEN',
              message: `AutomationGrant "${grantId}" lacks required permission "${missingPerm}" for continuation.`,
              details: { permission: missingPerm },
            });
          }
        } else {
        if (!initiatingRef) {
          return fail(reply, {
            code: 'KB_AUTH_FORBIDDEN',
            message: 'Workflow run is missing initiating authority metadata required for secured continuation.',
          });
        }
        const allowedProjectIds = initiatingRef.credentialConstraints?.allowedProjectIds;
        const projectConstraintFailed =
          Array.isArray(allowedProjectIds) &&
          (!options.projectId || !allowedProjectIds.includes(options.projectId));

        const credentialStatus = projectConstraintFailed
          ? { active: false, tokenExpiresAt: 0 }
          : await isInitiatingCredentialActive(options.rbac, initiatingRef, nowMs);

        const ceilingSets: Array<readonly string[]> = [];
        if (Array.isArray(initiatingRef.submittedExecutionCeiling)) {
          ceilingSets.push(
            initiatingRef.submittedExecutionCeiling.filter(
              (entry): entry is string => typeof entry === 'string',
            ),
          );
        }
        if (Array.isArray(initiatingRef.credentialConstraints?.allowedPermissions)) {
          ceilingSets.push(
            initiatingRef.credentialConstraints.allowedPermissions.filter(
              (entry): entry is string => typeof entry === 'string',
            ),
          );
        }
        if (Array.isArray(runMeta?.parentExecutionAuthority)) {
          ceilingSets.push(
            runMeta.parentExecutionAuthority.filter(
              (entry): entry is string => typeof entry === 'string',
            ),
          );
        }
        const initiatorPermissionsCeiling = intersectPermissionSets(ceilingSets);

        const approver: HumanPrincipal | undefined =
          identity.kind === 'identity' && identity.auth.source === 'browser-session'
            ? {
                kind: 'human',
                userId: identity.auth.userId,
                tenantId: identity.auth.namespaceId,
                source: 'browser-session',
                assurance: identity.auth.assurance ?? 'browser-operator',
              }
            : undefined;
        const initiatorTokenExpiresAt = projectConstraintFailed
          ? 0
          : (credentialStatus.tokenExpiresAt ?? (credentialStatus.active ? undefined : 0));
        const initiatorPrincipalType =
          initiatingRef.principalKind === 'proxy-session' ||
          initiatingRef.credentialId.startsWith('proxy:')
            ? 'proxy-session'
            : initiatingRef.principalKind;

        try {
          await authorizePausedRunContinuation(
            {
              runId: run.id,
              tenantId: initiatingRef.tenantId,
              projectId: options.projectId,
              initiatorUserId: initiatingRef.initiatorUserId ?? initiatingRef.principalId,
              initiatorPrincipalType,
              initiatorCredentialId: initiatingRef.credentialId,
              initiatorPermissionsCeiling,
              authorityValidUntil:
                typeof initiatingRef.authorityValidUntil === 'number' &&
                Number.isFinite(initiatingRef.authorityValidUntil)
                  ? initiatingRef.authorityValidUntil
                  : undefined,
              initiatorTokenExpiresAt,
              credentialValidated: projectConstraintFailed ? false : credentialStatus.active,
              requiredPermissions,
              approver,
              explicitContinuationAuthorized: request.body.explicitContinuationAuthorized === true,
            },
            {
              users: options.rbac.users,
              pdp: options.rbac.pdp,
              audit: options.rbac.securityAudit,
              requireAudit: true,
              now: options.now,
            },
          );
        } catch (error) {
          if (error instanceof GatewayAuthError) {
            return fail(reply, {
              code: 'KB_AUTH_FORBIDDEN',
              message: error.message,
              ...(error.details?.permission
                ? { details: { permission: error.details.permission } }
                : {}),
            });
          }
          throw error;
        }
        }
      }

      const context = options.projectId
        ? identity.kind === 'identity'
          ? activityIdentity(identity.auth, options.projectId)
          : localActivityIdentity(options.projectId)
        : undefined;
      const handled = context
        ? await observability.observeOperation('workflow.approval.answer', () =>
            engine.answerActivityApproval(context, run.id, jobId, stepId, action, data, comment),
          )
        : false;
      if (!handled) {
        const securedMode = isWorkflowSecuredMode();
        const isPatCaller =
          identity.kind === 'identity' && identity.auth.source === 'api-token';
        if (isPatCaller || step.approvalInteractionId || (securedMode && options.projectId)) {
          return fail(reply, {
            code: 'KB_AUTH_FORBIDDEN',
            message: 'Approval resolution requires an authorized activity interaction answer.',
          });
        }
        if (securedMode && (identity.kind !== 'identity' || identity.auth.source !== 'browser-session')) {
          return fail(reply, {
            code: 'KB_AUTH_FORBIDDEN',
            message: 'Legacy approval resolution requires a browser session identity.',
          });
        }
        await observability.observeOperation('workflow.approval.resolve', () =>
          engine.resolveApproval(run.id, jobId, stepId, action, data, comment),
        );
      }

      logger.info('[approvals-api] Approval resolved', {
        runId: run.id,
        jobId,
        stepId,
        action,
        comment,
      });

      return ok({
        runId: run.id,
        jobId,
        stepId,
        action,
        resolved: true,
      });
    } catch (error) {
      if (error instanceof ActivityError) {
        const envelope = activityErrorEnvelope(error, String(request.id));
        const status = isErrorCode(envelope.code) ? getCatalogEntry(envelope.code)?.httpStatus ?? 500 : 500;
        return reply.code(status).send(createUxFailureResult(envelope));
      }
      logger.error('[approvals-api] Error resolving approval', error instanceof Error ? error : undefined);
      return fail(reply, { code: 'KB_RUNTIME_APPROVAL_RESOLVE_FAILED', message: error instanceof Error ? error.message : 'Failed to resolve approval' });
    }
  });
}

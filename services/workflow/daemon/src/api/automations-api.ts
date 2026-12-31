/**
 * @module @kb-labs/workflow-daemon/api/automations-api
 *
 * Project-scoped AutomationGrant management endpoints (`ADR-0063` §4.5, `S-400.11`, `S-402.7`, `S-403.7`).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  GatewayAuthError,
  assertIamImpactAllowed,
  extractCallerActorId,
  type AutomationTriggerKind,
} from '@kb-labs/gateway-auth';
import {
  readForwardedIdentity,
  type AuthContext,
  type ForwardedIdentityHeaders,
} from '@kb-labs/gateway-contracts';
import type { WorkflowSpec } from '@kb-labs/workflow-contracts';
import type {
  ConcurrencyPolicy,
  ResumedWaitEvent,
  WaitEventStore,
  WorkflowEngine,
  WorkflowService,
} from '@kb-labs/workflow-engine';
import type { WorkflowDaemonRbacDeps } from '../rbac-deps.js';
import {
  isWorkflowSecuredMode,
  requireWorkflowIdentity,
  type WorkflowRequestIdentity,
} from './auth-guard.js';
import { ok } from './response.js';

export interface AutomationsAPIOptions {
  readonly server: FastifyInstance;
  readonly projectId?: string;
  readonly rbac?: WorkflowDaemonRbacDeps;
  readonly engine?: WorkflowEngine;
  readonly workflowService?: WorkflowService;
  readonly waitEventStore?: WaitEventStore;
  readonly onWaitMatched?: (matched: ResumedWaitEvent) => Promise<void>;
}

type InternalOrAutomationCaller =
  | { readonly kind: 'local' }
  | { readonly kind: 'service' }
  | { readonly kind: 'identity'; readonly auth: AuthContext };

function requireInternalOrAutomationCaller(
  headers: ForwardedIdentityHeaders,
  reply: FastifyReply,
  expectedProjectId?: string,
): InternalOrAutomationCaller | null {
  const securedMode = isWorkflowSecuredMode();
  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  const hasAuthHeaders = Object.keys(headers).some((name) => {
    const lower = name.toLowerCase();
    return (
      (lower.startsWith('x-kb-auth-') || lower === 'x-internal-secret') &&
      headers[name] !== undefined
    );
  });

  if (!securedMode && (!secret || !hasAuthHeaders)) {
    return { kind: 'local' };
  }

  const verified = readForwardedIdentity(headers, secret);
  if (verified.kind === 'service') {
    return { kind: 'service' };
  }
  if (verified.kind !== 'identity') {
    reply.code(401).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Valid internal gateway or authenticated identity is required.',
        hint: 'Authenticate through the gateway or provide a valid internal service secret.',
      }),
    });
    return null;
  }
  if (verified.auth.source === 'host-runner' || verified.auth.source === 'platform-app') {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
        message: `Credential source "${verified.auth.source}" cannot invoke automation endpoints.`,
      }),
    });
    return null;
  }
  if (
    expectedProjectId &&
    verified.auth.projectId &&
    verified.auth.projectId !== expectedProjectId
  ) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
        message: `Caller is scoped to project "${verified.auth.projectId}", not "${expectedProjectId}".`,
      }),
    });
    return null;
  }
  const authorized =
    verified.auth.type === 'machine' ||
    permissionSetAllows(verified.auth.permissions, PERMISSIONS.WORKFLOWS_WRITE) ||
    permissionSetAllows(verified.auth.permissions, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE);
  if (!authorized) {
    reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
        message: 'Caller lacks permission to invoke automation endpoints.',
      }),
    });
    return null;
  }
  return { kind: 'identity', auth: verified.auth };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identityToCallerPrincipal(
  identity: WorkflowRequestIdentity,
  fallbackTenantId: string,
): AuthenticatedPrincipal {
  if (identity.kind === 'local') {
    return {
      kind: 'local',
      principalId: 'local-admin',
      userId: 'local-admin',
      tenantId: fallbackTenantId,
      assurance: 'owner-reauthenticated',
    };
  }
  const auth = identity.auth;
  if (auth.source === 'api-token') {
    return {
      kind: 'pat',
      tokenId: auth.tokenId ?? auth.userId,
      ownerUserId: auth.userId,
      tenantId: auth.namespaceId,
      allowedProjectIds: auth.patAllowedProjectIds ?? null,
      allowedPermissions: auth.patAllowedPermissions ?? null,
      assurance: 'none',
    };
  }
  if (auth.source === 'proxy-session') {
    return {
      kind: 'proxy-session',
      userId: auth.userId,
      providerNamespaceId: `${auth.namespaceId}:proxy`,
      tenantId: auth.namespaceId,
      assurance: 'none',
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
  return {
    kind: 'human',
    userId: auth.userId,
    ...(auth.tokenId ? { sessionFamilyId: auth.tokenId } : {}),
    tenantId: auth.namespaceId,
    ...(auth.source === 'browser-session' ||
    auth.source === 'cli-session' ||
    auth.source === 'recovery-session'
      ? { source: auth.source }
      : {}),
    assurance:
      auth.assurance ??
      (auth.source === 'browser-session' ? 'browser-operator' : 'human-session'),
  };
}

function sendWorkflowGatewayAuthError(reply: FastifyReply, error: GatewayAuthError): FastifyReply {
  if (error.code === 'KB_AUTH_FORBIDDEN') {
    const permission =
      typeof error.details?.permission === 'string'
        ? error.details.permission
        : typeof error.details?.minimumAssurance === 'string'
          ? error.details.minimumAssurance
          : PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE;
    return reply.code(error.httpStatus).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission },
        message: error.message,
      }),
    });
  }
  if (
    error.code === 'KB_AUTH_PRIVILEGE_ESCALATION' ||
    error.code === 'KB_AUTH_OWNER_PROTECTED' ||
    error.code === 'KB_AUTH_PROJECT_SCOPE_REQUIRED'
  ) {
    return reply.code(error.httpStatus).send({
      ok: false,
      error: createErrorEnvelope(error.code, { message: error.message }),
    });
  }
  return reply.code(error.httpStatus).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', { message: error.message }),
  });
}

export function registerAutomationsAPI(options: AutomationsAPIOptions): void {
  const { server, projectId, rbac, engine, workflowService, waitEventStore, onWaitMatched } = options;

  if (rbac && projectId) {
    const listHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const identity = requireWorkflowIdentity(request.headers as ForwardedIdentityHeaders, reply);
    if (!identity) {
      return;
    }
    const tenantId =
      identity.kind === 'identity' ? identity.auth.namespaceId : rbac.defaultTenantId;
    const principal = identityToCallerPrincipal(identity, tenantId);
    if (identity.kind === 'identity') {
      const [canRead, canManage] = await Promise.all([
        rbac.pdp.authorize({
          principal,
          action: PERMISSIONS.WORKFLOWS_READ,
          resource: { type: 'project', projectId, scope: 'project' },
        }),
        rbac.pdp.authorize({
          principal,
          action: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
          resource: { type: 'project', projectId, scope: 'project' },
        }),
      ]);
      if (!canRead.allow && !canManage.allow) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE },
          }),
        });
      }
    }
    const grants = await rbac.automationGrants.listByProject(tenantId, projectId);
    return ok({ projectId, grants });
  };

  interface UpsertGrantBody {
    grantId?: string;
    automationId?: string;
    trigger?: AutomationTriggerKind;
    allowedPluginIds?: string[];
    allowedPermissions?: string[];
    shell?: {
      allow: string[];
      runtime?: 'sandbox';
    };
    expectedPolicyRevision?: number;
  }

  const upsertHandler = async (
    request: FastifyRequest<{ Body: UpsertGrantBody }>,
    reply: FastifyReply,
  ) => {
    const identity = requireWorkflowIdentity(request.headers as ForwardedIdentityHeaders, reply);
    if (!identity) {
      return;
    }
    const body = request.body ?? {};
    const automationId = typeof body.automationId === 'string' ? body.automationId.trim() : '';
    const trigger = body.trigger;
    if (!automationId || (trigger !== 'cron' && trigger !== 'webhook' && trigger !== 'event')) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'automationId' },
          message: 'automationId and trigger ("cron" | "webhook" | "event") are required.',
        }),
      });
    }
    const allowedPluginIds = Array.isArray(body.allowedPluginIds)
      ? body.allowedPluginIds.map((id) => String(id))
      : [];
    const allowedPermissions = Array.isArray(body.allowedPermissions)
      ? body.allowedPermissions.map((p) => String(p))
      : [];
    const shell =
      body.shell !== undefined
        ? body.shell &&
          typeof body.shell === 'object' &&
          Array.isArray(body.shell.allow) &&
          body.shell.allow.every((entry) => typeof entry === 'string') &&
          (body.shell.runtime === undefined || body.shell.runtime === 'sandbox')
          ? {
              allow: body.shell.allow.map((entry) => entry.trim()),
              ...(body.shell.runtime !== undefined ? { runtime: body.shell.runtime } : {}),
            }
          : null
        : undefined;
    if (
      shell === null ||
      (shell !== undefined && shell.allow.some((entry) => !entry || entry === '*'))
    ) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'shell' },
          message: 'shell must be { allow: string[], runtime?: "sandbox" } without empty entries or "*".',
        }),
      });
    }

    const tenantId =
      identity.kind === 'identity' ? identity.auth.namespaceId : rbac.defaultTenantId;
    const callerPrincipal = identityToCallerPrincipal(identity, tenantId);
    const configuredByUserId = extractCallerActorId(callerPrincipal).trim();
    if (!configuredByUserId) {
      return reply.code(401).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          message: 'Authenticated caller identity is required.',
          hint: 'Authenticate through the gateway with a valid principal identifier.',
        }),
      });
    }

    try {
      await rbac.roles.ensureBuiltInRoles(tenantId);
      const impliedPluginPerms = allowedPluginIds.map((id) => pluginAccessPermissionId(id));
      const existingGrant = await rbac.automationGrants.findByAutomation(
        tenantId,
        projectId,
        automationId,
        trigger,
      );
      if (body.grantId) {
        const byId = await rbac.automationGrants.getGrant(tenantId, body.grantId);
        if (
          (byId &&
            (byId.projectId !== projectId ||
              byId.automationId !== automationId ||
              byId.trigger !== trigger)) ||
          (existingGrant && existingGrant.grantId !== body.grantId)
        ) {
          throw new GatewayAuthError(
            'KB_AUTH_FORBIDDEN',
            'grantId does not match the automation trigger record.',
            { httpStatus: 409 },
          );
        }
      }
      const existingSet = existingGrant
        ? {
            projectId,
            permissions: [
              ...existingGrant.allowedPermissions,
              ...existingGrant.allowedPluginIds.map((id) => pluginAccessPermissionId(id)),
            ],
            allowedPluginIds: existingGrant.allowedPluginIds,
          }
        : null;
      const actorLabel =
        callerPrincipal.kind === 'human'
          ? await rbac.users
              .getById(callerPrincipal.userId)
              .then((u) => u?.displayName || u?.email)
              .catch(() => undefined)
          : undefined;
      const grant = await assertIamImpactAllowed({
        callerPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
        authoritativeScope: { projectId },
        pdp: rbac.pdp,
        docs: rbac.docs,
        users: rbac.users,
        roles: rbac.roles,
        roleBindings: rbac.roleBindings,
        projectMemberships: rbac.projectMemberships,
        policyRevisions: rbac.policyRevisions,
        pluginCatalog: rbac.rbacPluginCatalog,
        audit: rbac.securityAudit,
        existingAutomationGrant: existingSet,
        ...(existingSet ? { removedScopedPermissionSets: [existingSet] } : {}),
        proposedScopedPermissionSets: [
          {
            projectId,
            permissions: [...allowedPermissions, ...impliedPluginPerms],
            allowedPluginIds,
          },
        ],
        expectedPolicyRevision: body.expectedPolicyRevision,
        mutate: async (tx) => {
          // Re-verify existing grant by canonical unique key inside transaction to close TOCTOU window (`H11`, `R2-H4`).
          const txExisting = await rbac.automationGrants.findByAutomation(
            tenantId,
            projectId,
            automationId,
            trigger,
            tx,
          );
          if (body.grantId) {
            const txById = await rbac.automationGrants.getGrant(tenantId, body.grantId, tx);
            if (
              (txById &&
                (txById.projectId !== projectId ||
                  txById.automationId !== automationId ||
                  txById.trigger !== trigger)) ||
              (txExisting && txExisting.grantId !== body.grantId)
            ) {
              throw new GatewayAuthError(
                'KB_AUTH_FORBIDDEN',
                'grantId does not match the automation trigger record.',
                { httpStatus: 409 },
              );
            }
          }
          const sameGrant =
            (!existingGrant && !txExisting) ||
            (Boolean(existingGrant && txExisting) &&
              existingGrant!.grantId === txExisting!.grantId &&
              existingGrant!.revision === txExisting!.revision);
          if (!sameGrant) {
            throw new GatewayAuthError(
              'KB_AUTH_FORBIDDEN',
              'Automation grant changed concurrently; retry with the latest policy revision.',
              { httpStatus: 409 },
            );
          }
          const saved = await rbac.automationGrants.upsertGrant(
            {
              ...(body.grantId ? { grantId: body.grantId } : {}),
              tenantId,
              projectId,
              automationId,
              trigger,
              allowedPluginIds,
              allowedPermissions,
              ...(shell !== undefined ? { shell } : {}),
              configuredByUserId,
            },
            { tx },
          );
          const prevItems = new Set([
            ...(txExisting?.allowedPermissions ?? []),
            ...(txExisting?.allowedPluginIds ?? []).map((id) => pluginAccessPermissionId(id)),
          ]);
          const nextItems = new Set([
            ...allowedPermissions,
            ...allowedPluginIds.map((id) => pluginAccessPermissionId(id)),
          ]);
          const added = [...nextItems].filter((p) => !prevItems.has(p));
          const removed = [...prevItems].filter((p) => !nextItems.has(p));
          await rbac.securityAudit.append(
            {
              tenantId,
              projectId,
              action: 'automation.grant.updated',
              actorId: configuredByUserId,
              actorType: callerPrincipal.kind === 'local' ? 'local' : 'user',
              ...(actorLabel ? { actorLabel } : {}),
              targetType: 'automation-grant',
              targetId: saved.grantId,
              targetLabel: automationId,
              outcome: 'allow',
              requestId: String(request.id),
              details: { trigger, allowedPluginIds, allowedPermissions, diff: { added, removed } },
            },
            { tx },
          );
          return saved;
        },
      });
      rbac.pdp.clearCaches();
      return ok({ grant });
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        return sendWorkflowGatewayAuthError(reply, error);
      }
      throw error;
    }
  };

  const deleteHandler = async (
    request: FastifyRequest<{ Params: { grantId: string } }>,
    reply: FastifyReply,
  ) => {
    const identity = requireWorkflowIdentity(request.headers as ForwardedIdentityHeaders, reply);
    if (!identity) {
      return;
    }
    const tenantId =
      identity.kind === 'identity' ? identity.auth.namespaceId : rbac.defaultTenantId;
    const callerPrincipal = identityToCallerPrincipal(identity, tenantId);
    const { grantId } = request.params;

    try {
      const existing = await rbac.automationGrants.getGrant(tenantId, grantId);
      if (!existing || existing.projectId !== projectId) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'Automation grant not found.',
          }),
        });
      }
      const existingSet = {
        projectId,
        permissions: [
          ...existing.allowedPermissions,
          ...existing.allowedPluginIds.map((id) => pluginAccessPermissionId(id)),
        ],
        allowedPluginIds: existing.allowedPluginIds,
      };
      await assertIamImpactAllowed({
        callerPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
        authoritativeScope: { projectId },
        pdp: rbac.pdp,
        docs: rbac.docs,
        users: rbac.users,
        roles: rbac.roles,
        roleBindings: rbac.roleBindings,
        projectMemberships: rbac.projectMemberships,
        policyRevisions: rbac.policyRevisions,
        pluginCatalog: rbac.rbacPluginCatalog,
        audit: rbac.securityAudit,
        existingAutomationGrant: existingSet,
        removedScopedPermissionSets: [existingSet],
        mutate: async (tx) => {
          const deleted = await rbac.automationGrants.deleteGrant(tenantId, grantId, { tx });
          const deleteActorId = callerPrincipal.kind === 'human' ? callerPrincipal.userId : 'local-admin';
          const deleteActorLabel =
            callerPrincipal.kind === 'human'
              ? await rbac.users
                  .getById(callerPrincipal.userId)
                  .then((u) => u?.displayName || u?.email)
                  .catch(() => undefined)
              : undefined;
          const deletedItems = [
            ...existing.allowedPermissions,
            ...existing.allowedPluginIds.map((id) => pluginAccessPermissionId(id)),
          ];
          await rbac.securityAudit.append(
            {
              tenantId,
              projectId,
              action: 'automation.grant.deleted',
              actorId: deleteActorId,
              actorType: callerPrincipal.kind === 'local' ? 'local' : 'user',
              ...(deleteActorLabel ? { actorLabel: deleteActorLabel } : {}),
              targetType: 'automation-grant',
              targetId: grantId,
              targetLabel: existing.automationId,
              outcome: 'allow',
              requestId: String(request.id),
              details: { diff: { added: [], removed: deletedItems } },
            },
            { tx },
          );
          return deleted;
        },
      });
      rbac.pdp.clearCaches();
      return ok({ deleted: true, grantId });
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        return sendWorkflowGatewayAuthError(reply, error);
      }
      throw error;
    }
  };

    server.get('/api/v1/automations/grants', listHandler);
    server.put<{ Body: UpsertGrantBody }>('/api/v1/automations/grants', upsertHandler);
    server.delete<{ Params: { grantId: string } }>(
      '/api/v1/automations/grants/:grantId',
      deleteHandler,
    );
  }

  interface SubmitAutomationBody {
    workflowId?: string;
    inputs?: Record<string, unknown>;
    eventData?: Record<string, unknown>;
    trigger?: string;
    grantId?: string;
    automationId?: string;
    correlationId?: string;
    causationId?: string;
    causationDepth?: number;
    eventId?: string;
    deliveryId?: string;
    trustedRef?: string;
    sourceRef?: string;
    idempotencyKey?: string;
    concurrencyKey?: string;
    concurrencyPolicy?: ConcurrencyPolicy;
    tenantId?: string;
    projectId?: string;
  }

  if (engine && workflowService) {
    server.post<{ Body: SubmitAutomationBody }>(
      '/api/v1/automations/submit',
      async (request, reply) => {
        const caller = requireInternalOrAutomationCaller(
          request.headers as ForwardedIdentityHeaders,
          reply,
          projectId,
        );
        if (!caller) {
          return;
        }

        const body = request.body ?? {};
        const workflowId = typeof body.workflowId === 'string' ? body.workflowId.trim() : '';
        const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : '';
        const automationId = typeof body.automationId === 'string' ? body.automationId.trim() : '';
        const rawTrigger = body.trigger ?? 'event';
        if (
          !workflowId ||
          !grantId ||
          !automationId ||
          (rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event')
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message:
                'workflowId, grantId, automationId, and trigger ("cron" | "webhook" | "event") are required.',
            }),
          });
        }
        const trigger: AutomationTriggerKind = rawTrigger;

        const bodyProjectId =
          typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
        if (projectId && bodyProjectId && bodyProjectId !== projectId) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
              message: `Requested projectId "${bodyProjectId}" does not match daemon project "${projectId}".`,
            }),
          });
        }
        const resolvedProjectId = projectId ?? bodyProjectId ?? 'default';

        const bodyTenantId =
          typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : undefined;
        if (caller.kind === 'identity' && bodyTenantId && bodyTenantId !== caller.auth.namespaceId) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
              message: 'Requested tenantId does not match caller tenant.',
            }),
          });
        }
        const tenantId =
          caller.kind === 'identity'
            ? caller.auth.namespaceId
            : (bodyTenantId ?? rbac?.defaultTenantId ?? (isWorkflowSecuredMode() ? 'default' : 'local'));

        if (body.inputs !== undefined && !isPlainRecord(body.inputs)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'inputs' },
              message: 'inputs must be an object.',
            }),
          });
        }

        if (body.eventData !== undefined && !isPlainRecord(body.eventData)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'eventData' },
              message: 'eventData must be a plain object.',
            }),
          });
        }

        if (body.causationId !== undefined && typeof body.causationId !== 'string') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'causationId' },
              message: 'causationId must be a string.',
            }),
          });
        }

        if (
          body.causationDepth !== undefined &&
          (typeof body.causationDepth !== 'number' ||
            !Number.isFinite(body.causationDepth) ||
            !Number.isInteger(body.causationDepth) ||
            body.causationDepth < 0)
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'causationDepth' },
              message: 'causationDepth must be a non-negative finite integer.',
            }),
          });
        }

        if (body.trustedRef !== undefined && typeof body.trustedRef !== 'string') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'trustedRef' },
              message: 'trustedRef must be a string.',
            }),
          });
        }

        if (body.sourceRef !== undefined && typeof body.sourceRef !== 'string') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'sourceRef' },
              message: 'sourceRef must be a string.',
            }),
          });
        }

        const concurrencyPolicy = body.concurrencyPolicy;
        if (
          concurrencyPolicy !== undefined &&
          concurrencyPolicy !== 'error' &&
          concurrencyPolicy !== 'skip' &&
          concurrencyPolicy !== 'queue' &&
          concurrencyPolicy !== 'cancel-in-progress'
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'concurrencyPolicy' },
              message:
                'concurrencyPolicy must be one of "error", "skip", "queue", or "cancel-in-progress".',
            }),
          });
        }

        if (rbac?.automationGrants) {
          const liveGrant = await rbac.automationGrants.getGrant(tenantId, grantId);
          if (
            !liveGrant ||
            liveGrant.projectId !== resolvedProjectId ||
            liveGrant.automationId !== automationId ||
            liveGrant.trigger !== trigger
          ) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
                message: `AutomationGrant "${grantId}" is missing, revoked, or does not match automation "${automationId}".`,
              }),
            });
          }
        }

        const workflow = await workflowService.get(workflowId);
        const spec = workflow?.input as WorkflowSpec | undefined;
        if (!workflow || !spec?.jobs) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Executable workflow "${workflowId}" not found.`,
            }),
          });
        }

        const eventData = body.eventData;
        const correlationId =
          typeof body.correlationId === 'string' && body.correlationId.trim()
            ? body.correlationId.trim()
            : undefined;
        const causationId =
          typeof body.causationId === 'string' && body.causationId.trim()
            ? body.causationId.trim()
            : undefined;
        const causationDepth = body.causationDepth;
        const eventId =
          typeof body.eventId === 'string' && body.eventId.trim() ? body.eventId.trim() : undefined;
        const deliveryId =
          typeof body.deliveryId === 'string' && body.deliveryId.trim()
            ? body.deliveryId.trim()
            : undefined;
        const trustedRef =
          typeof body.trustedRef === 'string' && body.trustedRef.trim()
            ? body.trustedRef.trim()
            : undefined;
        const sourceRef =
          typeof body.sourceRef === 'string' && body.sourceRef.trim()
            ? body.sourceRef.trim()
            : undefined;
        const idempotencyKey =
          typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
            ? body.idempotencyKey.trim()
            : undefined;
        const concurrencyKey =
          typeof body.concurrencyKey === 'string' && body.concurrencyKey.trim()
            ? body.concurrencyKey.trim()
            : undefined;

        // Authoritative executionAuthority: NEVER trust any caller-supplied interactive authority (`P0-2`).
        const executionAuthority = {
          kind: 'automation' as const,
          grantId,
          automationId,
          trigger,
        };

        try {
          const result = await engine.submitAutomation({
            projectId: resolvedProjectId,
            subscriptionId: automationId,
            spec,
            activityTenantId: tenantId,
            trigger: {
              type: trigger === 'cron' ? 'schedule' : trigger,
              actor: `automation:${automationId}`,
              ...(eventData ? { data: eventData } : {}),
              ...(body.inputs ? { payload: body.inputs } : {}),
            },
            ...(body.inputs ? { inputs: body.inputs } : {}),
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(concurrencyKey ? { concurrencyGroup: concurrencyKey } : {}),
            concurrencyPolicy: concurrencyPolicy ?? 'error',
            metadata: {
              workflowId,
              automationId,
              executionAuthority,
              ...(correlationId ? { correlationId } : {}),
              ...(causationId ? { causationId } : {}),
              ...(causationDepth !== undefined ? { causationDepth } : {}),
              ...(eventId ? { eventId } : {}),
              ...(deliveryId ? { deliveryId } : {}),
              ...(trustedRef ? { trustedRef } : {}),
              ...(sourceRef ? { sourceRef } : {}),
              ...(concurrencyPolicy ? { concurrencyPolicy } : {}),
            },
          });

          return reply.code(201).send({
            ok: true,
            ...(result.status !== 'suppressed'
              ? (result.run ? { runId: result.run.id } : {})
              : (result.activeRunId ? { runId: result.activeRunId } : {})),
            status: result.status,
            deduplicated: result.status === 'reused' || result.status === 'suppressed',
            ...(result.status === 'admitted' && result.cancelledRunId
              ? { cancelledRunId: result.cancelledRunId }
              : {}),
            ...(result.status === 'suppressed' && result.reason
              ? { reason: result.reason }
              : {}),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('already locked by run ')) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_CONFLICT', { message }),
            });
          }
          throw error;
        }
      },
    );
  }

  interface WaitDeliverBody {
    tenantId?: string;
    projectId?: string;
    eventType?: string;
    correlationKey?: string;
    eventId?: string;
    payload?: Record<string, unknown>;
    receivedAtMs?: number;
  }

  if (waitEventStore) {
    server.post<{ Body: WaitDeliverBody }>(
      '/api/v1/events/wait-deliver',
      async (request, reply) => {
        const caller = requireInternalOrAutomationCaller(
          request.headers as ForwardedIdentityHeaders,
          reply,
          projectId,
        );
        if (!caller) {
          return;
        }

        const body = request.body ?? {};
        const tenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : '';
        const bodyProjectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
        const eventType = typeof body.eventType === 'string' ? body.eventType.trim() : '';
        const correlationKey =
          typeof body.correlationKey === 'string' ? body.correlationKey.trim() : '';
        const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : '';
        if (!tenantId || !bodyProjectId || !eventType || !correlationKey || !eventId) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message:
                'tenantId, projectId, eventType, correlationKey, and eventId are required.',
            }),
          });
        }
        if (caller.kind === 'identity' && tenantId !== caller.auth.namespaceId) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
              message: 'Requested tenantId does not match caller tenant.',
            }),
          });
        }
        if (projectId && bodyProjectId !== projectId) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.WORKFLOWS_WRITE },
              message: `Requested projectId "${bodyProjectId}" does not match daemon project "${projectId}".`,
            }),
          });
        }
        if (body.payload !== undefined && !isPlainRecord(body.payload)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'payload' },
              message: 'payload must be an object.',
            }),
          });
        }
        if (
          body.receivedAtMs !== undefined
          && (typeof body.receivedAtMs !== 'number'
            || !Number.isFinite(body.receivedAtMs)
            || body.receivedAtMs < 0)
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'receivedAtMs' },
              message: 'receivedAtMs must be a finite non-negative number.',
            }),
          });
        }

        const matched = await waitEventStore.deliverEvent({
          tenantId,
          projectId: bodyProjectId,
          eventType,
          correlationKey,
          eventId,
          ...(body.payload !== undefined ? { payload: body.payload } : {}),
          ...(body.receivedAtMs !== undefined ? { receivedAtMs: body.receivedAtMs } : {}),
        });
        if (onWaitMatched) {
          for (const item of matched) {
            await onWaitMatched(item);
          }
        }
        return reply.code(200).send({
          ok: true,
          matched: matched.length,
          resumedRunIds: matched.map((item) => item.runId),
          waits: matched,
        });
      },
    );
  }
}

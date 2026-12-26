/**
 * @module @kb-labs/workflow-daemon/api/automations-api
 *
 * Project-scoped AutomationGrant management endpoints (`ADR-0063` §4.5, `S-400.11`, `S-402.7`, `S-403.7`).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  GatewayAuthError,
  assertIamImpactAllowed,
  type AutomationTriggerKind,
} from '@kb-labs/gateway-auth';
import type { ForwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { WorkflowDaemonRbacDeps } from '../rbac-deps.js';
import { requireWorkflowIdentity, type WorkflowRequestIdentity } from './auth-guard.js';
import { ok } from './response.js';

export interface AutomationsAPIOptions {
  readonly server: FastifyInstance;
  readonly projectId: string;
  readonly rbac: WorkflowDaemonRbacDeps;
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
  const { server, projectId, rbac } = options;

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
    const configuredByUserId =
      callerPrincipal.kind === 'human' ? callerPrincipal.userId : 'local-admin';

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
          return rbac.automationGrants.upsertGrant(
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
        mutate: async (tx) => rbac.automationGrants.deleteGrant(tenantId, grantId, { tx }),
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

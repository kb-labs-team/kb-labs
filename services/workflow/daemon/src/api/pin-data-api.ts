/**
 * @module @kb-labs/workflow-daemon/api/pin-data-api
 *
 * Sanitized, encrypted, private-by-default Pin Data REST API (ADR-0072 §3.1, S-452).
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { createErrorEnvelope, type IDocumentDatabase, type ILogger } from '@kb-labs/core-platform';
import type { ForwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { OperationObserver } from '@kb-labs/shared-http';
import {
  PinDataScopeSchema,
  PinDataSourceKindSchema,
  PinDataTtlSchema,
  type PinDataScope,
  type PinDataSourceKind,
  type PinDataTtl,
} from '@kb-labs/workflow-contracts';
import {
  PinDataAccessError,
  PinDataStore,
  type PinDataActor,
  type PinDataRecord,
} from '@kb-labs/workflow-engine';
import {
  isWorkflowSecuredMode,
  requireWorkflowPermission,
  type WorkflowRequestIdentity,
} from './auth-guard.js';

export interface RegisterPinDataAPIOptions {
  readonly server: FastifyInstance;
  readonly workspaceRoot: string;
  readonly logger: ILogger;
  readonly observability: OperationObserver;
  readonly projectId?: string;
  readonly documentDatabase?: IDocumentDatabase;
  readonly pinDataStore?: PinDataStore;
}

interface WorkflowParams {
  id: string;
}

interface PinNodeParams extends WorkflowParams {
  nodeKey: string;
}

interface ListPinsQuery {
  nodeKey?: string;
  contractFingerprint?: string;
}

interface PutPinBody {
  payload?: unknown;
  ttl?: PinDataTtl;
  scope?: PinDataScope;
  sourceKind?: PinDataSourceKind;
  sourceId?: string;
  contractFingerprint?: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/;

function isSafeSegment(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('..') &&
    SAFE_ID_RE.test(value)
  );
}

function actorFromIdentity(
  identity: WorkflowRequestIdentity,
  fallbackProjectId: string,
  headers: ForwardedIdentityHeaders,
): PinDataActor {
  if (identity.kind === 'local') {
    const headerOwner = headers['x-kb-local-owner'];
    const ownerId =
      typeof headerOwner === 'string' && headerOwner.trim().length > 0
        ? headerOwner.trim()
        : 'local';
    return {
      tenantId: 'local',
      projectId: fallbackProjectId,
      ownerId,
      canShare: true,
      isLocal: true,
    };
  }

  const auth = identity.auth;
  const hasOperatorAssurance =
    auth.source === 'browser-session' ||
    auth.assurance === 'browser-operator' ||
    auth.assurance === 'owner-reauthenticated';
  const hasSharePerm =
    hasOperatorAssurance &&
    (permissionSetAllows(auth.permissions, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE) ||
      permissionSetAllows(auth.permissions, PERMISSIONS.WORKFLOWS_WRITE));

  return {
    tenantId: auth.namespaceId,
    projectId: auth.projectId ?? fallbackProjectId,
    ownerId: auth.userId,
    canShare: hasSharePerm,
    isLocal: false,
  };
}

function toPublicPinView(record: PinDataRecord): Omit<PinDataRecord, 'expiresAtMs'> {
  const { expiresAtMs: _expiresAtMs, ...rest } = record;
  return rest;
}

async function computeDiskFingerprint(workflowsDir: string, workflowId: string): Promise<string | undefined> {
  const stem = workflowId.replace(/\.(?:yaml|yml)$/, '');
  for (const fileName of [`${stem}.yaml`, `${stem}.yml`]) {
    try {
      const content = await readFile(resolve(workflowsDir, fileName), 'utf8');
      return createHash('sha256').update(content, 'utf8').digest('hex');
    } catch {
      // Try next extension.
    }
  }
  return undefined;
}

function sendPinAccessError(reply: FastifyReply, error: PinDataAccessError): FastifyReply {
  if (error.statusCode === 403) {
    return reply.code(403).send({
      ok: false,
      code: 'KB_AUTH_FORBIDDEN',
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: PERMISSIONS.WORKFLOWS_READ },
        message: error.message,
      }),
    });
  }
  return reply.code(404).send({
    ok: false,
    code: 'KB_RUNTIME_WORKFLOW_NOT_FOUND',
    error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
      message: error.message,
    }),
  });
}

export function registerPinDataAPI(options: RegisterPinDataAPIOptions): void {
  const { server, workspaceRoot, logger, observability, projectId, documentDatabase } = options;
  const resolvedProjectId = projectId ?? 'default';
  const workflowsDir = resolve(workspaceRoot, '.kb', 'workflows');
  const pinStore =
    options.pinDataStore ??
    new PinDataStore({
      ...(documentDatabase ? { documentDatabase } : {}),
      keyStoreDir: join(workspaceRoot, '.kb'),
    });

  // GET /api/v1/workflows/:id/pins
  server.get<{ Params: WorkflowParams; Querystring: ListPinsQuery }>(
    '/api/v1/workflows/:id/pins',
    {
      schema: {
        tags: ['Workflow Pin Data'],
        summary: 'List sanitized, non-expired pinned samples scoped to the caller',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_READ,
        { projectId },
      );
      if (!identity) {
        return;
      }

      const workflowId = request.params.id;
      if (!isSafeSegment(workflowId)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: `Invalid workflow ID "${workflowId}".`,
          }),
        });
      }

      const actor = actorFromIdentity(
        identity,
        resolvedProjectId,
        request.headers as ForwardedIdentityHeaders,
      );
      const currentFingerprint =
        request.query.contractFingerprint ?? (await computeDiskFingerprint(workflowsDir, workflowId));

      return observability.observeOperation('workflow.pins.list', async () => {
        if (request.query.nodeKey !== undefined) {
          if (!isSafeSegment(request.query.nodeKey)) {
            return reply.code(400).send({
              ok: false,
              code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
              error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
                message: `Invalid nodeKey "${request.query.nodeKey}".`,
              }),
            });
          }
          try {
            const pin = await pinStore.getPin(workflowId, request.query.nodeKey, actor, {
              ...(currentFingerprint ? { currentContractFingerprint: currentFingerprint } : {}),
            });
            if (!pin) {
              return reply.code(404).send({
                ok: false,
                code: 'PIN_NOT_FOUND',
                error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
                  message: `Pinned sample "${request.query.nodeKey}" not found or expired.`,
                }),
              });
            }
            return {
              ok: true,
              workflowId,
              pins: [toPublicPinView(pin)],
            };
          } catch (error) {
            if (error instanceof PinDataAccessError) {
              return sendPinAccessError(reply, error);
            }
            throw error;
          }
        }

        const pins = await pinStore.listPins(workflowId, actor, {
          ...(currentFingerprint ? { currentContractFingerprint: currentFingerprint } : {}),
        });
        return {
          ok: true,
          workflowId,
          pins: pins.map(toPublicPinView),
        };
      });
    },
  );

  // GET /api/v1/workflows/:id/pins/:nodeKey
  server.get<{ Params: PinNodeParams; Querystring: { contractFingerprint?: string } }>(
    '/api/v1/workflows/:id/pins/:nodeKey',
    {
      schema: {
        tags: ['Workflow Pin Data'],
        summary: 'Read a single sanitized pinned sample with scope and TTL enforcement',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_READ,
        { projectId },
      );
      if (!identity) {
        return;
      }

      const { id: workflowId, nodeKey } = request.params;
      if (!isSafeSegment(workflowId) || !isSafeSegment(nodeKey)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'Invalid workflow ID or nodeKey.',
          }),
        });
      }

      const actor = actorFromIdentity(
        identity,
        resolvedProjectId,
        request.headers as ForwardedIdentityHeaders,
      );
      const currentFingerprint =
        request.query.contractFingerprint ?? (await computeDiskFingerprint(workflowsDir, workflowId));

      try {
        const pin = await pinStore.getPin(workflowId, nodeKey, actor, {
          ...(currentFingerprint ? { currentContractFingerprint: currentFingerprint } : {}),
        });
        if (!pin) {
          return reply.code(404).send({
            ok: false,
            code: 'PIN_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Pinned sample "${nodeKey}" not found or expired.`,
            }),
          });
        }
        return {
          ok: true,
          pin: toPublicPinView(pin),
        };
      } catch (error) {
        if (error instanceof PinDataAccessError) {
          return sendPinAccessError(reply, error);
        }
        throw error;
      }
    },
  );

  // PUT /api/v1/workflows/:id/pins/:nodeKey
  server.put<{ Params: PinNodeParams; Body: PutPinBody }>(
    '/api/v1/workflows/:id/pins/:nodeKey',
    {
      schema: {
        tags: ['Workflow Pin Data'],
        summary: 'Sanitize, encrypt, and persist a pinned sample with TTL and private-by-default scope',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_WRITE,
        { projectId },
      );
      if (!identity) {
        return;
      }

      const { id: workflowId, nodeKey } = request.params;
      if (!isSafeSegment(workflowId) || !isSafeSegment(nodeKey)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'Invalid workflow ID or nodeKey.',
          }),
        });
      }

      const body = request.body ?? {};
      if (body.payload === undefined) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'payload is required.',
          }),
        });
      }

      const ttlResult = PinDataTtlSchema.safeParse(body.ttl ?? 'session');
      if (!ttlResult.success) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'ttl must be one of: session, 24h, 7d.',
          }),
        });
      }

      const scopeResult = PinDataScopeSchema.safeParse(body.scope ?? 'private');
      if (!scopeResult.success) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'scope must be one of: private, project.',
          }),
        });
      }

      const sourceKindResult = PinDataSourceKindSchema.safeParse(body.sourceKind ?? 'step_output');
      if (!sourceKindResult.success) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'sourceKind must be one of: delivery, step_output, fixture.',
          }),
        });
      }

      const actor = actorFromIdentity(
        identity,
        resolvedProjectId,
        request.headers as ForwardedIdentityHeaders,
      );

      if (scopeResult.data === 'project' && isWorkflowSecuredMode() && !actor.canShare) {
        return reply.code(403).send({
          ok: false,
          code: 'KB_AUTH_FORBIDDEN',
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE },
            message: 'Sharing a pinned sample with the project requires operator share permission.',
          }),
        });
      }

      const contractFingerprint =
        typeof body.contractFingerprint === 'string' && body.contractFingerprint.trim().length > 0
          ? body.contractFingerprint.trim()
          : await computeDiskFingerprint(workflowsDir, workflowId);

      return observability.observeOperation('workflow.pins.put', async () => {
        const stored = await pinStore.putPin({
          tenantId: actor.tenantId,
          projectId: actor.projectId,
          workflowId,
          nodeKey,
          ownerId: actor.ownerId,
          scope: scopeResult.data,
          ttl: ttlResult.data,
          sourceKind: sourceKindResult.data,
          ...(typeof body.sourceId === 'string' && body.sourceId.trim()
            ? { sourceId: body.sourceId.trim() }
            : {}),
          payload: body.payload,
          ...(contractFingerprint ? { contractFingerprint } : {}),
        });

        return {
          ok: true,
          pin: toPublicPinView(stored),
        };
      });
    },
  );

  // DELETE /api/v1/workflows/:id/pins/:nodeKey
  server.delete<{ Params: PinNodeParams }>(
    '/api/v1/workflows/:id/pins/:nodeKey',
    {
      schema: {
        tags: ['Workflow Pin Data'],
        summary: 'Physically delete a pinned sample',
      },
    },
    async (request, reply) => {
      const identity = requireWorkflowPermission(
        request.headers as ForwardedIdentityHeaders,
        reply,
        PERMISSIONS.WORKFLOWS_WRITE,
        { projectId },
      );
      if (!identity) {
        return;
      }

      const { id: workflowId, nodeKey } = request.params;
      if (!isSafeSegment(workflowId) || !isSafeSegment(nodeKey)) {
        return reply.code(400).send({
          ok: false,
          code: 'KB_RUNTIME_WORKFLOW_INPUT_INVALID',
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_INPUT_INVALID', {
            message: 'Invalid workflow ID or nodeKey.',
          }),
        });
      }

      const actor = actorFromIdentity(
        identity,
        resolvedProjectId,
        request.headers as ForwardedIdentityHeaders,
      );

      try {
        const result = await pinStore.deletePin(workflowId, nodeKey, actor);
        if (!result.deleted) {
          return reply.code(404).send({
            ok: false,
            code: 'PIN_NOT_FOUND',
            error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_NOT_FOUND', {
              message: `Pinned sample "${nodeKey}" not found or already expired.`,
            }),
          });
        }
        return {
          ok: true,
          deleted: true,
          workflowId,
          nodeKey,
        };
      } catch (error) {
        if (error instanceof PinDataAccessError) {
          return sendPinAccessError(reply, error);
        }
        throw error;
      }
    },
  );

  logger.info('[pin-data-api] Workflow pin data API endpoints registered');
}

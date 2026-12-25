/**
 * @module gateway-app/execute/routes
 *
 * POST /api/v1/execute — Execute handler via Gateway with ndjson streaming.
 * POST /api/v1/execute/:executionId/cancel — Cancel an active execution.
 *
 * Enforces ADR-0063 §5.3 project-scoped plugin perimeter (`S-402.4`, `S-402.6`, `S-402.8`):
 * - Requires authoritative `projectId` (`400 KB_AUTH_PROJECT_SCOPE_REQUIRED`) in secured mode.
 * - Verifies manifest surface (`handlerRef`) against discovered plugin manifests.
 * - Authorizes `projects:read` + `plugin:<pluginId>:access` + surface `requiredPermissions`
 *   on `projectId` **BEFORE** host dispatch or `200` NDJSON header flush!
 * - Enforces project + plugin permission on `POST /api/v1/execute/:executionId/cancel`.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  resolvePluginPermissionId,
  type CancellationReason,
} from '@kb-labs/core-contracts';
import {
  ErrorEnvelopeError,
  createErrorEnvelope,
  logDiagnosticEvent,
  type ILogger,
} from '@kb-labs/core-platform';
import { ExecuteRequestSchema, type ExecutionEventMessage } from '@kb-labs/gateway-contracts';
import type { IPolicyDecisionPoint, UnifiedPolicyDecisionPoint } from '@kb-labs/gateway-auth';
import {
  getSurfaceRequiredPermissions,
  type IEntityRegistry,
  type ManifestV3,
  type PluginCallerDescriptor,
  type PluginContextDescriptor,
} from '@kb-labs/plugin-contracts';
import { sendAuthError } from '../auth/error-response.js';
import { authContextToPrincipal } from '../auth/session-assurance.js';
import { subscriptionRegistry } from '../clients/subscription-registry.js';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { uxErrorResponses } from '../route-schema.js';
import { CancelledError } from './errors.js';
import { executionRegistry } from './execution-registry.js';
import { executeWithRetry } from './retry-executor.js';

export interface ExecuteRouteOptions {
  readonly authEnabled?: boolean;
  readonly pdp?: IPolicyDecisionPoint;
  readonly catalog?: IEntityRegistry;
  readonly getManifests?: () => readonly { pluginId: string; manifest: ManifestV3 }[];
}

function isUnifiedPdp(pdp?: IPolicyDecisionPoint): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(pdp && 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function');
}

function normalizeHandlerPath(ref: string): string {
  const withoutExport = ref.split('#', 1)[0] ?? ref;
  return withoutExport.trim().replace(/^\.\/+/, '');
}

interface MatchedSurfaceResult {
  readonly matched: true;
  readonly requiredPermissions: string[];
}

function matchManifestSurface(
  manifest: ManifestV3,
  handlerRef: string,
  options: {
    readonly commandPath?: string;
    readonly surfaceKind?: 'cli' | 'workflow' | 'job' | 'rest' | 'webhook';
    readonly surfaceId?: string;
  },
): MatchedSurfaceResult | { readonly matched: false; readonly reason: string } {
  const targetRef = normalizeHandlerPath(handlerRef);
  if (!targetRef || targetRef.includes('..')) {
    return { matched: false, reason: 'Invalid handlerRef path.' };
  }

  const matches: Array<{ kind: string; id: string; requiredPermissions: string[] }> = [];
  const collectRequired = (surface: { requiredPermissions?: readonly string[]; permissions?: unknown }): string[] => {
    const raw = getSurfaceRequiredPermissions(surface);
    return raw.map((perm) => resolvePluginPermissionId(manifest.id, perm));
  };

  for (const cmd of manifest.cli?.commands ?? []) {
    if (cmd.handler && normalizeHandlerPath(cmd.handler) === targetRef) {
      const cmdId = cmd.path.trim();
      if (options.surfaceKind && options.surfaceKind !== 'cli') {
        continue;
      }
      if (
        options.commandPath &&
        options.commandPath !== cmdId &&
        !(cmd.aliases ?? []).includes(options.commandPath)
      ) {
        continue;
      }
      matches.push({ kind: 'cli', id: cmdId, requiredPermissions: collectRequired(cmd) });
    }
  }

  for (const wf of manifest.workflows?.handlers ?? []) {
    if (wf.handler && normalizeHandlerPath(wf.handler) === targetRef) {
      if (options.surfaceKind && options.surfaceKind !== 'workflow') {
        continue;
      }
      if (options.surfaceId && options.surfaceId !== wf.id) {
        continue;
      }
      matches.push({ kind: 'workflow', id: wf.id, requiredPermissions: collectRequired(wf) });
    }
  }

  for (const job of manifest.jobs?.handlers ?? []) {
    if (job.handler && normalizeHandlerPath(job.handler) === targetRef) {
      if (options.surfaceKind && options.surfaceKind !== 'job') {
        continue;
      }
      if (options.surfaceId && options.surfaceId !== job.id) {
        continue;
      }
      matches.push({ kind: 'job', id: job.id, requiredPermissions: collectRequired(job) });
    }
  }

  for (const route of manifest.rest?.routes ?? []) {
    if (route.handler && normalizeHandlerPath(route.handler) === targetRef) {
      if (options.surfaceKind && options.surfaceKind !== 'rest') {
        continue;
      }
      matches.push({
        kind: 'rest',
        id: `${route.method} ${route.path}`,
        requiredPermissions: collectRequired(route),
      });
    }
  }

  for (const wh of manifest.webhooks?.handlers ?? []) {
    if (wh.handler && normalizeHandlerPath(wh.handler) === targetRef) {
      if (options.surfaceKind && options.surfaceKind !== 'webhook') {
        continue;
      }
      matches.push({ kind: 'webhook', id: wh.event, requiredPermissions: collectRequired(wh) });
    }
  }

  if (matches.length === 0) {
    return {
      matched: false,
      reason: `Handler "${handlerRef}" is not registered on any surface of plugin "${manifest.id}".`,
    };
  }

  // Fail closed if multiple surfaces share the same handlerRef with conflicting permission requirements (`S-402.6b`)
  if (matches.length > 1) {
    const sigs = new Set(
      matches.map((m) => [...m.requiredPermissions].sort().join(',')),
    );
    if (sigs.size > 1) {
      return {
        matched: false,
        reason: `Ambiguous handlerRef "${handlerRef}" matches multiple surfaces with conflicting requiredPermissions; specify surfaceKind/surfaceId/commandPath.`,
      };
    }
  }

  return {
    matched: true,
    requiredPermissions: matches[0]!.requiredPermissions,
  };
}

export function registerExecuteRoutes(
  app: FastifyInstance,
  logger: ILogger,
  options: ExecuteRouteOptions = {},
): void {
  const resolveManifests = (): readonly { pluginId: string; manifest: ManifestV3 }[] | undefined => {
    if (options.getManifests) {
      try {
        return options.getManifests();
      } catch {
        return undefined;
      }
    }
    if (options.catalog) {
      try {
        return options.catalog.snapshot().manifests;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  /**
   * POST /api/v1/execute
   */
  app.post(
    '/api/v1/execute',
    {
      config: { ux: 'raw' },
      schema: { tags: ['Execute'], summary: 'Execute a plugin handler', hide: true },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }

      const parsed = ExecuteRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Bad Request', issues: parsed.error.issues });
      }

      const {
        pluginId,
        handlerRef,
        exportName,
        projectId,
        commandPath,
        surfaceKind,
        surfaceId,
        input,
        timeoutMs,
      } = parsed.data;
      const executionId = randomUUID();
      const requestId = randomUUID();
      const startTime = Date.now();

      const isPatCaller = auth.source === 'api-token' || request.principal?.kind === 'pat';
      const enforceRbacForRequest = options.authEnabled === true || isPatCaller;

      let callerDescriptor: PluginCallerDescriptor | undefined;
      let resolvedPluginVersion = '0.0.0';

      if (enforceRbacForRequest) {
        if (!isUnifiedPdp(options.pdp)) {
          return reply.code(503).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
              message: 'Unified PDP is unavailable; cannot authorize delegated execution.',
              correlationId: String(request.id),
            }),
          });
        }
        if (!projectId || !projectId.trim()) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_PROJECT_SCOPE_REQUIRED', {
              message: isPatCaller
                ? 'projectId is required for delegated API token execution.'
                : 'projectId is required for POST /api/v1/execute in secured mode.',
              correlationId: String(request.id),
            }),
          });
        }

        const manifests = resolveManifests();
        if (!manifests) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'manifest_catalog' },
              message: 'Authoritative plugin manifest catalog is unavailable in secured mode.',
              correlationId: String(request.id),
            }),
          });
        }

        const pluginEntry = manifests.find(
          (m) => m.pluginId === pluginId || m.manifest.id === pluginId,
        );
        if (!pluginEntry) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: pluginAccessPermissionId(pluginId) },
              message: `Plugin "${pluginId}" is not installed or registered.`,
              correlationId: String(request.id),
            }),
          });
        }
        resolvedPluginVersion = pluginEntry.manifest.version ?? '0.0.0';

        const surfaceMatch = matchManifestSurface(pluginEntry.manifest, handlerRef, {
          commandPath,
          surfaceKind,
          surfaceId,
        });
        if (!surfaceMatch.matched) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: pluginAccessPermissionId(pluginId) },
              message: surfaceMatch.reason,
              correlationId: String(request.id),
            }),
          });
        }
        const surfaceRequiredPermissions = surfaceMatch.requiredPermissions;

        const principal = request.principal ?? authContextToPrincipal(auth);
        const scoped = await options.pdp.enumerateScopedPermissions(principal, { projectId });

        const accessPerm = pluginAccessPermissionId(pluginId);
        const checks = [PERMISSIONS.PROJECTS_READ, accessPerm, ...surfaceRequiredPermissions];
        for (const requiredPerm of checks) {
          if (!permissionSetAllows(scoped.permissions, requiredPerm)) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: requiredPerm },
                message: `Caller lacks required permission "${requiredPerm}" on project "${projectId}".`,
                correlationId: String(request.id),
              }),
            });
          }
        }

        callerDescriptor = {
          authenticated: true,
          principalType:
            auth.source === 'api-token'
              ? 'pat'
              : auth.source === 'proxy-session'
                ? 'proxy-session'
                : auth.source === 'platform-app'
                  ? 'platform-app'
                  : auth.type === 'machine'
                    ? 'machine'
                    : 'user',
          principalId: auth.source === 'api-token' ? (auth.tokenId ?? auth.userId) : auth.userId,
          ...(auth.source ? { source: auth.source } : {}),
          ...(auth.assurance ? { assurance: auth.assurance } : {}),
          userId: auth.userId,
          tenantId: auth.namespaceId,
          projectId,
          permissions: scoped.permissions,
          policyRevision: scoped.policyRevision,
        };
      }

      logger.info('Execute request received', {
        executionId,
        pluginId,
        handlerRef,
        namespaceId: auth.namespaceId,
        ...(projectId ? { projectId } : {}),
      });

      const hostId = projectId
        ? (() => {
            const lookup = globalDispatcher.firstHostForProject(
              auth.namespaceId,
              projectId,
              'execution',
              { requireExplicitProjectMatch: enforceRbacForRequest },
            );
            return lookup.ok ? lookup.hostId : null;
          })()
        : globalDispatcher.firstHostWithCapability(auth.namespaceId, 'execution');
      if (!hostId) {
        logDiagnosticEvent(logger, {
          domain: 'service',
          event: 'gateway.execution.dispatch',
          level: 'warn',
          reasonCode: 'execution_host_unavailable',
          correlationId: requestId,
          message: projectId
            ? `No execution host connected for project "${projectId}" in namespace`
            : 'No execution host connected for namespace',
          outcome: 'failed',
          serviceId: 'gateway',
          evidence: {
            namespaceId: auth.namespaceId,
            ...(projectId ? { projectId } : {}),
            pluginId,
            handlerRef,
          },
        });
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
            correlationId: requestId,
          }),
        });
      }

      const signal = executionRegistry.register({
        executionId,
        requestId,
        namespaceId: auth.namespaceId,
        ...(projectId ? { projectId } : {}),
        hostId,
        pluginId,
        handlerRef,
        initiatorUserId: auth.userId,
        ...(auth.tokenId ? { initiatorTokenId: auth.tokenId } : {}),
      });

      reply.raw.on('close', () => {
        if (!reply.raw.writableFinished && !signal.aborted) {
          executionRegistry.cancel(executionId, 'disconnect');
        }
      });

      reply.raw.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Transfer-Encoding': 'chunked',
        'Cache-Control': 'no-cache',
        'X-Execution-Id': executionId,
      });
      reply.raw.flushHeaders();

      const writeEvent = (event: ExecutionEventMessage): void => {
        const payload = JSON.stringify(event) + '\n';
        if (!reply.raw.writableEnded) {
          reply.raw.write(payload);
        }
        subscriptionRegistry.broadcast(executionId, event);
      };

      try {
        const descriptor: PluginContextDescriptor = {
          hostType: surfaceKind === 'workflow' ? 'workflow' : surfaceKind === 'webhook' ? 'webhook' : surfaceKind === 'rest' ? 'rest' : 'cli',
          hostContext:
            surfaceKind === 'workflow'
              ? { host: 'workflow', workflowId: surfaceId ?? executionId, runId: executionId, stepId: handlerRef }
              : surfaceKind === 'webhook'
                ? { host: 'webhook', event: surfaceId ?? handlerRef, namespaceId: auth.namespaceId, webhookId: executionId }
                : surfaceKind === 'rest'
                  ? { host: 'rest', method: 'POST', path: handlerRef, requestId, traceId: requestId, tenantId: auth.namespaceId, userId: auth.userId, securedMode: enforceRbacForRequest }
                  : { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
          permissions: {},
          pluginId,
          pluginVersion: resolvedPluginVersion,
          requestId,
          executionId,
          tenantId: auth.namespaceId,
          ...(projectId ? { projectId } : {}),
          mode: enforceRbacForRequest ? 'secured' : 'local',
          userId: auth.userId,
          ...(callerDescriptor ? { caller: callerDescriptor } : {}),
        };
        const dispatchPayload: Record<string, unknown> = {
          pluginId,
          handlerRef,
          exportName,
          input,
          executionId,
          requestId,
          timeoutMs,
          descriptor,
        };

        const result = await executeWithRetry(
          { executionId, requestId, signal, config: undefined, write: writeEvent },
          () =>
            globalDispatcher.call(auth.namespaceId, hostId, 'execution', 'execute', [
              dispatchPayload,
            ]),
        );

        writeEvent({
          type: 'execution:done',
          requestId,
          executionId,
          exitCode: 0,
          durationMs: Date.now() - startTime,
          metadata: { result: result as Record<string, unknown> },
        });
      } catch (err) {
        if (err instanceof CancelledError) {
          writeEvent({
            type: 'execution:cancelled',
            requestId,
            executionId,
            reason: err.reason ?? 'user',
            durationMs: Date.now() - startTime,
          });

          writeEvent({
            type: 'execution:done',
            requestId,
            executionId,
            exitCode: 130,
            durationMs: Date.now() - startTime,
          });
        } else {
          const envelope =
            err instanceof ErrorEnvelopeError
              ? err.envelope
              : createErrorEnvelope('KB_RUNTIME_UNEXPECTED', { correlationId: requestId });

          writeEvent({
            type: 'execution:error',
            requestId,
            executionId,
            error: envelope,
          });

          writeEvent({
            type: 'execution:done',
            requestId,
            executionId,
            exitCode: 1,
            durationMs: Date.now() - startTime,
          });
        }
      } finally {
        executionRegistry.remove(executionId);
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    },
  );

  /**
   * POST /api/v1/execute/:executionId/cancel (`S-402.8`)
   */
  app.post(
    '/api/v1/execute/:executionId/cancel',
    {
      config: { uxFixture: { validResult: 'error-envelope' } },
      schema: {
        tags: ['Execute'],
        summary: 'Cancel an active execution',
        params: {
          type: 'object',
          properties: { executionId: { type: 'string', minLength: 1 } },
          required: ['executionId'],
          additionalProperties: false,
        },
        querystring: { type: 'object', properties: {}, additionalProperties: false },
        body: {
          type: 'object',
          properties: {
            reason: { type: 'string', enum: ['user', 'timeout', 'disconnect', 'system'] },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              executionId: { type: 'string' },
              status: { type: 'string', enum: ['cancelled', 'already_cancelled'] },
              reason: { type: 'string' },
            },
            required: ['executionId', 'status', 'reason'],
          },
          ...uxErrorResponses([401, 403, 404, 409]),
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }

      const { executionId } = request.params as { executionId: string };
      const body = request.body as { reason?: string } | undefined;
      const reason = (body?.reason ?? 'user') as CancellationReason;

      const execution = executionRegistry.get(executionId);
      if (!execution) {
        return reply.code(404).send({ error: 'Execution not found or already completed' });
      }

      if (execution.namespaceId !== auth.namespaceId) {
        return sendAuthError(reply, 403, undefined, 'Execution belongs to another namespace');
      }

      const isPatCaller = auth.source === 'api-token' || request.principal?.kind === 'pat';
      const enforceRbacForRequest = options.authEnabled === true || isPatCaller;

      if (enforceRbacForRequest) {
        if (!isUnifiedPdp(options.pdp)) {
          return reply.code(503).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
              message: 'Unified PDP is unavailable; cannot authorize execution cancellation.',
              correlationId: String(request.id),
            }),
          });
        }
        if (!execution.projectId) {
          if (isPatCaller) {
            return sendAuthError(
              reply,
              403,
              undefined,
              'Delegated API tokens can only cancel project-scoped executions.',
            );
          }
        } else {
          const principal = request.principal ?? authContextToPrincipal(auth);
          const scoped = await options.pdp.enumerateScopedPermissions(principal, {
            projectId: execution.projectId,
          });
          const accessPerm = pluginAccessPermissionId(execution.pluginId);
          if (!permissionSetAllows(scoped.permissions, PERMISSIONS.PROJECTS_READ)) {
            return sendAuthError(reply, 403, PERMISSIONS.PROJECTS_READ);
          }
          if (!permissionSetAllows(scoped.permissions, accessPerm)) {
            return sendAuthError(reply, 403, accessPerm);
          }
        }
      }

      const cancelled = executionRegistry.cancel(executionId, reason);

      logger.info('Cancel request processed', {
        executionId,
        reason,
        cancelled,
        namespaceId: auth.namespaceId,
      });

      return reply.code(cancelled ? 200 : 409).send({
        executionId,
        status: cancelled ? 'cancelled' : 'already_cancelled',
        reason,
      });
    },
  );
}

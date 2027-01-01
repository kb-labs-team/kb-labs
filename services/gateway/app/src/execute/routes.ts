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
  isPluginExecutionApprovedForRoots,
  logDiagnosticEvent,
  type ILogger,
} from '@kb-labs/core-platform';
import { ExecuteRequestSchema, type ExecutionEventMessage } from '@kb-labs/gateway-contracts';
import type {
  IPolicyDecisionPoint,
  SecurityAuditStore,
  UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';
import {
  getHandlerPermissions,
  getHandlerWorkspaceMode,
  getSurfaceRequiredPermissions,
  type HandlerWorkspaceMode,
  type IEntityRegistry,
  type ManifestV3,
  type PermissionSpec,
  type PluginCallerDescriptor,
  type PluginContextDescriptor,
} from '@kb-labs/plugin-contracts';
import type { ExecutionLeaseQueue } from '@kb-labs/gateway-core';
import { sendAuthError } from '../auth/error-response.js';
import { authContextToPrincipal } from '../auth/session-assurance.js';
import { subscriptionRegistry } from '../clients/subscription-registry.js';
import { globalDispatcher } from '../hosts/dispatcher.js';
import {
  globalDispatchAttemptRegistry,
  mintLogExportPermit,
} from '../hosts/log-ingest-routes.js';
import { uxErrorResponses } from '../route-schema.js';
import { buildGatewayBillingContext } from '../llm/budget-guard.js';
import { CancelledError } from './errors.js';
import { executionRegistry } from './execution-registry.js';
import { executeWithRetry } from './retry-executor.js';

export type ProjectResidencyPolicy = 'local-only' | 'prefer-local' | 'prefer-cloud';

export interface ExecuteRouteOptions {
  readonly authEnabled?: boolean;
  readonly pdp?: IPolicyDecisionPoint;
  readonly securityAudit?: SecurityAuditStore;
  readonly catalog?: IEntityRegistry;
  readonly getManifests?: () => readonly { pluginId: string; manifest: ManifestV3 }[];
  readonly leaseQueue?: ExecutionLeaseQueue;
  readonly controlPlaneExecutor?: (payload: Record<string, unknown>) => Promise<unknown>;
  readonly resolveProjectResidency?: (
    projectId: string,
    namespaceId: string,
  ) => Promise<ProjectResidencyPolicy | undefined>;
  readonly resolveProjectRoot?: (projectId: string) => Promise<string | undefined>;
  readonly containerIsolationVerified?: boolean;
  readonly projectExists?: (
    tenantId: string,
    projectId: string,
  ) => Promise<boolean>;
}

function isUnifiedPdp(pdp?: IPolicyDecisionPoint): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(pdp && 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function');
}

type SurfaceKind = 'cli' | 'workflow' | 'job' | 'rest' | 'webhook' | 'sse' | 'ws' | 'cron';

type ParsedHandlerIdentity =
  | {
      readonly ok: true;
      readonly modulePath: string;
      readonly exportName: string;
      readonly canonicalRef: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function parseHandlerIdentity(
  rawRef: string,
  explicitExportName?: string,
): ParsedHandlerIdentity {
  const trimmedRef = rawRef.trim();
  if (!trimmedRef) {
    return { ok: false, reason: 'Invalid handlerRef path.' };
  }
  const parts = trimmedRef.split('#');
  if (parts.length > 2) {
    return { ok: false, reason: 'Invalid handlerRef: multiple "#" export segments.' };
  }
  const rawModule = parts[0] ?? '';
  const hasHash = parts.length === 2;
  const inlineExport = hasHash ? (parts[1] ?? '').trim() : undefined;
  if (hasHash && !inlineExport) {
    return { ok: false, reason: 'Invalid handlerRef: trailing empty "#" export segment.' };
  }
  const modulePath = rawModule.trim().replace(/^\.\/+/, '');
  if (!modulePath || modulePath.includes('..')) {
    return { ok: false, reason: 'Invalid handlerRef path.' };
  }
  const trimmedExplicit = explicitExportName?.trim();
  if (inlineExport && trimmedExplicit && inlineExport !== trimmedExplicit) {
    return { ok: false, reason: 'Conflicting handlerRef#export and exportName.' };
  }
  const resolvedExport = inlineExport || trimmedExplicit || 'default';
  const canonicalRef = resolvedExport === 'default' ? modulePath : `${modulePath}#${resolvedExport}`;
  return { ok: true, modulePath, exportName: resolvedExport, canonicalRef };
}

interface MatchedSurfaceResult {
  readonly matched: true;
  readonly requiredPermissions: string[];
  readonly workspaceMode: HandlerWorkspaceMode;
  readonly effectivePermissions: PermissionSpec;
  readonly canonicalHandlerRef: string;
  readonly canonicalExportName?: string;
  readonly matchedKind: SurfaceKind;
  readonly matchedId: string;
  readonly cronSchedule?: string;
}

function matchManifestSurface(
  manifest: ManifestV3,
  handlerRef: string,
  options: {
    readonly exportName?: string;
    readonly commandPath?: string;
    readonly surfaceKind?: SurfaceKind;
    readonly surfaceId?: string;
  },
): MatchedSurfaceResult | { readonly matched: false; readonly reason: string; readonly ambiguous?: boolean } {
  const target = parseHandlerIdentity(handlerRef, options.exportName);
  if (!target.ok) {
    return { matched: false, reason: target.reason };
  }

  const handlerMatchesTarget = (declaredHandler: string | undefined): ParsedHandlerIdentity | undefined => {
    if (!declaredHandler) {
      return undefined;
    }
    const declared = parseHandlerIdentity(declaredHandler);
    if (
      declared.ok &&
      declared.modulePath === target.modulePath &&
      declared.exportName === target.exportName
    ) {
      return declared;
    }
    return undefined;
  };

  const matches: Array<{
    kind: SurfaceKind;
    id: string;
    canonicalRef: string;
    canonicalExportName?: string;
    cronSchedule?: string;
    requiredPermissions: string[];
    workspaceMode: HandlerWorkspaceMode;
    effectivePermissions: PermissionSpec;
  }> = [];
  const collectRequired = (surface: { requiredPermissions?: readonly string[]; permissions?: unknown }): string[] => {
    const raw = getSurfaceRequiredPermissions(surface);
    return raw.map((perm) => resolvePluginPermissionId(manifest.id, perm));
  };

  for (const cmd of manifest.cli?.commands ?? []) {
    const declared = handlerMatchesTarget(cmd.handler);
    if (declared?.ok) {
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
      matches.push({
        kind: 'cli',
        id: cmdId,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(cmd),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'cli', cmdId),
        effectivePermissions: getHandlerPermissions(manifest, 'cli', cmdId),
      });
    }
  }

  for (const wf of manifest.workflows?.handlers ?? []) {
    const declared = handlerMatchesTarget(wf.handler);
    if (declared?.ok) {
      if (options.surfaceKind && options.surfaceKind !== 'workflow') {
        continue;
      }
      if (options.surfaceId && options.surfaceId !== wf.id) {
        continue;
      }
      matches.push({
        kind: 'workflow',
        id: wf.id,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(wf),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'workflow', wf.id),
        effectivePermissions: getHandlerPermissions(manifest, 'workflow', wf.id),
      });
    }
  }

  for (const job of manifest.jobs?.handlers ?? []) {
    const declared = handlerMatchesTarget(job.handler);
    if (declared?.ok) {
      if (options.surfaceKind && options.surfaceKind !== 'job') {
        continue;
      }
      if (options.surfaceId && options.surfaceId !== job.id) {
        continue;
      }
      matches.push({
        kind: 'job',
        id: job.id,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(job),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'job', job.id),
        effectivePermissions: getHandlerPermissions(manifest, 'job', job.id),
      });
    }
  }

  for (const route of manifest.rest?.routes ?? []) {
    const declared = handlerMatchesTarget(route.handler);
    if (declared?.ok) {
      if (options.surfaceKind && options.surfaceKind !== 'rest') {
        continue;
      }
      const routeId = `${route.method} ${route.path}`;
      matches.push({
        kind: 'rest',
        id: routeId,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(route),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'rest', routeId),
        effectivePermissions: getHandlerPermissions(manifest, 'rest', routeId),
      });
    }
  }

  for (const stream of manifest.sse?.streams ?? []) {
    const declared = handlerMatchesTarget(stream.handler);
    if (declared?.ok) {
      if (options.surfaceKind && options.surfaceKind !== 'sse' && options.surfaceKind !== 'rest') {
        continue;
      }
      if (options.surfaceId && options.surfaceId !== stream.path) {
        continue;
      }
      matches.push({
        kind: 'sse',
        id: stream.path,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(stream),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'rest', stream.path),
        effectivePermissions: getHandlerPermissions(manifest, 'rest', stream.path),
      });
    }
  }

  for (const ch of manifest.ws?.channels ?? []) {
    const declared = handlerMatchesTarget(ch.handler);
    if (declared?.ok) {
      if (options.surfaceKind && options.surfaceKind !== 'ws') {
        continue;
      }
      if (options.surfaceId && options.surfaceId !== ch.path) {
        continue;
      }
      matches.push({
        kind: 'ws',
        id: ch.path,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(ch),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'ws', ch.path),
        effectivePermissions: getHandlerPermissions(manifest, 'ws', ch.path),
      });
    }
  }

  for (const schedule of manifest.cron?.schedules ?? []) {
    if (options.surfaceKind && options.surfaceKind !== 'cron') {
      continue;
    }
    if (options.surfaceId && options.surfaceId !== schedule.id) {
      continue;
    }
    const rawJobType = schedule.job.type;
    const shortJobId = rawJobType.includes(':') ? rawJobType.split(':').slice(1).join(':') : rawJobType;
    const matchedJob = (manifest.jobs?.handlers ?? []).find(
      (j) =>
        (j.id === shortJobId || j.id === rawJobType) &&
        Boolean(handlerMatchesTarget(j.handler)),
    );
    const declared = matchedJob ? handlerMatchesTarget(matchedJob.handler) : undefined;
    if (matchedJob && declared?.ok) {
      matches.push({
        kind: 'cron',
        id: schedule.id,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        cronSchedule: schedule.schedule,
        requiredPermissions: collectRequired(matchedJob),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'cron', schedule.id),
        effectivePermissions: {
          ...manifest.permissions,
          ...matchedJob.permissions,
          ...schedule.permissions,
        },
      });
    }
  }

  for (const wh of manifest.webhooks?.handlers ?? []) {
    const declared = handlerMatchesTarget(wh.handler);
    if (declared?.ok) {
      if (options.surfaceKind && options.surfaceKind !== 'webhook') {
        continue;
      }
      matches.push({
        kind: 'webhook',
        id: wh.event,
        canonicalRef: declared.canonicalRef,
        ...(declared.exportName !== 'default' ? { canonicalExportName: declared.exportName } : {}),
        requiredPermissions: collectRequired(wh),
        workspaceMode: getHandlerWorkspaceMode(manifest, 'webhook', wh.event),
        effectivePermissions: getHandlerPermissions(manifest, 'webhook', wh.event),
      });
    }
  }

  if (matches.length === 0) {
    return {
      matched: false,
      reason: `Handler "${handlerRef}" is not registered on any surface of plugin "${manifest.id}".`,
    };
  }

  // Fail closed if multiple surfaces share the same handlerRef with conflicting permissions (`S-402.6b`),
  // conflicting workspaceMode (`P2-5`), conflicting effective manifest grants (`P0-6`),
  // or conflicting canonical handler/export identities (`P0-7`).
  if (matches.length > 1) {
    const sigs = new Set(
      matches.map((m) => [...m.requiredPermissions].sort().join(',')),
    );
    if (sigs.size > 1) {
      return {
        matched: false,
        ambiguous: true,
        reason: `Ambiguous handlerRef "${handlerRef}" matches multiple surfaces with conflicting requiredPermissions; specify surfaceKind/surfaceId/commandPath.`,
      };
    }
    const modeSigs = new Set(matches.map((m) => m.workspaceMode));
    if (modeSigs.size > 1) {
      return {
        matched: false,
        ambiguous: true,
        reason: `Ambiguous handlerRef "${handlerRef}" matches multiple surfaces with conflicting workspaceMode; specify surfaceKind/surfaceId/commandPath.`,
      };
    }
    const permSpecSigs = new Set(matches.map((m) => JSON.stringify(m.effectivePermissions)));
    if (permSpecSigs.size > 1) {
      return {
        matched: false,
        ambiguous: true,
        reason: `Ambiguous handlerRef "${handlerRef}" matches multiple surfaces with conflicting manifest permissions; specify surfaceKind/surfaceId/commandPath.`,
      };
    }
    const canonicalRefSigs = new Set(matches.map((m) => m.canonicalRef));
    if (canonicalRefSigs.size > 1) {
      return {
        matched: false,
        ambiguous: true,
        reason: `Ambiguous handlerRef "${handlerRef}" matches multiple surfaces with conflicting canonical handler identities; specify surfaceKind/surfaceId/commandPath.`,
      };
    }
  }

  const first = matches[0]!;
  return {
    matched: true,
    requiredPermissions: first.requiredPermissions,
    workspaceMode: first.workspaceMode,
    effectivePermissions: first.effectivePermissions,
    canonicalHandlerRef: first.canonicalRef,
    ...(first.canonicalExportName !== undefined
      ? { canonicalExportName: first.canonicalExportName }
      : {}),
    matchedKind: first.kind,
    matchedId: first.id,
    ...(first.cronSchedule !== undefined ? { cronSchedule: first.cronSchedule } : {}),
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
      config: { ux: 'raw', authScope: 'execution' },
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
      const rawBody =
        typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : undefined;
      const localFallbackConfirmed = rawBody?.localFallbackConfirmed === true;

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
        queueIfOffline,
        sourceSnapshotKey,
        sourceRevision,
      } = parsed.data;
      const executionId = randomUUID();
      const requestId = randomUUID();
      const startTime = Date.now();

      const isPatCaller = auth.source === 'api-token' || request.principal?.kind === 'pat';
      const enforceRbacForRequest = options.authEnabled === true || isPatCaller;
      const actorType =
        auth.namespaceId === 'local'
          ? 'local'
          : auth.source === 'api-token' || auth.type === 'user'
            ? 'user'
            : 'machine';

      const recordExecuteAudit = async (payload: {
        outcome: 'allow' | 'deny';
        terminalOutcome: 'success' | 'denied' | 'failure' | 'cancelled';
        code?: string;
        details?: Record<string, unknown>;
      }): Promise<void> => {
        if (!options.securityAudit) {
          return;
        }
        try {
          await options.securityAudit.append({
            tenantId: auth.namespaceId,
            ...(projectId ? { projectId } : {}),
            action: 'plugin.executed',
            actorId: auth.userId,
            actorType,
            executorType: 'plugin',
            executorId: pluginId,
            targetType: 'plugin',
            targetId: pluginId,
            targetLabel: pluginId,
            ...(auth.tokenId ? { credentialId: auth.tokenId } : {}),
            outcome: payload.outcome,
            terminalOutcome: payload.terminalOutcome,
            ...(payload.code ? { code: payload.code } : {}),
            executionId,
            requestId,
            details: { handlerRef, ...(payload.details ?? {}) },
          });
        } catch (auditErr) {
          logger.warn('Failed to persist plugin.executed audit record', {
            executionId,
            pluginId,
            terminalOutcome: payload.terminalOutcome,
            error: auditErr instanceof Error ? auditErr.message : String(auditErr),
          });
        }
      };

      // Fail-closed untrusted plugin execution gate (S-433.1–S-433.2, ADR-0061, S-244.4):
      // Allow untrusted code only when the host explicitly attests container isolation.
      const containerIsolationActive = options.containerIsolationVerified === true;
      if (!containerIsolationActive) {
        const platformRoot = process.env.KB_PLATFORM_ROOT ?? process.cwd();
        const projectRoot = projectId ? await options.resolveProjectRoot?.(projectId) : undefined;
        let pluginManifest;
        try {
          pluginManifest = options.getManifests?.().find((entry) => entry.pluginId === pluginId)?.manifest;
        } catch {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: pluginAccessPermissionId(pluginId) },
              message: `Plugin catalog is unavailable while verifying execution access for "${pluginId}".`,
              correlationId: String(request.id),
            }),
          });
        }
        const approval = isPluginExecutionApprovedForRoots(pluginId, {
          platformRoot,
          ...(projectRoot ? { projectRoot } : {}),
          ...(projectId ? { projectId } : {}),
          topology: process.env.KB_SECURED_MODE === 'true' || process.env.KB_TOPOLOGY === 'secured' ? 'secured' : 'local',
          failClosedWithoutProjectRoot: Boolean(options.resolveProjectRoot) || process.env.KB_SECURED_MODE === 'true' || process.env.KB_TOPOLOGY === 'secured',
          ...(pluginManifest?.permissions !== undefined ? { permissions: pluginManifest.permissions } : {}),
        });
        if (!approval.approved) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'marketplace:trust' },
              message: approval.reason ?? `Plugin "${pluginId}" is untrusted and container isolation is unavailable.`,
              hint: `Review its permissions and run "kb marketplace trust grant ${pluginId}" (or approve it in Marketplace) to continue.`,
              correlationId: String(request.id),
            }),
          });
        }
      }

      const targetIdentity = parseHandlerIdentity(handlerRef, exportName);
      if (!targetIdentity.ok) {
        return reply.code(enforceRbacForRequest ? 403 : 400).send({
          ok: false,
          error: createErrorEnvelope(
            enforceRbacForRequest ? 'KB_AUTH_FORBIDDEN' : 'KB_RUNTIME_INPUT_INVALID',
            {
              ...(enforceRbacForRequest
                ? { details: { permission: pluginAccessPermissionId(pluginId) } }
                : { details: { field: 'handlerRef' } }),
              message: targetIdentity.reason,
              correlationId: String(request.id),
            },
          ),
        });
      }

      let callerDescriptor: PluginCallerDescriptor | undefined;
      let requiredPermissionChecks: string[] = [];
      let resolvedPluginVersion = '0.0.0';
      let workspaceMode: HandlerWorkspaceMode | undefined;
      let effectivePermissions: PermissionSpec | undefined;
      let canonicalHandlerRef = targetIdentity.canonicalRef;
      let canonicalExportName: string | undefined =
        targetIdentity.exportName === 'default' ? undefined : targetIdentity.exportName;
      let matchedKind: SurfaceKind | undefined;
      let matchedId: string | undefined;
      let matchedCronSchedule: string | undefined;

      if (enforceRbacForRequest) {
        if (!isUnifiedPdp(options.pdp)) {
          await recordExecuteAudit({
            outcome: 'deny',
            terminalOutcome: 'failure',
            code: 'KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE',
          });
          return reply.code(503).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
              message: 'Unified PDP is unavailable; cannot authorize delegated execution.',
              correlationId: String(request.id),
            }),
          });
        }
        if (!projectId || !projectId.trim()) {
          await recordExecuteAudit({
            outcome: 'deny',
            terminalOutcome: 'denied',
            code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED',
          });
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
          exportName,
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
        workspaceMode = surfaceMatch.workspaceMode;
        effectivePermissions = surfaceMatch.effectivePermissions;
        canonicalHandlerRef = surfaceMatch.canonicalHandlerRef;
        canonicalExportName = surfaceMatch.canonicalExportName;
        matchedKind = surfaceMatch.matchedKind;
        matchedId = surfaceMatch.matchedId;
        matchedCronSchedule = surfaceMatch.cronSchedule;

        const principal = request.principal ?? authContextToPrincipal(auth);
        const scoped = await options.pdp.enumerateScopedPermissions(principal, { projectId });

        const accessPerm = pluginAccessPermissionId(pluginId);
        const checks = [PERMISSIONS.PROJECTS_READ, accessPerm, ...surfaceRequiredPermissions];
        requiredPermissionChecks = checks;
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

      if (workspaceMode === undefined) {
        const manifests = resolveManifests();
        const pluginEntry = manifests?.find(
          (m) => m.pluginId === pluginId || m.manifest.id === pluginId,
        );
        if (pluginEntry) {
          resolvedPluginVersion = pluginEntry.manifest.version ?? resolvedPluginVersion;
          const surfaceMatch = matchManifestSurface(pluginEntry.manifest, handlerRef, {
            exportName,
            commandPath,
            surfaceKind,
            surfaceId,
          });
          if (!surfaceMatch.matched && surfaceMatch.ambiguous) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: pluginAccessPermissionId(pluginId) },
                message: surfaceMatch.reason,
                correlationId: String(request.id),
              }),
            });
          }
          if (surfaceMatch.matched) {
            workspaceMode = surfaceMatch.workspaceMode;
            effectivePermissions = surfaceMatch.effectivePermissions;
            canonicalHandlerRef = surfaceMatch.canonicalHandlerRef;
            canonicalExportName = surfaceMatch.canonicalExportName;
            matchedKind = surfaceMatch.matchedKind;
            matchedId = surfaceMatch.matchedId;
            matchedCronSchedule = surfaceMatch.cronSchedule;
          }
        }
      }

      if (options.leaseQueue && !effectivePermissions) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: pluginAccessPermissionId(pluginId) },
            message: `Refusing to dispatch "${pluginId}:${handlerRef}" without resolved manifest permissions in distributed execution mode.`,
            correlationId: String(request.id),
          }),
        });
      }

      const effectiveHandlerRef = canonicalHandlerRef;
      const resolvedSurfaceKind = matchedKind ?? surfaceKind;
      const resolvedSurfaceId = matchedId ?? surfaceId;
      const resolvedCronSchedule = matchedCronSchedule ?? '* * * * *';

      logger.info('Execute request received', {
        executionId,
        pluginId,
        handlerRef: effectiveHandlerRef,
        namespaceId: auth.namespaceId,
        ...(projectId ? { projectId } : {}),
        ...(workspaceMode ? { workspaceMode } : {}),
      });

      const buildDispatchPayload = (forQueue = false): Record<string, unknown> => {
        const descriptor: PluginContextDescriptor = {
          hostType:
            resolvedSurfaceKind === 'workflow'
              ? 'workflow'
              : resolvedSurfaceKind === 'webhook'
                ? 'webhook'
                : resolvedSurfaceKind === 'rest' || resolvedSurfaceKind === 'sse'
                  ? 'rest'
                  : resolvedSurfaceKind === 'ws'
                    ? 'ws'
                    : resolvedSurfaceKind === 'cron'
                      ? 'cron'
                      : 'cli',
          hostContext:
            resolvedSurfaceKind === 'workflow'
              ? {
                  host: 'workflow',
                  workflowId: resolvedSurfaceId ?? executionId,
                  runId: executionId,
                  stepId: effectiveHandlerRef,
                }
              : resolvedSurfaceKind === 'webhook'
                ? {
                    host: 'webhook',
                    event: resolvedSurfaceId ?? effectiveHandlerRef,
                    namespaceId: auth.namespaceId,
                    webhookId: executionId,
                  }
                : resolvedSurfaceKind === 'rest' || resolvedSurfaceKind === 'sse'
                  ? {
                      host: 'rest',
                      method: 'POST',
                      path: resolvedSurfaceId ?? effectiveHandlerRef,
                      requestId,
                      traceId: requestId,
                      tenantId: auth.namespaceId,
                      userId: auth.userId,
                      securedMode: enforceRbacForRequest,
                    }
                  : resolvedSurfaceKind === 'ws'
                    ? {
                        host: 'ws',
                        channelPath: resolvedSurfaceId ?? effectiveHandlerRef,
                        connectionId: executionId,
                        clientIp: request.ip || '127.0.0.1',
                        headers: {},
                        requestId,
                        traceId: requestId,
                        tenantId: auth.namespaceId,
                        userId: auth.userId,
                        securedMode: enforceRbacForRequest,
                      }
                    : resolvedSurfaceKind === 'cron'
                      ? {
                          host: 'cron',
                          cronId: resolvedSurfaceId ?? executionId,
                          schedule: resolvedCronSchedule,
                          scheduledAt: new Date(startTime).toISOString(),
                        }
                      : { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
          permissions: effectivePermissions ?? {},
          pluginId,
          pluginVersion: resolvedPluginVersion,
          requestId,
          executionId,
          tenantId: auth.namespaceId,
          ...(projectId ? { projectId } : {}),
          mode: enforceRbacForRequest ? 'secured' : 'local',
          ...(options.leaseQueue && workspaceMode !== 'none' ? { executionHostType: 'cloud' as const } : {}),
          userId: auth.userId,
          ...(!forQueue && callerDescriptor ? { caller: callerDescriptor } : {}),
        };
        const queuedBy =
          forQueue && callerDescriptor
            ? {
                principalType: callerDescriptor.principalType,
                principalId: callerDescriptor.principalId,
                ...(callerDescriptor.source ? { source: callerDescriptor.source } : {}),
                ...(callerDescriptor.assurance ? { assurance: callerDescriptor.assurance } : {}),
                userId: callerDescriptor.userId,
                tenantId: callerDescriptor.tenantId,
                ...(callerDescriptor.projectId ? { projectId: callerDescriptor.projectId } : {}),
                ...(callerDescriptor.policyRevision !== undefined
                  ? { policyRevision: callerDescriptor.policyRevision }
                  : {}),
                ...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
                ...(auth.sessionFamilyId ? { sessionFamilyId: auth.sessionFamilyId } : {}),
                ...(auth.patAllowedProjectIds !== undefined
                  ? { patAllowedProjectIds: [...auth.patAllowedProjectIds] }
                  : {}),
                ...(auth.patAllowedPermissions !== undefined
                  ? { patAllowedPermissions: [...auth.patAllowedPermissions] }
                  : {}),
                submittedPermissionsCeiling: [...callerDescriptor.permissions],
                requiredPermissions: [...requiredPermissionChecks],
                queuedAt: startTime,
              }
            : undefined;
        return {
          pluginId,
          handlerRef: effectiveHandlerRef,
          ...(canonicalExportName !== undefined ? { exportName: canonicalExportName } : {}),
          input,
          executionId,
          requestId,
          timeoutMs,
          descriptor,
          ...(forQueue
            ? {
                queuedAt: startTime,
                ...(callerDescriptor?.policyRevision !== undefined
                  ? { policyRevision: callerDescriptor.policyRevision }
                  : {}),
                ...(queuedBy ? { queuedBy } : {}),
              }
            : {}),
        };
      };

      const residency =
        projectId && options.resolveProjectResidency
          ? await options.resolveProjectResidency(projectId, auth.namespaceId)
          : undefined;

      // Enforce zero-egress for local-only projects (`P0-4`, `S-425.1`) before any
      // control-plane execution, remote host dispatch, or cloud offline queueing.
      if (residency === 'local-only') {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
            correlationId: requestId,
            details: { path: `projects/${projectId}/executionResidency` },
            message: `Project "${projectId}" is locked to local-only residency; remote execution and cloud queueing are refused.`,
          }),
        });
      }

      const streamControlPlaneExecution = async (
        executionPlane: 'control-plane' | 'local-fallback',
      ): Promise<void> => {
        const dispatchPayload = buildDispatchPayload();
        const signal = executionRegistry.register({
          executionId,
          requestId,
          namespaceId: auth.namespaceId,
          ...(projectId ? { projectId } : {}),
          hostId: 'control-plane',
          pluginId,
          handlerRef: effectiveHandlerRef,
          initiatorUserId: auth.userId,
          ...(auth.tokenId ? { initiatorTokenId: auth.tokenId } : {}),
          billing: buildGatewayBillingContext(auth, {
            mode: options.authEnabled ? 'secured' : 'local',
            executionId,
            operationId: requestId,
          }),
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
          const result = await executeWithRetry(
            { executionId, requestId, signal, config: undefined, write: writeEvent },
            () => options.controlPlaneExecutor!(dispatchPayload),
          );
          await recordExecuteAudit({ outcome: 'allow', terminalOutcome: 'success' });
          writeEvent({
            type: 'execution:done',
            requestId,
            executionId,
            exitCode: 0,
            durationMs: Date.now() - startTime,
            metadata: {
              result: result as Record<string, unknown>,
              executionPlane,
            },
          });
        } catch (err) {
          if (err instanceof CancelledError) {
            await recordExecuteAudit({ outcome: 'allow', terminalOutcome: 'cancelled' });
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
            await recordExecuteAudit({
              outcome: 'allow',
              terminalOutcome: 'failure',
              code: envelope.code,
            });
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
      };

      // Route workspace-free handlers directly to the control plane even when an execution host is online (`P1-4`).
      if (workspaceMode === 'none' && options.controlPlaneExecutor) {
        await streamControlPlaneExecution('control-plane');
        return;
      }

      if ((sourceSnapshotKey !== undefined) !== (sourceRevision !== undefined)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            correlationId: requestId,
            details: { field: 'sourceSnapshotKey/sourceRevision' },
            message: 'Both sourceSnapshotKey and sourceRevision must be provided together.',
          }),
        });
      }

      const stickyInteractive =
        resolvedSurfaceKind !== 'workflow' &&
        resolvedSurfaceKind !== 'webhook' &&
        resolvedSurfaceKind !== 'cron';
      const queuedWorkspaceMode =
        workspaceMode === 'none'
          ? 'none'
          : stickyInteractive
            ? 'sticky'
            : 'clean-ref';

      const targetProjectId = projectId ?? 'default';
      let resolvedCleanSource: { s3SnapshotKey: string; workspaceRevision: string } | undefined;
      if (options.leaseQueue && queuedWorkspaceMode === 'clean-ref') {
        if (sourceSnapshotKey !== undefined && sourceRevision !== undefined) {
          resolvedCleanSource = {
            s3SnapshotKey: sourceSnapshotKey,
            workspaceRevision: sourceRevision,
          };
        } else {
          const baseline = await options.leaseQueue.getProjectCleanSource(
            auth.namespaceId,
            targetProjectId,
          );
          if (!baseline) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
                correlationId: requestId,
                details: { path: `projects/${targetProjectId}/cleanSourceRevision` },
                message: `Project "${targetProjectId}" has no immutable clean source revision for clean-ref execution.`,
              }),
            });
          }
          resolvedCleanSource = baseline;
        }
      }

      const hostId = projectId
        ? (() => {
            if (typeof globalDispatcher.firstHostForProject !== 'function') {
              return globalDispatcher.firstHostWithCapability(auth.namespaceId, 'execution');
            }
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
        if (residency === 'prefer-cloud' && queueIfOffline !== true) {
          if (!localFallbackConfirmed) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
                correlationId: requestId,
                details: { path: `projects/${projectId}/executionResidency/cloudFallback` },
                message: 'Cloud unreachable — run locally?',
              }),
            });
          }
          if (options.controlPlaneExecutor) {
            await streamControlPlaneExecution('local-fallback');
            return;
          }
        }

        if (queueIfOffline === true && options.leaseQueue) {
          const task = await options.leaseQueue.enqueue({
            taskId: executionId,
            namespaceId: auth.namespaceId,
            projectId: targetProjectId,
            pluginId,
            handlerRef: effectiveHandlerRef,
            workspaceMode: queuedWorkspaceMode,
            stickyInteractive,
            ...(resolvedCleanSource
              ? {
                  s3SnapshotKey: resolvedCleanSource.s3SnapshotKey,
                  workspaceRevision: resolvedCleanSource.workspaceRevision,
                }
              : sourceSnapshotKey !== undefined
                ? { s3SnapshotKey: sourceSnapshotKey, workspaceRevision: sourceRevision }
                : {}),
            payload: buildDispatchPayload(true),
          });
          return reply.code(202).send({
            ok: true,
            data: {
              taskId: task.taskId,
              executionId,
              status: 'queued',
            },
          });
        }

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
        handlerRef: effectiveHandlerRef,
        initiatorUserId: auth.userId,
        ...(auth.tokenId ? { initiatorTokenId: auth.tokenId } : {}),
        billing: buildGatewayBillingContext(auth, {
          mode: options.authEnabled ? 'secured' : 'local',
          executionId,
          operationId: requestId,
        }),
        allowLeasedHost: Boolean(options.leaseQueue),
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
        if (options.leaseQueue) {
          const task = await options.leaseQueue.enqueue({
            taskId: executionId,
            namespaceId: auth.namespaceId,
            projectId: targetProjectId,
            pluginId,
            handlerRef: effectiveHandlerRef,
            workspaceMode: queuedWorkspaceMode,
            stickyInteractive,
            ...(resolvedCleanSource
              ? {
                  s3SnapshotKey: resolvedCleanSource.s3SnapshotKey,
                  workspaceRevision: resolvedCleanSource.workspaceRevision,
                }
              : sourceSnapshotKey !== undefined
                ? { s3SnapshotKey: sourceSnapshotKey, workspaceRevision: sourceRevision }
                : {}),
            payload: buildDispatchPayload(true),
          });
          const completedTask = await options.leaseQueue.waitForTaskCompletion(task.taskId, {
            timeoutMs,
            signal,
          });
          if (completedTask.status === 'completed') {
            writeEvent({
              type: 'execution:done',
              requestId,
              executionId,
              exitCode: 0,
              durationMs: Date.now() - startTime,
              metadata: { result: completedTask.result as Record<string, unknown> },
            });
          } else {
            writeEvent({
              type: 'execution:error',
              requestId,
              executionId,
              error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
                correlationId: requestId,
                message: completedTask.failureReason ?? 'Queued execution task failed.',
              }),
            });
            writeEvent({
              type: 'execution:done',
              requestId,
              executionId,
              exitCode: 1,
              durationMs: Date.now() - startTime,
            });
          }
        } else {
          const dispatchAttemptId = randomUUID();
          const verifiedForLogExport = Boolean(
            projectId &&
              options.resolveProjectResidency &&
              options.projectExists &&
              (await options.projectExists(auth.namespaceId, projectId).catch(() => false)),
          );
          const permit = mintLogExportPermit(verifiedForLogExport ? residency : undefined);
          globalDispatchAttemptRegistry.register({
            dispatchAttemptId,
            executionId,
            namespaceId: auth.namespaceId,
            hostId,
            ...(projectId ? { projectId } : {}),
            pluginId,
            requestId,
            traceId: requestId,
            ...(resolvedSurfaceKind === 'workflow' ? { runId: executionId } : {}),
            ...(workspaceMode ? { workspaceMode } : {}),
          });

          const dispatchPayload = {
            ...buildDispatchPayload(),
            dispatchAttemptId,
            ...(workspaceMode ? { workspaceMode } : {}),
            ...permit,
          };

          logger.info('Dispatching execution to node', {
            executionId,
            dispatchAttemptId,
            nodeId: hostId,
            ...(projectId ? { projectId } : {}),
            pluginId,
            logOrigin: 'gateway',
            'execution.plane': 'node',
          });

          let result: unknown;
          try {
            result = await executeWithRetry(
              { executionId, requestId, signal, config: undefined, write: writeEvent },
              () =>
                globalDispatcher.call(auth.namespaceId, hostId, 'execution', 'execute', [
                  dispatchPayload,
                ]),
            );
          } finally {
            globalDispatchAttemptRegistry.complete(dispatchAttemptId);
          }

          writeEvent({
            type: 'execution:done',
            requestId,
            executionId,
            exitCode: 0,
            durationMs: Date.now() - startTime,
            metadata: { result: result as Record<string, unknown> },
          });
        }
      } catch (err) {
        if (err instanceof CancelledError || signal.aborted) {
          writeEvent({
            type: 'execution:cancelled',
            requestId,
            executionId,
            reason: err instanceof CancelledError ? (err.reason ?? 'user') : 'user',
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
   * GET /api/v1/execute/queue/:taskId (`S-422.2`)
   */
  app.get<{ Params: { taskId: string } }>(
    '/api/v1/execute/queue/:taskId',
    {
      config: { ux: 'raw', authScope: 'execution' },
      schema: {
        tags: ['Execute'],
        summary: 'Get status of a queued offline execution task',
        hide: true,
      },
    },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }

      const { taskId } = request.params;
      if (!options.leaseQueue) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            correlationId: String(request.id),
            message: 'Execution queue is not enabled.',
          }),
        });
      }

      const task = await options.leaseQueue.getTask(taskId);
      if (!task) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            correlationId: String(request.id),
            message: `Queued task "${taskId}" not found.`,
          }),
        });
      }

      if (task.namespaceId !== auth.namespaceId) {
        return sendAuthError(reply, 403, undefined, 'Queued task belongs to another namespace');
      }

      const isPatCaller = auth.source === 'api-token' || request.principal?.kind === 'pat';
      const enforceRbacForRequest = options.authEnabled === true || isPatCaller;

      if (enforceRbacForRequest && isUnifiedPdp(options.pdp)) {
        if (!task.projectId) {
          return sendAuthError(reply, 403, PERMISSIONS.PROJECTS_READ);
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
          (m) => m.pluginId === task.pluginId || m.manifest.id === task.pluginId,
        );
        if (!pluginEntry) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: pluginAccessPermissionId(task.pluginId) },
              message: `Plugin "${task.pluginId}" is not installed or registered.`,
              correlationId: String(request.id),
            }),
          });
        }
        const surfaceMatch = matchManifestSurface(pluginEntry.manifest, task.handlerRef, {});
        if (!surfaceMatch.matched) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: pluginAccessPermissionId(task.pluginId) },
              message: surfaceMatch.reason,
              correlationId: String(request.id),
            }),
          });
        }
        const principal = request.principal ?? authContextToPrincipal(auth);
        const scoped = await options.pdp.enumerateScopedPermissions(principal, {
          projectId: task.projectId,
        });
        const accessPerm = pluginAccessPermissionId(task.pluginId);
        const checks = [PERMISSIONS.PROJECTS_READ, accessPerm, ...surfaceMatch.requiredPermissions];
        for (const requiredPerm of checks) {
          if (!permissionSetAllows(scoped.permissions, requiredPerm)) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: requiredPerm },
                message: `Caller lacks required permission "${requiredPerm}" on project "${task.projectId}".`,
                correlationId: String(request.id),
              }),
            });
          }
        }
      } else if (options.authEnabled === true && task.projectId) {
        if (auth.projectId && auth.projectId !== task.projectId) {
          return sendAuthError(reply, 403, PERMISSIONS.PROJECTS_READ);
        }
        if (!permissionSetAllows(auth.permissions, PERMISSIONS.PROJECTS_READ)) {
          return sendAuthError(reply, 403, PERMISSIONS.PROJECTS_READ);
        }
      }

      return reply.code(200).send({
        ok: true,
        data: {
          taskId: task.taskId,
          namespaceId: task.namespaceId,
          projectId: task.projectId,
          pluginId: task.pluginId,
          handlerRef: task.handlerRef,
          workspaceMode: task.workspaceMode,
          stickyInteractive: task.stickyInteractive,
          status: task.status,
          ...(task.assignedHostId !== undefined ? { assignedHostId: task.assignedHostId } : {}),
          ...(task.result !== undefined ? { result: task.result } : {}),
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
        },
      });
    },
  );

  /**
   * POST /api/v1/execute/:executionId/cancel (`S-402.8`)
   */
  app.post(
    '/api/v1/execute/:executionId/cancel',
    {
      config: { uxFixture: { validResult: 'error-envelope' }, authScope: 'execution' },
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

/**
 * Gateway execution node log ingestion & admin query/stream routes (`S-421.4`–`S-421.9`).
 *
 * - `POST /hosts/:hostId/logs` — authenticated host-bound machine ingest:
 *   - Closed-schema `lifecycle` events (server renders message from `eventCode` + scalar `params`).
 *   - Server-verified `execution` events (proof against `LeaseQueue` or `DispatchAttemptRegistry`).
 *   - Fail-closed `local-only` residency refusal (`409`).
 *   - Durable commit ACK via `ILogPersistence.ingestCommittedBatch` (no `pino.info()` re-wrapping).
 * - `GET /hosts/:hostId/logs` — platform admin node history (`PERMISSIONS.PLATFORM_SETTINGS_READ`),
 *   with `ADR-0063` project/plugin RBAC applied BEFORE search and aggregation.
 * - `GET /hosts/:hostId/logs/stream` — live SSE (`logEvents: false`) resuming from `Last-Event-ID`.
 */

import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  redactLogText,
  sanitizeUntrustedLogMeta,
  stripUnsafeControlChars,
  type ICache,
  type ILogBuffer,
  type ILogger,
  type ILogPersistence,
  type LogLevel,
  type LogQuery,
  type LogRecord,
} from '@kb-labs/core-platform';
import { generateLogId } from '@kb-labs/core-platform/adapters';
import { platform } from '@kb-labs/core-runtime';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  WILDCARD_PERMISSION,
} from '@kb-labs/core-contracts';
import { getClientByHostId, type AuthenticatedPrincipal, type JwtConfig, type UnifiedPolicyDecisionPoint } from '@kb-labs/gateway-auth';

function hasScopedPdp(pdp: unknown): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(
    pdp &&
      typeof pdp === 'object' &&
      typeof (pdp as { enumerateScopedPermissions?: unknown }).enumerateScopedPermissions === 'function',
  );
}
import { authContextToPrincipal } from '../auth/session-assurance.js';
import {
  formatHostLifecycleMessage,
  HOST_LOG_INGEST_MAX_BODY_BYTES,
  HostLogIngestBatchSchema,
  type AuthContext,
  type HostLogIngestEntry,
} from '@kb-labs/gateway-contracts';
import type { ExecutionLeaseQueue } from '@kb-labs/gateway-core';
import { sendAuthError } from '../auth/error-response.js';
import { extractBearerToken, resolveToken } from '../auth/tokens.js';
import type { HostRegistry } from './registry.js';

const GRACE_TTL_MS = 120_000;
const MAX_DISPATCH_ATTEMPTS = 10_000;
const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_REQUESTS = 120;
const LOG_PERMIT_TTL_MS = 90_000;

export interface DispatchAttemptRecord {
  readonly dispatchAttemptId: string;
  readonly executionId: string;
  readonly namespaceId: string;
  readonly hostId: string;
  readonly projectId?: string;
  readonly pluginId: string;
  readonly requestId: string;
  readonly traceId?: string;
  readonly runId?: string;
  readonly workspaceMode?: string;
  readonly createdAt: number;
  completedAt?: number;
}

/** Bounded TTL registry for direct WS dispatch attempts (active + 120s post-completion grace). */
export class DispatchAttemptRegistry {
  private readonly records = new Map<string, DispatchAttemptRecord>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  register(input: Omit<DispatchAttemptRecord, 'createdAt' | 'completedAt'>): DispatchAttemptRecord {
    this.prune();
    if (this.records.size >= MAX_DISPATCH_ATTEMPTS) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) {
        this.records.delete(oldestKey);
      }
    }
    const record: DispatchAttemptRecord = { ...input, createdAt: this.now() };
    this.records.set(record.dispatchAttemptId, record);
    return record;
  }

  complete(dispatchAttemptId: string): void {
    const existing = this.records.get(dispatchAttemptId);
    if (existing && existing.completedAt === undefined) {
      existing.completedAt = this.now();
    }
  }

  verify(input: {
    namespaceId: string;
    hostId: string;
    executionId: string;
    dispatchAttemptId: string;
  }): { ok: true; record: DispatchAttemptRecord } | { ok: false; status: 403 | 409; code: string; message: string } {
    this.prune();
    const record = this.records.get(input.dispatchAttemptId);
    if (!record) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Unknown or expired dispatchAttemptId.',
      };
    }
    if (
      record.namespaceId !== input.namespaceId ||
      record.hostId !== input.hostId ||
      record.executionId !== input.executionId
    ) {
      return {
        ok: false,
        status: 403,
        code: 'KB_AUTH_FORBIDDEN',
        message: 'Dispatch attempt proof does not match authenticated node or execution.',
      };
    }
    return { ok: true, record };
  }

  private prune(): void {
    const cutoff = this.now() - GRACE_TTL_MS;
    for (const [id, rec] of this.records) {
      if (rec.completedAt !== undefined && rec.completedAt < cutoff) {
        this.records.delete(id);
      }
    }
  }
}

export const globalDispatchAttemptRegistry = new DispatchAttemptRegistry();

export interface HostLogEventBus {
  emit(record: LogRecord): void;
  subscribe(listener: (record: LogRecord) => void): () => void;
}

class InProcessHostLogEventBus implements HostLogEventBus {
  private readonly listeners = new Set<(record: LogRecord) => void>();

  emit(record: LogRecord): void {
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Subscriber errors must not break ingest.
      }
    }
  }

  subscribe(listener: (record: LogRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const globalHostLogEventBus: HostLogEventBus = new InProcessHostLogEventBus();

export function isRemoteLogExportAllowed(
  residency: 'local-only' | 'prefer-local' | 'prefer-cloud' | undefined,
): residency is 'prefer-local' | 'prefer-cloud' {
  return residency === 'prefer-local' || residency === 'prefer-cloud';
}

export function mintLogExportPermit(residency: 'local-only' | 'prefer-local' | 'prefer-cloud' | undefined): {
  logExportPolicy: 'local-only' | 'remote-allowed';
  logExportPermitUntil: number;
} {
  if (!isRemoteLogExportAllowed(residency)) {
    return { logExportPolicy: 'local-only', logExportPermitUntil: 0 };
  }
  return {
    logExportPolicy: 'remote-allowed',
    logExportPermitUntil: Date.now() + LOG_PERMIT_TTL_MS,
  };
}

function getLogBuffer(): ILogBuffer | undefined {
  const fromLogger = platform.logger.getLogBuffer?.();
  if (fromLogger) {
    return fromLogger;
  }
  const adapter = platform.getAdapter<ILogBuffer>('logRingBuffer');
  return adapter && typeof adapter.append === 'function' ? adapter : undefined;
}

function getPersistence(): ILogPersistence | undefined {
  const candidate = platform.getAdapter<ILogPersistence>('logPersistence');
  return candidate && typeof candidate.ingestCommittedBatch === 'function' ? candidate : undefined;
}

function computeCanonicalFingerprint(entry: HostLogIngestEntry, tenantId: string, hostId: string): string {
  const stable =
    entry.kind === 'lifecycle'
      ? {
          kind: 'lifecycle',
          tenantId,
          hostId,
          clientEventId: entry.clientEventId,
          level: entry.level,
          eventCode: entry.eventCode,
          params: entry.params ?? null,
        }
      : {
          kind: 'execution',
          tenantId,
          hostId,
          clientEventId: entry.clientEventId,
          level: entry.level,
          message: entry.message,
          attempt: entry.attempt,
          component: entry.component ?? null,
          operation: entry.operation ?? null,
          stream: entry.stream ?? null,
          reasonCode: entry.reasonCode ?? null,
          pluginMeta: entry.pluginMeta ?? null,
        };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function clampClientTimestamp(rawTs: number, now: number): { timestamp: number; clientTimestamp?: number } {
  const minTs = now - 24 * 60 * 60 * 1000;
  const maxTs = now + 5 * 60 * 1000;
  if (rawTs < minTs || rawTs > maxTs) {
    return { timestamp: now, clientTimestamp: rawTs };
  }
  return { timestamp: rawTs };
}

function isWildcardCaller(auth: AuthContext): boolean {
  return auth.permissions.includes(WILDCARD_PERMISSION);
}

interface VerifiedAttemptInfo {
  projectId: string;
  pluginId: string;
  executionId: string;
  requestId?: string;
  traceId?: string;
  runId?: string;
  leaseId?: string;
  leaseEpoch?: number;
  dispatchAttemptId?: string;
  workspaceMode?: string;
}

export interface HostLogRoutesDeps {
  cache: ICache;
  jwtConfig: JwtConfig;
  logger: ILogger;
  hostRegistry: HostRegistry;
  authEnabled: boolean;
  leaseQueue?: ExecutionLeaseQueue;
  dispatchAttemptRegistry?: DispatchAttemptRegistry;
  projectExists?: (tenantId: string, projectId: string) => Promise<boolean>;
  resolveProjectResidency?: (
    projectId: string,
    namespaceId: string,
  ) => Promise<'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>;
  pdp?: UnifiedPolicyDecisionPoint | unknown;
  eventBus?: HostLogEventBus;
}

export function registerHostLogRoutes(scope: FastifyInstance, deps: HostLogRoutesDeps): void {
  const dispatchAttempts = deps.dispatchAttemptRegistry ?? globalDispatchAttemptRegistry;
  const eventBus = deps.eventBus ?? globalHostLogEventBus;
  const rateWindows = new Map<string, { windowStart: number; count: number }>();

  const checkRateLimit = (hostId: string): boolean => {
    const now = Date.now();
    const bucket = rateWindows.get(hostId);
    if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
      rateWindows.set(hostId, { windowStart: now, count: 1 });
      return true;
    }
    if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
      return false;
    }
    bucket.count += 1;
    return true;
  };

  const evaluateRbacRecord = async (
    auth: AuthContext,
    record: LogRecord,
    permCache: Map<string, Set<string> | null>,
    principal?: AuthenticatedPrincipal,
  ): Promise<{ allowed: boolean; view: LogRecord }> => {
    if (!deps.authEnabled || isWildcardCaller(auth)) {
      return { allowed: true, view: record };
    }
    if (record.fields.logKind === 'lifecycle' || record.fields.logOrigin === 'gateway' && !record.fields.projectId) {
      return { allowed: true, view: record };
    }
    const projectId = typeof record.fields.projectId === 'string' ? record.fields.projectId : undefined;
    if (!projectId) {
      return { allowed: true, view: record };
    }

    const pdp = deps.pdp;
    if (!hasScopedPdp(pdp) || !principal) {
      return { allowed: false, view: redactRecordByRbac(record) };
    }

    let perms = permCache.get(projectId);
    if (perms === undefined) {
      try {
        const scoped = await pdp.enumerateScopedPermissions(principal, { projectId });
        perms = new Set(scoped.permissions);
      } catch {
        // Fail-closed on PDP failure.
        perms = null;
      }
      permCache.set(projectId, perms);
    }

    if (!perms || !permissionSetAllows([...perms], PERMISSIONS.PROJECTS_READ)) {
      return { allowed: false, view: redactRecordByRbac(record) };
    }
    const pluginId = typeof record.fields.pluginId === 'string' ? record.fields.pluginId : undefined;
    if (pluginId && !permissionSetAllows([...perms], pluginAccessPermissionId(pluginId))) {
      return { allowed: false, view: redactRecordByRbac(record) };
    }
    return { allowed: true, view: record };
  };

  const redactRecordByRbac = (record: LogRecord): LogRecord => {
    const safeFields: Record<string, unknown> = {
      redactedByRbac: true,
      logKind: record.fields.logKind,
      logOrigin: record.fields.logOrigin,
      nodeId: record.fields.nodeId,
      tenantId: record.fields.tenantId,
      projectId: record.fields.projectId,
      executionId: record.fields.executionId,
      leaseId: record.fields.leaseId,
      leaseEpoch: record.fields.leaseEpoch,
      dispatchAttemptId: record.fields.dispatchAttemptId,
      'execution.plane': record.fields['execution.plane'],
      'execution.isolation': record.fields['execution.isolation'],
      'workspace.mode': record.fields['workspace.mode'],
      _commitSeq: record.fields._commitSeq,
    };
    return {
      id: record.id,
      timestamp: record.timestamp,
      level: record.level,
      message: '[Execution log hidden by project/plugin RBAC]',
      source: record.source,
      fields: safeFields,
    };
  };

  const toPublicHostLogItem = (record: LogRecord): Record<string, unknown> => {
    const {
      id: _id,
      time: _time,
      level: _level,
      msg: _msg,
      message: _message,
      source: _source,
      ...restFields
    } = record.fields;
    return {
      ...restFields,
      id: record.id,
      time: new Date(record.timestamp).toISOString(),
      level: record.level,
      msg: record.message,
      source: record.source,
      commitSeq: typeof record.fields._commitSeq === 'number' ? record.fields._commitSeq : undefined,
    };
  };

  // ── POST /hosts/:hostId/logs (Machine-only durable ingest) ────────────────
  scope.post<{ Params: { hostId: string } }>(
    '/hosts/:hostId/logs',
    {
      bodyLimit: HOST_LOG_INGEST_MAX_BODY_BYTES,
      config: { authScope: 'internal-service', ux: 'raw' },
      schema: {
        tags: ['Hosts'],
        summary: 'Ingest closed-schema lifecycle and verified execution logs from a host agent',
        hide: true,
      },
    },
    async (request, reply) => {
      // Strictly reject query-string tokens on ingest.
      const queryObj = (request.query ?? {}) as Record<string, unknown>;
      if (queryObj.access_token !== undefined) {
        return sendAuthError(reply, 401, undefined, 'Query access_token is forbidden on host log ingest.');
      }

      const headerBearer = extractBearerToken(request.headers.authorization);
      if (!headerBearer) {
        return sendAuthError(reply, 401, undefined, 'Authorization bearer machine token is required.');
      }

      // In local mode (`authEnabled === false`), authMiddleware injects LOCAL_ADMIN_CONTEXT
      // (`type: 'user'`). Explicitly verify the presented bearer machine token here so
      // real enrolled nodes work identically in local and secured modes while unauthenticated
      // or synthetic admin calls are still rejected.
      let auth = request.authContext;
      if (!auth || auth.type !== 'machine') {
        const resolved = await resolveToken(headerBearer, deps.cache, deps.jwtConfig, deps.hostRegistry);
        if (!resolved.ok) {
          return sendAuthError(reply, 401, undefined, `Invalid machine token (${resolved.reason}).`);
        }
        if (resolved.payload.type !== 'machine') {
          return sendAuthError(reply, 403, 'host-bound machine token', 'Only host-bound machine tokens can ingest host logs.');
        }
        auth = {
          userId: resolved.payload.userId,
          namespaceId: resolved.payload.namespaceId,
          tier: resolved.payload.tier ?? 'free',
          permissions: resolved.payload.permissions ?? [],
          type: 'machine',
          ...(resolved.payload.source ? { source: resolved.payload.source } : {}),
        };
      }
      const verifiedAuth: AuthContext = auth;

      const { hostId } = request.params;
      if (verifiedAuth.userId !== hostId) {
        return sendAuthError(reply, 403, 'host identity', 'A node can only ingest logs for its own hostId.');
      }

      // Verify host-bound credential even when global auth mode is off.
      const isHostRunner = verifiedAuth.source === 'host-runner';
      if (!isHostRunner) {
        const clientRecord = await getClientByHostId(deps.cache, hostId).catch(() => null);
        if (!clientRecord || clientRecord.namespaceId !== verifiedAuth.namespaceId) {
          return sendAuthError(reply, 403, 'host-bound machine token', 'Machine token is not bound to a registered host.');
        }
      }

      const host = await deps.hostRegistry.get(hostId, verifiedAuth.namespaceId);
      if (!host) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Host "${hostId}" not found.`,
          }),
        });
      }

      if (!checkRateLimit(hostId)) {
        return reply.code(429).header('Retry-After', '5').send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
            message: 'Host log ingest rate limit exceeded.',
          }),
        });
      }

      const parsed = HostLogIngestBatchSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'Invalid host log batch payload.',
            details: { issues: parsed.error.issues.slice(0, 10) },
          }),
        });
      }

      const now = Date.now();
      const rejected: Array<{ clientEventId: string; status: number; code: string; message: string }> = [];
      const toPersist: Array<{
        record: LogRecord;
        tenantId: string;
        nodeId: string;
        clientEventId: string;
        payloadFingerprint: string;
      }> = [];

      const residencyCache = new Map<string, 'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>();

      for (const entry of parsed.data.entries) {
        const { timestamp, clientTimestamp } = clampClientTimestamp(entry.timestamp, now);
        const fingerprint = computeCanonicalFingerprint(entry, verifiedAuth.namespaceId, hostId);

        if (entry.kind === 'lifecycle') {
          const message = formatHostLifecycleMessage(entry.eventCode, entry.params);
          const fields: Record<string, unknown> = {
            applicationId: 'kb-host-agent',
            serviceId: 'host-agent',
            layer: 'execution',
            nodeId: hostId,
            tenantId: verifiedAuth.namespaceId,
            logKind: 'lifecycle',
            logOrigin: 'host-agent',
            eventCode: entry.eventCode,
            'node.name': host.name,
            'node.hostType': host.hostType ?? 'local',
            ...(entry.params ?? {}),
            ...(clientTimestamp !== undefined ? { clientTimestamp } : {}),
          };
          toPersist.push({
            record: {
              id: generateLogId(),
              timestamp,
              level: entry.level,
              message,
              fields,
              source: 'host-agent',
            },
            tenantId: verifiedAuth.namespaceId,
            nodeId: hostId,
            clientEventId: entry.clientEventId,
            payloadFingerprint: fingerprint,
          });
          continue;
        }

        // Execution record: verify server-owned attempt proof.
        let verified: VerifiedAttemptInfo | null = null;
        if (entry.attempt.mode === 'lease') {
          if (!deps.leaseQueue) {
            rejected.push({
              clientEventId: entry.clientEventId,
              status: 403,
              code: 'KB_AUTH_FORBIDDEN',
              message: 'Execution lease queue is not enabled for lease log verification.',
            });
            continue;
          }
          const check = await deps.leaseQueue.verifyAttemptForLogs({
            namespaceId: verifiedAuth.namespaceId,
            hostId,
            executionId: entry.attempt.executionId,
            leaseId: entry.attempt.leaseId,
            epoch: entry.attempt.epoch,
            nowMs: now,
          });
          if (!check.ok) {
            rejected.push({
              clientEventId: entry.clientEventId,
              status: check.status,
              code: check.code,
              message: check.message,
            });
            continue;
          }
          const payloadObj =
            typeof check.task.payload === 'object' && check.task.payload !== null
              ? (check.task.payload as Record<string, unknown>)
              : undefined;
          const desc =
            payloadObj && typeof payloadObj.descriptor === 'object' && payloadObj.descriptor !== null
              ? (payloadObj.descriptor as Record<string, unknown>)
              : undefined;
          const hostCtx =
            desc && typeof desc.hostContext === 'object' && desc.hostContext !== null
              ? (desc.hostContext as Record<string, unknown>)
              : undefined;
          verified = {
            projectId: check.task.projectId,
            pluginId: check.task.pluginId,
            executionId: check.task.taskId,
            leaseId: check.task.leaseId,
            leaseEpoch: check.task.epoch,
            workspaceMode: check.task.workspaceMode,
            ...(typeof hostCtx?.requestId === 'string' ? { requestId: hostCtx.requestId } : {}),
            ...(typeof hostCtx?.traceId === 'string' ? { traceId: hostCtx.traceId } : {}),
            ...(typeof hostCtx?.runId === 'string' ? { runId: hostCtx.runId } : {}),
          };
        } else {
          const check = dispatchAttempts.verify({
            namespaceId: verifiedAuth.namespaceId,
            hostId,
            executionId: entry.attempt.executionId,
            dispatchAttemptId: entry.attempt.dispatchAttemptId,
          });
          if (!check.ok) {
            rejected.push({
              clientEventId: entry.clientEventId,
              status: check.status,
              code: check.code,
              message: check.message,
            });
            continue;
          }
          if (!check.record.projectId) {
            rejected.push({
              clientEventId: entry.clientEventId,
              status: 403,
              code: 'KB_AUTH_FORBIDDEN',
              message: 'Execution dispatch attempt is missing authoritative projectId.',
            });
            continue;
          }
          verified = {
            projectId: check.record.projectId,
            pluginId: check.record.pluginId,
            executionId: check.record.executionId,
            dispatchAttemptId: check.record.dispatchAttemptId,
            requestId: check.record.requestId,
            traceId: check.record.traceId,
            runId: check.record.runId,
            workspaceMode: check.record.workspaceMode,
          };
        }

        // Fail-closed residency & project existence check (`S-425.1`).
        if (!deps.resolveProjectResidency || !deps.projectExists) {
          rejected.push({
            clientEventId: entry.clientEventId,
            status: 409,
            code: 'KB_CONFIG_CONFLICT',
            message: 'Project residency or existence verifier unavailable; refusing remote execution log ingest.',
          });
          continue;
        }
        const exists = await deps.projectExists(verifiedAuth.namespaceId, verified.projectId).catch(() => false);
        if (!exists) {
          rejected.push({
            clientEventId: entry.clientEventId,
            status: 409,
            code: 'KB_CONFIG_CONFLICT',
            message: `Unknown project "${verified.projectId}"; refusing execution log ingest.`,
          });
          continue;
        }
        let residency = residencyCache.get(verified.projectId);
        if (!residencyCache.has(verified.projectId)) {
          try {
            residency = await deps.resolveProjectResidency(verified.projectId, verifiedAuth.namespaceId);
          } catch {
            residency = 'local-only';
          }
          residencyCache.set(verified.projectId, residency);
        }
        if (!isRemoteLogExportAllowed(residency)) {
          rejected.push({
            clientEventId: entry.clientEventId,
            status: 409,
            code: 'KB_CONFIG_CONFLICT',
            message: `Project "${verified.projectId}" does not permit remote execution log ingest.`,
          });
          continue;
        }

        const sanitizedMessage = stripUnsafeControlChars(redactLogText(entry.message));
        const pluginMeta = sanitizeUntrustedLogMeta(entry.pluginMeta);

        const fields: Record<string, unknown> = {
          applicationId: 'kb-host-agent',
          serviceId: 'host-agent',
          layer: 'execution',
          nodeId: hostId,
          tenantId: verifiedAuth.namespaceId,
          projectId: verified.projectId,
          pluginId: verified.pluginId,
          executionId: verified.executionId,
          logKind: 'execution',
          logOrigin: 'execution',
          'node.name': host.name,
          'node.hostType': host.hostType ?? 'local',
          'execution.plane': 'node',
          ...(entry.executionIsolation ? { 'execution.isolation': entry.executionIsolation } : {}),
          ...(verified.workspaceMode ? { 'workspace.mode': verified.workspaceMode } : {}),
          ...(entry.workspaceRevision ? { 'workspace.revision': entry.workspaceRevision } : {}),
          ...(verified.requestId ? { requestId: verified.requestId } : {}),
          ...(verified.traceId ? { traceId: verified.traceId } : {}),
          ...(verified.runId ? { runId: verified.runId } : {}),
          ...(verified.leaseId ? { leaseId: verified.leaseId } : {}),
          ...(verified.leaseEpoch !== undefined ? { leaseEpoch: verified.leaseEpoch } : {}),
          ...(verified.dispatchAttemptId ? { dispatchAttemptId: verified.dispatchAttemptId } : {}),
          ...(entry.component ? { component: stripUnsafeControlChars(entry.component).slice(0, 64) } : {}),
          ...(entry.operation ? { operation: stripUnsafeControlChars(entry.operation).slice(0, 128) } : {}),
          ...(entry.stream ? { stream: entry.stream } : {}),
          ...(entry.reasonCode ? { reasonCode: stripUnsafeControlChars(entry.reasonCode).slice(0, 64) } : {}),
          ...(pluginMeta ? { pluginMeta } : {}),
          ...(clientTimestamp !== undefined ? { clientTimestamp } : {}),
        };

        toPersist.push({
          record: {
            id: generateLogId(),
            timestamp,
            level: entry.level,
            message: sanitizedMessage,
            fields,
            source: 'host-agent',
          },
          tenantId: verifiedAuth.namespaceId,
          nodeId: hostId,
          clientEventId: entry.clientEventId,
          payloadFingerprint: fingerprint,
        });
      }

      if (toPersist.length === 0) {
        return reply.code(200).send({
          accepted: 0,
          duplicates: 0,
          conflicts: [],
          rejected,
          durable: Boolean(getPersistence()),
        });
      }

      const persistence = getPersistence();
      const ringBuffer = getLogBuffer();
      if (persistence?.ingestCommittedBatch) {
        const committed = await persistence.ingestCommittedBatch(toPersist);
        for (const rec of committed.accepted) {
          ringBuffer?.append(rec);
          eventBus.emit(rec);
        }
        return reply.code(200).send({
          accepted: committed.accepted.length,
          duplicates: committed.duplicates.length,
          conflicts: committed.conflicts,
          rejected,
          durable: true,
        });
      }

      // Fallback when logPersistence is disabled: publish in-memory only and signal durable:false.
      for (const item of toPersist) {
        ringBuffer?.append(item.record);
        eventBus.emit(item.record);
      }
      return reply.code(200).send({
        accepted: toPersist.length,
        duplicates: 0,
        conflicts: [],
        rejected,
        durable: false,
      });
    },
  );

  // ── GET /hosts/:hostId/logs (Admin history with ADR-0063 RBAC before search) ─
  scope.get<{
    Params: { hostId: string };
    Querystring: {
      level?: string;
      origin?: string;
      projectId?: string;
      executionId?: string;
      search?: string;
      from?: string;
      to?: string;
      limit?: string;
      offset?: string;
      scanCursor?: string;
    };
  }>(
    '/hosts/:hostId/logs',
    {
      config: { authScope: 'organization', ux: 'raw' },
      schema: {
        tags: ['Hosts'],
        summary: 'Query structured logs for a specific execution node',
        hide: true,
      },
    },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (
        auth.source === 'host-runner' ||
        auth.source === 'platform-app' ||
        (!isWildcardCaller(auth) && !permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_READ))
      ) {
        return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_READ);
      }
      const { hostId } = request.params;
      const host = await deps.hostRegistry.get(hostId, auth.namespaceId);
      if (!host) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Host "${hostId}" not found.`,
          }),
        });
      }

      const reader = platform.logs;
      if (!reader) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
            message: 'Platform log reader is not configured.',
          }),
        });
      }

      const limit = Math.min(200, Math.max(1, Number.parseInt(request.query.limit ?? '100', 10) || 100));
      const offset = Math.max(0, Number.parseInt(request.query.offset ?? '0', 10) || 0);
      const query: LogQuery = {
        nodeId: hostId,
        ...(deps.authEnabled ? { tenantId: auth.namespaceId } : {}),
      };
      if (request.query.level) {
        const parsedLevels = request.query.level
          .split(',')
          .map((l) => l.trim().toLowerCase())
          .filter((l): l is LogLevel =>
            ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(l),
          );
        if (parsedLevels.length === 1) {
          query.level = parsedLevels[0];
        } else if (parsedLevels.length > 1) {
          query.levels = parsedLevels;
        }
      }
      if (request.query.projectId) {
        query.projectId = request.query.projectId;
      }
      if (request.query.executionId) {
        query.executionId = request.query.executionId;
      }
      if (request.query.from) {
        const ts = Date.parse(request.query.from);
        if (Number.isFinite(ts)) {
          query.from = ts;
        }
      }
      if (request.query.to) {
        const ts = Date.parse(request.query.to);
        if (Number.isFinite(ts)) {
          query.to = ts;
        }
      }

      const searchNeedle = request.query.search?.trim().toLowerCase() ?? '';
      const originFilter = request.query.origin?.trim();
      const principal = request.principal ?? authContextToPrincipal(auth);
      const permCache = new Map<string, Set<string> | null>();

      const discoveredProjectIds = new Set<string>(host.projectIds ?? []);
      if (host.projectId) {
        discoveredProjectIds.add(host.projectId);
      }

      const needsManualSlice = Boolean(searchNeedle || originFilter);
      const processed: LogRecord[] = [];
      let total = 0;
      let hasMore = false;
      let incomplete = false;
      let nextScanCursor: number | undefined;

      if (!needsManualSlice) {
        const rawResult = await reader.query(query, {
          limit,
          offset,
          sortBy: 'timestamp',
          sortOrder: 'desc',
        });
        for (const rec of rawResult.logs) {
          if (typeof rec.fields.projectId === 'string') {
            discoveredProjectIds.add(rec.fields.projectId);
          }
          const { view } = await evaluateRbacRecord(auth, rec, permCache, principal);
          processed.push(view);
        }
        total = rawResult.total;
        hasMore = rawResult.hasMore;
      } else {
        // Resumable paginated scan across storage so search/origin filters never silently truncate.
        const pageSize = 500;
        const initialScanOffset =
          typeof request.query.scanCursor === 'string' && /^\d+$/.test(request.query.scanCursor)
            ? Number.parseInt(request.query.scanCursor, 10)
            : 0;
        let scanOffset = initialScanOffset;
        const maxScanRows = 20_000;
        const scanLimit = initialScanOffset + maxScanRows;
        let lastBatchHasMore = false;
        while (scanOffset < scanLimit) {
          const batch = await reader.query(query, {
            limit: pageSize,
            offset: scanOffset,
            sortBy: 'timestamp',
            sortOrder: 'desc',
          });
          for (const rec of batch.logs) {
            if (typeof rec.fields.projectId === 'string') {
              discoveredProjectIds.add(rec.fields.projectId);
            }
            if (originFilter) {
              const recOrigin =
                typeof rec.fields.logOrigin === 'string'
                  ? rec.fields.logOrigin
                  : rec.source === 'host-agent'
                    ? rec.fields.logKind === 'execution'
                      ? 'execution'
                      : 'host-agent'
                    : 'gateway';
              if (recOrigin !== originFilter) {
                continue;
              }
            }
            const { allowed, view } = await evaluateRbacRecord(auth, rec, permCache, principal);
            if (searchNeedle) {
              const hay = allowed
                ? `${view.message} ${String(view.fields.executionId ?? '')} ${String(view.fields.projectId ?? '')} ${String(view.fields.pluginId ?? '')}`.toLowerCase()
                : `${String(view.fields.executionId ?? '')} ${String(view.fields.projectId ?? '')}`.toLowerCase();
              if (!hay.includes(searchNeedle)) {
                continue;
              }
            }
            processed.push(view);
          }
          lastBatchHasMore = batch.hasMore;
          if (!batch.hasMore || batch.logs.length === 0) {
            break;
          }
          scanOffset += batch.logs.length;
        }
        if (lastBatchHasMore && scanOffset >= scanLimit) {
          incomplete = true;
          nextScanCursor = scanOffset;
        }
        total = processed.length;
        hasMore = incomplete || offset + limit < total;
      }

      const accessibleProjects: Array<{ projectId: string }> = [];
      for (const pid of discoveredProjectIds) {
        if (!deps.authEnabled || isWildcardCaller(auth)) {
          accessibleProjects.push({ projectId: pid });
          continue;
        }
        let perms = permCache.get(pid);
        if (perms === undefined && hasScopedPdp(deps.pdp) && principal) {
          try {
            const scoped = await deps.pdp.enumerateScopedPermissions(principal, { projectId: pid });
            perms = new Set(scoped.permissions);
          } catch {
            perms = null;
          }
          permCache.set(pid, perms);
        }
        if (perms && permissionSetAllows([...perms], PERMISSIONS.PROJECTS_READ)) {
          accessibleProjects.push({ projectId: pid });
        }
      }

      const page = needsManualSlice ? processed.slice(offset, offset + limit) : processed;

      return reply.code(200).send({
        ok: true,
        data: {
          logs: page.map(toPublicHostLogItem),
          total,
          hasMore,
          incomplete,
          ...(nextScanCursor !== undefined ? { nextScanCursor } : {}),
          accessibleProjects,
        },
      });
    },
  );

  // ── GET /hosts/:hostId/logs/stream (Admin live SSE with Last-Event-ID) ────
  scope.get<{
    Params: { hostId: string };
    Querystring: {
      level?: string;
      origin?: string;
    };
  }>(
    '/hosts/:hostId/logs/stream',
    {
      config: { authScope: 'organization', ux: 'raw' },
      schema: {
        tags: ['Hosts'],
        summary: 'Stream live logs for a specific execution node over SSE',
        hide: true,
      },
    },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (
        auth.source === 'host-runner' ||
        auth.source === 'platform-app' ||
        (!isWildcardCaller(auth) && !permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_READ))
      ) {
        return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_READ);
      }
      const { hostId } = request.params;
      const host = await deps.hostRegistry.get(hostId, auth.namespaceId);
      if (!host) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Host "${hostId}" not found.`,
          }),
        });
      }

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.flushHeaders();

      const seenIds = new Set<string>();
      const principal = request.principal ?? authContextToPrincipal(auth);
      const originFilter = request.query.origin?.trim();
      const levelOrder: Record<string, number> = {
        trace: 0,
        debug: 1,
        info: 2,
        warn: 3,
        error: 4,
        fatal: 5,
      };
      const minLevel = request.query.level?.trim().toLowerCase();
      const minRank = minLevel && minLevel in levelOrder ? levelOrder[minLevel]! : 0;

      const sendRecord = async (rec: LogRecord, orderedSeq?: number): Promise<void> => {
        if (reply.raw.writableEnded || reply.raw.destroyed || seenIds.has(rec.id)) {
          return;
        }
        if (rec.fields.nodeId !== hostId) {
          return;
        }
        if (deps.authEnabled && rec.fields.tenantId !== undefined && rec.fields.tenantId !== auth.namespaceId) {
          return;
        }
        if ((levelOrder[rec.level] ?? 0) < minRank) {
          return;
        }
        if (originFilter) {
          const recOrigin =
            typeof rec.fields.logOrigin === 'string'
              ? rec.fields.logOrigin
              : rec.source === 'host-agent'
                ? rec.fields.logKind === 'execution'
                  ? 'execution'
                  : 'host-agent'
                : 'gateway';
          if (recOrigin !== originFilter) {
            return;
          }
        }
        const permCache = new Map<string, Set<string> | null>();
        const { view } = await evaluateRbacRecord(auth, rec, permCache, principal);
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
          return;
        }
        // Only write SSE `id:` from ordered durable cursor draining (`orderedSeq`).
        const frame =
          (orderedSeq !== undefined ? `id: ${orderedSeq}\n` : '') +
          `event: log\ndata: ${JSON.stringify(toPublicHostLogItem(view))}\n\n`;
        reply.raw.write(frame);
        // Mark seen ONLY after successful serialization and write.
        seenIds.add(rec.id);
        if (seenIds.size > 2000) {
          const first = seenIds.values().next().value;
          if (first) {
            seenIds.delete(first);
          }
        }
      };

      const lastEventIdHeader = request.headers['last-event-id'];
      const parsedAfterSeq =
        typeof lastEventIdHeader === 'string' && /^\d+$/.test(lastEventIdHeader.trim())
          ? Number.parseInt(lastEventIdHeader.trim(), 10)
          : undefined;
      const replayFilter: LogQuery = {
        nodeId: hostId,
        ...(deps.authEnabled ? { tenantId: auth.namespaceId } : {}),
      };
      const persistence = getPersistence();
      const canOrderedDrain = Boolean(persistence?.queryAfterSeq);

      let closed = false;
      let initialized = !canOrderedDrain;
      let cursor = parsedAfterSeq ?? 0;
      let minInitSeq: number | undefined;
      let draining = false;
      let drainRequested = false;
      let sendQueue = Promise.resolve();
      const streamHandles: {
        unsubBus?: () => void;
        unsubReader?: () => void;
        heartbeat?: ReturnType<typeof setInterval>;
        backupPoll?: ReturnType<typeof setInterval>;
      } = {};

      const cleanup = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        if (streamHandles.heartbeat) {
          clearInterval(streamHandles.heartbeat);
        }
        if (streamHandles.backupPoll) {
          clearInterval(streamHandles.backupPoll);
        }
        streamHandles.unsubBus?.();
        streamHandles.unsubReader?.();
      };

      // Register cleanup BEFORE subscribing or awaiting anything.
      reply.raw.on('close', cleanup);
      reply.raw.on('error', cleanup);
      request.raw.on('close', cleanup);

      const enqueueUnsequenced = (rec: LogRecord): void => {
        sendQueue = sendQueue
          .then(async () => {
            if (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
              await sendRecord(rec, undefined);
            }
          })
          .catch(() => {
            // Keep SSE queue healthy after an individual formatting hiccup.
          });
      };

      const drainOrderedFromPersistence = async (): Promise<void> => {
        if (!canOrderedDrain || closed || reply.raw.writableEnded || reply.raw.destroyed) {
          return;
        }
        if (!initialized || draining) {
          drainRequested = true;
          return;
        }
        draining = true;
        try {
          const replayPageSize = 500;
          do {
            drainRequested = false;
            while (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
              let missed: LogRecord[];
              try {
                missed = await persistence!.queryAfterSeq!(cursor, replayFilter, replayPageSize);
              } catch {
                // Retry once after brief backoff; never silently skip committed records.
                await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
                if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
                  return;
                }
                try {
                  missed = await persistence!.queryAfterSeq!(cursor, replayFilter, replayPageSize);
                } catch {
                  reply.raw.write(
                    `event: error\ndata: ${JSON.stringify({ code: 'REPLAY_FAILED', retryable: true })}\n\n`,
                  );
                  cleanup();
                  reply.raw.end();
                  return;
                }
              }
              if (missed.length === 0) {
                break;
              }
              for (const rec of missed) {
                if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
                  return;
                }
                const seq = typeof rec.fields._commitSeq === 'number' ? rec.fields._commitSeq : undefined;
                // Serialize durable record delivery onto `sendQueue`, propagate delivery
                // failures, and advance `cursor` ONLY after delivery succeeds.
                const deliver = sendQueue.then(async () => {
                  if (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
                    await sendRecord(rec, seq);
                  }
                });
                sendQueue = deliver.catch(() => {});
                await deliver;
                if (seq !== undefined && seq > cursor) {
                  cursor = seq;
                }
              }
              if (missed.length < replayPageSize) {
                break;
              }
              await new Promise<void>((resolve) => { setImmediate(resolve); });
            }
          } while (drainRequested && !closed && !reply.raw.writableEnded && !reply.raw.destroyed);
        } finally {
          draining = false;
        }
      };

      const triggerDrain = (): void => {
        void drainOrderedFromPersistence().catch(() => {
          cleanup();
          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.end();
          }
        });
      };

      const handleIncoming = (rec: LogRecord): void => {
        if (closed) {
          return;
        }
        if (canOrderedDrain) {
          // Concurrent ingest transactions may notify N+1 before N. Trigger an
          // ordered durable read from `cursor` instead of dropping N via maxSentSeq.
          if (typeof rec.fields._commitSeq === 'number') {
            if (!initialized) {
              const seq = rec.fields._commitSeq;
              minInitSeq = minInitSeq === undefined ? seq : Math.min(minInitSeq, seq);
              drainRequested = true;
              return;
            }
            triggerDrain();
            return;
          }
          // In-memory ring-buffer record not yet flushed to persistence: emit
          // without `id:` and without advancing `cursor`.
          enqueueUnsequenced(rec);
          return;
        }
        enqueueUnsequenced(rec);
      };

      streamHandles.unsubBus = eventBus.subscribe(handleIncoming);
      try {
        streamHandles.unsubReader = platform.logs?.subscribe(handleIncoming, replayFilter);
      } catch {
        // Streaming ring buffer may be disabled; eventBus still delivers ingested host records.
      }

      streamHandles.heartbeat = setInterval(() => {
        if (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.write(': keepalive\n\n');
        }
      }, 20_000);
      streamHandles.heartbeat.unref?.();

      if (canOrderedDrain) {
        if (parsedAfterSeq === undefined) {
          const watermark = (await persistence!.getLatestCommitSeq?.().catch(() => 0)) ?? 0;
          if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
            cleanup();
            return;
          }
          cursor =
            minInitSeq !== undefined
              ? Math.min(watermark, Math.max(0, minInitSeq - 1))
              : watermark;
        }
        initialized = true;
        try {
          await drainOrderedFromPersistence();
        } catch {
          cleanup();
          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.end();
          }
          return;
        }
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
          cleanup();
          return;
        }
        streamHandles.backupPoll = setInterval(() => {
          triggerDrain();
        }, 2_000);
        streamHandles.backupPoll.unref?.();
      }
    },
  );
}

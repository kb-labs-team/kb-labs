/**
 * @module @kb-labs/rest-api-app/routes/execution-workers
 *
 * Local worker-pool observability and safe lifecycle control endpoints:
 * - `GET  /execution/workers`
 * - `POST /execution/workers/warm`
 * - `POST /execution/workers/:workerId/recycle`
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import {
  PERMISSIONS,
  permissionSetAllows,
  type ExecutionWorkerPoolSummary,
  type ExecutionWorkersSnapshotPayload,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { readForwardedIdentity } from '@kb-labs/gateway-contracts';
import { platform } from '@kb-labs/core-runtime';
import { normalizeBasePath, resolvePaths } from './path-helpers.js';
import { isSecuredRestMode } from './operator-authorization.js';

async function requireExecutionPermission(
  request: FastifyRequest,
  reply: FastifyReply,
  permission: string,
  projectId: string | undefined,
): Promise<FastifyReply | void> {
  const identity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
  const isPatCaller = identity.kind === 'identity' && identity.auth.source === 'api-token';
  const isForwardedPat =
    process.env.GATEWAY_INTERNAL_SECRET !== undefined &&
    request.headers['x-kb-auth-source'] === 'api-token';
  if (!isSecuredRestMode() && !isPatCaller && !isForwardedPat) {
    return;
  }
  const hasPermission =
    identity.kind === 'identity' &&
    identity.auth.source !== 'host-runner' &&
    identity.auth.source !== 'platform-app' &&
    permissionSetAllows(identity.auth.permissions, permission);
  if (hasPermission && identity.kind === 'identity') {
    if (projectId !== undefined && identity.auth.projectId !== projectId) {
      return reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          correlationId: String(request.id),
          details: { permission },
          message: `Caller identity is not scoped to project "${projectId}".`,
        }),
      });
    }
    return;
  }
  const statusCode = identity.kind === 'rejected' ? 401 : 403;
  const code = statusCode === 401 ? 'KB_AUTH_REQUIRED' : 'KB_AUTH_FORBIDDEN';
  return reply.code(statusCode).send({
    ok: false,
    error: createErrorEnvelope(code, {
      correlationId: String(request.id),
      ...(code === 'KB_AUTH_FORBIDDEN' ? { details: { permission } } : {}),
    }),
  });
}

type GenerationReadResult =
  | { ok: true; value: string | undefined }
  | { ok: false; status: 400 | 409; code: 'KB_RUNTIME_INPUT_INVALID' | 'WORKER_STATE_CONFLICT'; message: string };

function readExpectedGeneration(request: FastifyRequest): GenerationReadResult {
  const rawHeader = request.headers['x-kb-runtime-generation'];
  let headerGen: string | undefined;
  if (rawHeader !== undefined) {
    if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'KB_RUNTIME_INPUT_INVALID',
        message: 'x-kb-runtime-generation header must be a non-empty string.',
      };
    }
    headerGen = rawHeader.trim();
  }

  let bodyGen: string | undefined;
  const body = request.body;
  if (body !== undefined && body !== null) {
    if (typeof body !== 'object' || Array.isArray(body)) {
      return {
        ok: false,
        status: 400,
        code: 'KB_RUNTIME_INPUT_INVALID',
        message: 'Request body must be a JSON object.',
      };
    }
    if ('runtimeGeneration' in body) {
      const val = (body as { runtimeGeneration?: unknown }).runtimeGeneration;
      if (val !== undefined && val !== null) {
        if (typeof val !== 'string' || val.trim().length === 0) {
          return {
            ok: false,
            status: 400,
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'runtimeGeneration must be a non-empty string.',
          };
        }
        bodyGen = val.trim();
      }
    }
  }

  if (headerGen !== undefined && bodyGen !== undefined && headerGen !== bodyGen) {
    return {
      ok: false,
      status: 409,
      code: 'WORKER_STATE_CONFLICT',
      message: 'x-kb-runtime-generation header conflicts with body runtimeGeneration.',
    };
  }
  return { ok: true, value: headerGen ?? bodyGen };
}

function rejectGenerationMismatch(
  request: FastifyRequest,
  reply: FastifyReply,
  expected: string,
  actual: string,
) {
  return reply.code(409).send({
    ok: false,
    error: createErrorEnvelope('WORKER_STATE_CONFLICT', {
      message: 'Runtime generation changed since this snapshot was loaded. Refresh and retry.',
      correlationId: String(request.id),
      details: { expectedRuntimeGeneration: expected, runtimeGeneration: actual },
    }),
  });
}

function buildEmptySummary(): ExecutionWorkerPoolSummary {
  return {
    total: 0,
    idle: 0,
    busy: 0,
    draining: 0,
    starting: 0,
    stopped: 0,
    queued: 0,
    treeUnverified: 0,
    workersRecycled: 0,
    workerCrashes: 0,
    acquireTimeouts: 0,
    queueFullRejections: 0,
  };
}

export async function buildExecutionWorkersSnapshot(
  projectId: string | undefined,
  runtimeGeneration: string,
): Promise<ExecutionWorkersSnapshotPayload> {
  if (!platform.hasExecutionBackend) {
    return {
      schema: 'kb.execution.workers/1',
      ts: new Date().toISOString(),
      projectId: projectId ?? null,
      runtimeState: 'ready',
      runtimeGeneration,
      mode: 'unavailable',
      healthy: false,
      summary: buildEmptySummary(),
      limits: null,
      stats: null,
      lastStartFailure: null,
      workers: [],
    };
  }

  const backend = platform.executionBackend;
  const mode = backend.executionMode;
  const [health, stats] = await Promise.all([backend.health(), backend.stats()]);

  if (mode !== 'worker-pool' || typeof backend.inspectWorkers !== 'function') {
    return {
      schema: 'kb.execution.workers/1',
      ts: new Date().toISOString(),
      projectId: projectId ?? null,
      runtimeState: 'ready',
      runtimeGeneration,
      mode,
      healthy: health.healthy,
      summary: buildEmptySummary(),
      limits: null,
      stats,
      lastStartFailure: null,
      workers: [],
    };
  }

  const inspection = backend.inspectWorkers();
  const summary = buildEmptySummary();
  summary.total = inspection.workers.length;
  for (const worker of inspection.workers) {
    summary[worker.state] += 1;
  }
  summary.queued = inspection.queueLength;
  summary.treeUnverified = inspection.treeUnverifiedWorkers;
  summary.workersRecycled = inspection.workersRecycled;
  summary.workerCrashes = inspection.workerCrashes;
  summary.acquireTimeouts = inspection.acquireTimeouts;
  summary.queueFullRejections = inspection.queueFullRejections;

  return {
    schema: 'kb.execution.workers/1',
    ts: new Date().toISOString(),
    projectId: projectId ?? null,
    runtimeState: 'ready',
    runtimeGeneration,
    mode,
    healthy: health.healthy,
    summary,
    limits: inspection.limits,
    stats,
    lastStartFailure: inspection.lastStartFailure ?? null,
    workers: inspection.workers,
  };
}

export interface ExecutionWorkersRouteOptions {
  /** Override runtime generation (primarily for deterministic tests). */
  runtimeGeneration?: string;
}

/**
 * Register local worker-pool inspection and control routes.
 */
export async function registerExecutionWorkersRoutes(
  fastify: FastifyInstance,
  config: RestApiConfig,
  projectId?: string,
  options?: ExecutionWorkersRouteOptions,
): Promise<void> {
  const basePath = normalizeBasePath(config.basePath);
  const runtimeGeneration = options?.runtimeGeneration ?? randomUUID();

  for (const path of resolvePaths(basePath, '/execution/workers')) {
    fastify.get(path, async (request, reply) => {
      await requireExecutionPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_READ, projectId);
      if (reply.sent) {
        return;
      }
      const data = await buildExecutionWorkersSnapshot(projectId, runtimeGeneration);
      return reply.code(200).send({ ok: true, data });
    });
  }

  for (const path of resolvePaths(basePath, '/execution/workers/warm')) {
    fastify.post(path, async (request, reply) => {
      await requireExecutionPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_WRITE, projectId);
      if (reply.sent) {
        return;
      }
      const expected = readExpectedGeneration(request);
      if (!expected.ok) {
        return reply.code(expected.status).send({
          ok: false,
          error: createErrorEnvelope(expected.code, {
            message: expected.message,
            correlationId: String(request.id),
          }),
        });
      }
      if (expected.value !== undefined && expected.value !== runtimeGeneration) {
        return rejectGenerationMismatch(request, reply, expected.value, runtimeGeneration);
      }
      if (!platform.hasExecutionBackend) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('WORKER_STATE_CONFLICT', {
            message: 'Execution backend is unavailable in this runtime.',
            correlationId: String(request.id),
          }),
        });
      }
      const backend = platform.executionBackend;
      if (typeof backend.start === 'function') {
        await backend.start();
      }
      const data = await buildExecutionWorkersSnapshot(projectId, runtimeGeneration);
      return reply.code(200).send({ ok: true, data });
    });
  }

  for (const path of resolvePaths(basePath, '/execution/workers/:workerId/recycle')) {
    fastify.post<{ Params: { workerId: string } }>(path, async (request, reply) => {
      await requireExecutionPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_WRITE, projectId);
      if (reply.sent) {
        return;
      }
      const expected = readExpectedGeneration(request);
      if (!expected.ok) {
        return reply.code(expected.status).send({
          ok: false,
          error: createErrorEnvelope(expected.code, {
            message: expected.message,
            correlationId: String(request.id),
          }),
        });
      }
      if (expected.value !== undefined && expected.value !== runtimeGeneration) {
        return rejectGenerationMismatch(request, reply, expected.value, runtimeGeneration);
      }
      if (
        !platform.hasExecutionBackend ||
        platform.executionBackend.executionMode !== 'worker-pool' ||
        typeof platform.executionBackend.recycleWorker !== 'function'
      ) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('WORKER_STATE_CONFLICT', {
            message: 'Worker recycling is only available in worker-pool mode.',
            correlationId: String(request.id),
          }),
        });
      }
      const { workerId } = request.params;
      const result = platform.executionBackend.recycleWorker(workerId);
      if (!result.ok) {
        if (result.reason === 'not_found') {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Worker "${workerId}" was not found.`,
              correlationId: String(request.id),
              details: { route: request.url },
            }),
          });
        }
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('WORKER_STATE_CONFLICT', {
            message:
              result.reason === 'busy'
                ? `Worker "${workerId}" is currently ${result.state ?? 'busy'} and cannot be recycled.`
                : 'Worker recycling is unsupported by the active execution backend.',
            correlationId: String(request.id),
            details: { workerId, ...(result.state ? { state: result.state } : {}) },
          }),
        });
      }
      return reply.code(200).send({
        ok: true,
        data: {
          workerId: result.workerId,
          state: result.state,
          runtimeGeneration,
        },
      });
    });
  }
}

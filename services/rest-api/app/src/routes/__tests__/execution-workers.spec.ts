import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { PERMISSIONS, type ExecutionWorkersInspection } from '@kb-labs/core-contracts';
import { platform } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { registerExecutionWorkersRoutes } from '../execution-workers.js';

const internalSecret = 'rest-exec-workers-secret';
const config: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: { origins: [], allowCredentials: true, profile: 'dev' },
  plugins: [],
  mockMode: false,
};

function makeHeaders(permissions: string[], projectId: string | null = 'prj_demo') {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      userId: 'user-1',
      namespaceId: 'tenant-a',
      tier: 'pro',
      permissions,
      ...(projectId !== null ? { projectId } : {}),
    },
    internalSecret,
  );
}

describe('REST execution workers routes (S-476)', () => {
  let app: ReturnType<typeof Fastify>;
  let originalExecutionBackendDesc: PropertyDescriptor | undefined;
  let originalHasBackendDesc: PropertyDescriptor | undefined;
  let startSpy: ReturnType<typeof vi.fn>;
  let recycleSpy: ReturnType<typeof vi.fn>;
  let inspectData: ExecutionWorkersInspection;
  const originalEnv = {
    GATEWAY_INTERNAL_SECRET: process.env.GATEWAY_INTERNAL_SECRET,
    KB_SECURED_MODE: process.env.KB_SECURED_MODE,
    KB_TOPOLOGY: process.env.KB_TOPOLOGY,
    KB_MCP_AUTH_MODE: process.env.KB_MCP_AUTH_MODE,
  };

  beforeEach(async () => {
    process.env.GATEWAY_INTERNAL_SECRET = internalSecret;
    process.env.KB_SECURED_MODE = 'true';
    process.env.KB_TOPOLOGY = 'secured';
    delete process.env.KB_MCP_AUTH_MODE;

    originalExecutionBackendDesc = Object.getOwnPropertyDescriptor(platform, 'executionBackend');
    originalHasBackendDesc = Object.getOwnPropertyDescriptor(platform, 'hasExecutionBackend');

    inspectData = {
      workers: [
        {
          id: 'worker_idle_1',
          state: 'idle',
          pid: 4242,
          healthy: true,
          createdAt: Date.now() - 5_000,
          uptimeMs: 5_000,
          requestCount: 3,
        },
        {
          id: 'worker_busy_1',
          state: 'busy',
          pid: 4243,
          healthy: true,
          createdAt: Date.now() - 5_000,
          uptimeMs: 5_000,
          requestCount: 7,
          currentExecutionId: 'exec_99',
        },
      ],
      limits: {
        min: 2,
        max: 8,
        maxRequestsPerWorker: 1000,
        maxUptimeMsPerWorker: 1_800_000,
        maxQueueSize: 100,
        acquireTimeoutMs: 5_000,
        healthCheckIntervalMs: 10_000,
      },
      queueLength: 1,
      treeUnverifiedWorkers: 0,
      workersRecycled: 2,
      workerCrashes: 0,
      acquireTimeouts: 0,
      queueFullRejections: 0,
    };

    startSpy = vi.fn(async () => ({ status: 'ready' as const }));
    recycleSpy = vi.fn((workerId: string) => {
      if (workerId === 'worker_idle_1') {
        return { ok: true as const, workerId, state: 'draining' as const };
      }
      if (workerId === 'worker_busy_1') {
        return { ok: false as const, reason: 'busy' as const, state: 'busy' as const };
      }
      return { ok: false as const, reason: 'not_found' as const };
    });

    Object.defineProperty(platform, 'hasExecutionBackend', {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(platform, 'executionBackend', {
      configurable: true,
      get: () => ({
        executionMode: 'worker-pool',
        start: startSpy,
        health: async () => ({ healthy: true, backend: 'worker-pool', executionMode: 'worker-pool' }),
        stats: async () => ({
          totalExecutions: 10,
          successCount: 9,
          errorCount: 1,
          avgExecutionTimeMs: 42,
          p95ExecutionTimeMs: 95,
        }),
        inspectWorkers: () => inspectData,
        recycleWorker: recycleSpy,
        execute: async () => { throw new Error('unused'); },
        shutdown: async () => {},
      }),
    });

    app = Fastify();
    await registerExecutionWorkersRoutes(app, config, 'prj_demo', {
      runtimeGeneration: 'gen-123',
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    if (originalExecutionBackendDesc) {
      Object.defineProperty(platform, 'executionBackend', originalExecutionBackendDesc);
    } else {
      delete (platform as { executionBackend?: unknown }).executionBackend;
    }
    if (originalHasBackendDesc) {
      Object.defineProperty(platform, 'hasExecutionBackend', originalHasBackendDesc);
    } else {
      delete (platform as { hasExecutionBackend?: unknown }).hasExecutionBackend;
    }
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) { delete process.env[k]; }
      else { process.env[k] = v; }
    }
  });

  // case: S-476.2
  it('returns kb.execution.workers/1 snapshot without calling start()', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/execution/workers',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_READ]),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.data).toMatchObject({
      schema: 'kb.execution.workers/1',
      projectId: 'prj_demo',
      runtimeState: 'ready',
      runtimeGeneration: 'gen-123',
      mode: 'worker-pool',
      healthy: true,
      summary: { total: 2, idle: 1, busy: 1, queued: 1, workersRecycled: 2 },
      limits: { min: 2, max: 8, maxQueueSize: 100 },
    });
    expect(body.data.workers).toHaveLength(2);
    expect(startSpy).not.toHaveBeenCalled();
  });

  // case: S-476.3
  it('warms up on matching/omitted generation and rejects stale, conflicting, or malformed generation', async () => {
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/warm',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: 'gen-old' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('WORKER_STATE_CONFLICT');
    expect(startSpy).not.toHaveBeenCalled();

    const conflicting = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/warm',
      headers: {
        ...makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
        'x-kb-runtime-generation': 'gen-123',
      },
      payload: { runtimeGeneration: 'gen-old' },
    });
    expect(conflicting.statusCode).toBe(409);
    expect(conflicting.json().error.code).toBe('WORKER_STATE_CONFLICT');
    expect(startSpy).not.toHaveBeenCalled();

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/warm',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: '   ' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');
    expect(startSpy).not.toHaveBeenCalled();

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/warm',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: 'gen-123' },
    });
    expect(ok.statusCode).toBe(200);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  // case: S-476.4
  it('recycles idle workers, rejects busy/stale with 409, and returns 404 for unknown worker', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/worker_idle_1/recycle',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: 'gen-123' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({
      workerId: 'worker_idle_1',
      state: 'draining',
      runtimeGeneration: 'gen-123',
    });

    const busy = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/worker_busy_1/recycle',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: 'gen-123' },
    });
    expect(busy.statusCode).toBe(409);

    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/worker_missing/recycle',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: 'gen-123' },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');

    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/worker_idle_1/recycle',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { runtimeGeneration: 'gen-old' },
    });
    expect(stale.statusCode).toBe(409);
  });

  // case: S-476.5
  it('enforces PLATFORM_SETTINGS_READ/WRITE and matching projectId in secured mode', async () => {
    const unauth = await app.inject({
      method: 'GET',
      url: '/api/v1/execution/workers',
    });
    expect(unauth.statusCode).toBe(401);

    const forbiddenGet = await app.inject({
      method: 'GET',
      url: '/api/v1/execution/workers',
      headers: makeHeaders([PERMISSIONS.PROJECTS_READ]),
    });
    expect(forbiddenGet.statusCode).toBe(403);

    const missingProject = await app.inject({
      method: 'GET',
      url: '/api/v1/execution/workers',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_READ], null),
    });
    expect(missingProject.statusCode).toBe(403);
    expect(missingProject.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    const wrongProject = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/warm',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE], 'prj_other'),
      payload: {},
    });
    expect(wrongProject.statusCode).toBe(403);
    expect(wrongProject.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(startSpy).not.toHaveBeenCalled();

    const wrongProjectRecycle = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/worker_idle_1/recycle',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_WRITE], 'prj_other'),
      payload: { runtimeGeneration: 'gen-123' },
    });
    expect(wrongProjectRecycle.statusCode).toBe(403);
    expect(recycleSpy).not.toHaveBeenCalled();

    const readOnlyWarm = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/warm',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_READ]),
      payload: {},
    });
    expect(readOnlyWarm.statusCode).toBe(403);
    expect(startSpy).not.toHaveBeenCalled();

    const readOnlyRecycle = await app.inject({
      method: 'POST',
      url: '/api/v1/execution/workers/worker_idle_1/recycle',
      headers: makeHeaders([PERMISSIONS.PLATFORM_SETTINGS_READ]),
      payload: { runtimeGeneration: 'gen-123' },
    });
    expect(readOnlyRecycle.statusCode).toBe(403);
    expect(recycleSpy).not.toHaveBeenCalled();
  });
});

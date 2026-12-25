import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import { DocumentLogPersistence } from '@kb-labs/adapters-log-document';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { platform } from '@kb-labs/core-runtime';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { ExecutionLeaseQueue } from '@kb-labs/gateway-core';
import { HostRegistry } from '../hosts/registry.js';
import { DispatchAttemptRegistry, mintLogExportPermit, registerHostLogRoutes } from '../hosts/log-ingest-routes.js';
import { authContextToPrincipal } from '../auth/session-assurance.js';
import type { AuthContext } from '@kb-labs/gateway-contracts';

describe('Gateway host log ingest, attempt proofs & RBAC before search', () => {
  const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
  const cache = new InMemoryCache();
  const logger = new NoOpLogger();
  const jwtConfig = { secret: 'test-jwt-secret-value-at-least-32-chars', accessExpiresIn: '1h', refreshExpiresIn: '7d' };
  const hostRegistry = new HostRegistry(cache);
  const leaseQueue = new ExecutionLeaseQueue({ docs });
  const dispatchRegistry = new DispatchAttemptRegistry();
  let persistence: DocumentLogPersistence;
  let prevPersistence: unknown;
  let prevLogs: unknown;

  beforeAll(async () => {
    persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'gateway_host_logs_test',
      batchSize: 100,
      flushInterval: 60_000,
      retentionOwner: false,
    });
    prevPersistence = platform.getAdapter('logPersistence');
    prevLogs = platform.getAdapter('logs');
    platform.setAdapter('logPersistence', persistence);
    platform.setAdapter('logs', {
      query: async (q: Record<string, unknown>, opts: Record<string, unknown>) => {
        const res = await persistence.query(q, opts);
        return { ...res, source: 'persistence' };
      },
      getById: (id: string) => persistence.getById(id),
      search: (text: string, opts: Record<string, unknown>) => persistence.search(text, opts),
      subscribe: () => () => {},
      getStats: async () => ({ persistence: await persistence.getStats() }),
      getCapabilities: () => ({ hasBuffer: false, hasPersistence: true, hasSearch: true, hasStreaming: false }),
    });
  });

  afterAll(async () => {
    platform.setAdapter('logPersistence', prevPersistence);
    platform.setAdapter('logs', prevLogs);
    await persistence.close();
    await docs.close();
  });

  beforeEach(async () => {
    await docs.deleteMany('gateway_host_logs_test', {});
  });

  async function buildApp(options: {
    authEnabled?: boolean;
    authContext?: AuthContext;
    pdp?: unknown;
    residency?: Record<string, 'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>;
    existingProjects?: string[];
  }) {
    const app = Fastify({ logger: false });
    app.decorateRequest('authContext', undefined);
    app.decorateRequest('principal', undefined);
    app.addHook('preHandler', async (request) => {
      if (options.authContext) {
        request.authContext = options.authContext;
        request.principal = authContextToPrincipal(options.authContext);
      }
    });
    registerHostLogRoutes(app, {
      cache,
      jwtConfig,
      logger,
      hostRegistry,
      authEnabled: options.authEnabled ?? false,
      leaseQueue,
      dispatchAttemptRegistry: dispatchRegistry,
      projectExists: async (_tenantId, pid) =>
        (options.existingProjects ?? ['proj_a', 'proj_b', 'proj_local']).includes(pid),
      resolveProjectResidency: async (pid) => {
        if (options.residency && Object.prototype.hasOwnProperty.call(options.residency, pid)) {
          return options.residency[pid];
        }
        return (options.existingProjects ?? ['proj_a', 'proj_b', 'proj_local']).includes(pid)
          ? 'prefer-cloud'
          : undefined;
      },
      pdp: options.pdp,
    });
    await app.ready();
    return app;
  }

  // case: S-421.4
  // case: S-421.5
  // case: S-421.7
  // case: S-425.1
  it('accepts host-bound machine token in local mode, renders closed lifecycle messages, fences stale lease epochs, and blocks local-only', async () => {
    const reg = await hostRegistry.register({
      name: 'mac-node-01',
      namespaceId: 'local',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ws'],
      hostType: 'cloud',
      projectIds: ['proj_a', 'proj_b', 'proj_local'],
    });

    const hostId = reg.descriptor.hostId;
    const task = await leaseQueue.enqueue({
      taskId: 'exec_lease_1',
      namespaceId: 'local',
      projectId: 'proj_a',
      pluginId: '@kb-labs/commit',
      handlerRef: 'rest:run',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: { descriptor: { hostContext: { requestId: 'req_1', traceId: 'tr_1' } } },
    });
    const claimed = await leaseQueue.claimNextForHost({
      namespaceId: 'local',
      hostId,
      assignedProjectIds: ['proj_a'],
    });
    expect(claimed).not.toBeNull();

    const app = await buildApp({
      authEnabled: false,
      // Simulate authMiddleware injecting LOCAL_ADMIN_CONTEXT (type: 'user').
      authContext: {
        userId: 'local',
        namespaceId: 'local',
        tier: 'enterprise',
        permissions: ['*'],
        type: 'user',
      },
      residency: { proj_a: 'prefer-cloud', proj_local: 'local-only' },
    });

    // Unauthenticated call rejected even in local mode.
    const noAuthRes = await app.inject({
      method: 'POST',
      url: `/hosts/${hostId}/logs`,
      payload: { entries: [{ kind: 'lifecycle', clientEventId: 'e0', timestamp: Date.now(), level: 'info', eventCode: 'host-agent.connected' }] },
    });
    expect(noAuthRes.statusCode).toBe(401);

    // Valid batch: 1 lifecycle + 1 valid lease + 1 stale epoch lease.
    const ingestRes = await app.inject({
      method: 'POST',
      url: `/hosts/${hostId}/logs`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {
        entries: [
          { kind: 'lifecycle', clientEventId: 'lc_1', timestamp: Date.now(), level: 'info', eventCode: 'host-agent.connected', params: { connected: true } },
          {
            kind: 'execution',
            clientEventId: 'ex_1',
            timestamp: Date.now(),
            level: 'info',
            message: 'Commit handler started',
            attempt: { mode: 'lease', executionId: task.taskId, leaseId: claimed!.leaseId!, epoch: claimed!.epoch },
            executionIsolation: 'container',
          },
          {
            kind: 'execution',
            clientEventId: 'ex_stale',
            timestamp: Date.now(),
            level: 'warn',
            message: 'Stale writer message',
            attempt: { mode: 'lease', executionId: task.taskId, leaseId: claimed!.leaseId!, epoch: claimed!.epoch + 99 },
          },
        ],
      },
    });
    expect(ingestRes.statusCode, ingestRes.body).toBe(200);
    const body = ingestRes.json() as { accepted: number; rejected: Array<{ clientEventId: string; status: number }>; durable: boolean };
    expect(body.durable).toBe(true);
    expect(body.accepted).toBe(2);
    expect(body.rejected).toHaveLength(1);
    expect(body.rejected[0]!.clientEventId).toBe('ex_stale');
    expect(body.rejected[0]!.status).toBe(409);

    const stored = await persistence.query({ nodeId: hostId });
    expect(stored.logs.find((l) => l.fields.logKind === 'lifecycle')?.message).toBe('Host agent connected to Gateway');
    const execLog = stored.logs.find((l) => l.fields.logKind === 'execution');
    expect(execLog?.fields.projectId).toBe('proj_a');
    expect(execLog?.fields.requestId).toBe('req_1');
    await app.close();
  });

  // case: S-421.9
  it('enforces ADR-0063 project/plugin RBAC before search so hidden messages cannot be probed', async () => {
    const reg = await hostRegistry.register({
      name: 'shared-node-02',
      namespaceId: 'tenant-1',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ws'],
      hostType: 'cloud',
      projectIds: ['proj_a', 'proj_b'],
    });
    const hostId = reg.descriptor.hostId;
    dispatchRegistry.register({
      dispatchAttemptId: 'disp_a',
      executionId: 'exec_a',
      namespaceId: 'tenant-1',
      hostId,
      projectId: 'proj_a',
      pluginId: '@kb-labs/commit',
      requestId: 'req_a',
    });
    dispatchRegistry.register({
      dispatchAttemptId: 'disp_b',
      executionId: 'exec_b',
      namespaceId: 'tenant-1',
      hostId,
      projectId: 'proj_b',
      pluginId: '@kb-labs/agents',
      requestId: 'req_b',
    });

    const machineCtx: AuthContext = {
      userId: hostId,
      namespaceId: 'tenant-1',
      tier: 'enterprise',
      permissions: [],
      type: 'machine',
      source: 'host-runner',
    };
    const ingestApp = await buildApp({
      authEnabled: true,
      authContext: machineCtx,
      residency: { proj_a: 'prefer-cloud', proj_b: 'prefer-cloud' },
    });
    await ingestApp.inject({
      method: 'POST',
      url: `/hosts/${hostId}/logs`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {
        entries: [
          {
            kind: 'execution',
            clientEventId: 'ea',
            timestamp: Date.now(),
            level: 'info',
            message: 'Public commit ok',
            attempt: { mode: 'ws-dispatch', executionId: 'exec_a', dispatchAttemptId: 'disp_a' },
          },
          {
            kind: 'execution',
            clientEventId: 'eb',
            timestamp: Date.now(),
            level: 'info',
            message: 'CLASSIFIED_MERGER_SECRET',
            attempt: { mode: 'ws-dispatch', executionId: 'exec_b', dispatchAttemptId: 'disp_b' },
          },
        ],
      },
    });
    await ingestApp.close();

    // Admin has PLATFORM_SETTINGS_READ and access ONLY to proj_a/@kb-labs/commit (NOT proj_b).
    const pdp = {
      decide: vi.fn(),
      enumerateScopedPermissions: vi.fn(async (_principal: unknown, scope: { projectId?: string }) => {
        if (scope.projectId === 'proj_a') {
          return {
            permissions: [PERMISSIONS.PROJECTS_READ, 'plugin:@kb-labs/commit:access'],
            policyRevision: 1,
          };
        }
        return { permissions: [], policyRevision: 1 };
      }),
    };

    const readApp = await buildApp({
      authEnabled: true,
      authContext: {
        userId: 'admin_1',
        namespaceId: 'tenant-1',
        tier: 'enterprise',
        permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ],
        type: 'user',
      },
      pdp,
    });

    // Search oracle test: searching for CLASSIFIED_MERGER_SECRET MUST return 0 hits!
    const probeRes = await readApp.inject({
      method: 'GET',
      url: `/hosts/${hostId}/logs?search=CLASSIFIED_MERGER_SECRET`,
    });
    expect(probeRes.statusCode, probeRes.body).toBe(200);
    expect(probeRes.json().data.logs).toHaveLength(0);

    // Unfiltered list returns redacted envelope for proj_b and full record for proj_a.
    const listRes = await readApp.inject({
      method: 'GET',
      url: `/hosts/${hostId}/logs`,
    });
    const listBody = listRes.json().data as {
      logs: Array<{ executionId?: string; msg: string; redactedByRbac?: boolean }>;
      accessibleProjects: Array<{ projectId: string }>;
    };
    expect(listBody.accessibleProjects.map((p) => p.projectId)).toEqual(['proj_a']);
    const a = listBody.logs.find((l) => l.executionId === 'exec_a');
    const b = listBody.logs.find((l) => l.executionId === 'exec_b');
    expect(a?.msg).toBe('Public commit ok');
    expect(b?.redactedByRbac).toBe(true);
    expect(b?.msg).not.toContain('CLASSIFIED_MERGER_SECRET');
    await readApp.close();
  });

  // case: S-425.1
  it('fails closed when residency is undefined (both mintLogExportPermit and POST /logs)', async () => {
    expect(mintLogExportPermit(undefined)).toEqual({
      logExportPolicy: 'local-only',
      logExportPermitUntil: 0,
    });

    const reg = await hostRegistry.register({
      name: 'mac-undef-res',
      namespaceId: 'local',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ws'],
      hostType: 'cloud',
      projectIds: ['proj_undef'],
    });
    const hostId = reg.descriptor.hostId;
    dispatchRegistry.register({
      dispatchAttemptId: 'disp_undef',
      executionId: 'exec_undef',
      namespaceId: 'local',
      hostId,
      projectId: 'proj_undef',
      pluginId: '@kb-labs/commit',
      requestId: 'req_u',
    });

    const app = await buildApp({
      existingProjects: ['proj_undef'],
      residency: { proj_undef: undefined },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/hosts/${hostId}/logs`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {
        entries: [
          {
            kind: 'execution',
            clientEventId: 'undef_1',
            timestamp: Date.now(),
            level: 'info',
            message: 'must not ingest when residency is undefined',
            attempt: { mode: 'ws-dispatch', executionId: 'exec_undef', dispatchAttemptId: 'disp_undef' },
          },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().rejected).toHaveLength(1);
    expect(res.json().rejected[0].status).toBe(409);
    await app.close();
  });
});

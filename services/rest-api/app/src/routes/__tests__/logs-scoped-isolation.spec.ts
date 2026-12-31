import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import { DocumentLogPersistence } from '@kb-labs/adapters-log-document';
import { platform } from '@kb-labs/core-runtime';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { registerEnvelopeMiddleware } from '../../middleware/envelope.js';
import { registerLogRoutes } from '../logs.js';

const BASE_CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: {
    origins: [],
    allowCredentials: true,
    profile: 'dev',
  },
  plugins: [],
  mockMode: false,
};

describe('REST /api/v1/logs ScopedLogReader isolation & field overwrite safety', () => {
  const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
  let persistence: DocumentLogPersistence;
  let prevPersistence: unknown;
  let prevLogs: unknown;
  let prevProjectId: string | undefined;
  let prevSecured: string | undefined;
  let prevSecret: string | undefined;

  beforeAll(async () => {
    prevPersistence = platform.getAdapter('logPersistence');
    prevLogs = platform.getAdapter('logs');
    prevProjectId = process.env.KB_PROJECT_ID;
    prevSecured = process.env.KB_SECURED_MODE;
    prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'rest_logs_scoped_test',
      batchSize: 100,
      flushInterval: 60_000,
      retentionOwner: false,
    });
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
    await docs.deleteMany('rest_logs_scoped_test', {});
    delete process.env.KB_SECURED_MODE;
    delete process.env.GATEWAY_INTERNAL_SECRET;
    process.env.KB_PROJECT_ID = 'proj_a';
  });

  afterEach(() => {
    if (prevProjectId === undefined) {
      delete process.env.KB_PROJECT_ID;
    } else {
      process.env.KB_PROJECT_ID = prevProjectId;
    }
    if (prevSecured === undefined) {
      delete process.env.KB_SECURED_MODE;
    } else {
      process.env.KB_SECURED_MODE = prevSecured;
    }
    if (prevSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
    }
  });

  // case: S-421.5
  // case: S-421.9
  it('scopes query, getById, related, and summarize to KB_PROJECT_ID, excludes lifecycle, and preserves canonical fields', async () => {
    const now = Date.now();
    await persistence.ingestCommittedBatch([
      {
        record: {
          id: 'log_proj_a_1',
          timestamp: now,
          level: 'info',
          message: 'Real message A',
          source: 'host-agent',
          fields: {
            nodeId: 'host_1',
            projectId: 'proj_a',
            logKind: 'execution',
            executionId: 'exec_1',
            id: 'SPOOFED_ID',
            msg: 'SPOOFED_MSG',
          },
        },
        tenantId: 'local',
        nodeId: 'host_1',
        clientEventId: 'a1',
        payloadFingerprint: 'fp-a1',
      },
      {
        record: {
          id: 'log_proj_b_1',
          timestamp: now + 10,
          level: 'info',
          message: 'Secret project B message',
          source: 'host-agent',
          fields: {
            nodeId: 'host_1',
            projectId: 'proj_b',
            logKind: 'execution',
            executionId: 'exec_1',
          },
        },
        tenantId: 'local',
        nodeId: 'host_1',
        clientEventId: 'b1',
        payloadFingerprint: 'fp-b1',
      },
      {
        record: {
          id: 'log_lifecycle_1',
          timestamp: now + 20,
          level: 'info',
          message: 'Host agent connected to Gateway',
          source: 'host-agent',
          fields: {
            nodeId: 'host_1',
            logKind: 'lifecycle',
          },
        },
        tenantId: 'local',
        nodeId: 'host_1',
        clientEventId: 'l1',
        payloadFingerprint: 'fp-l1',
      },
    ]);

    const app = Fastify({ logger: false });
    registerEnvelopeMiddleware(app as unknown as Parameters<typeof registerEnvelopeMiddleware>[0], BASE_CONFIG);
    await registerLogRoutes(app as unknown as Parameters<typeof registerLogRoutes>[0]);
    await app.ready();

    const listRes = await app.inject({ method: 'GET', url: '/api/v1/logs?nodeId=host_1' });
    expect(listRes.statusCode).toBe(200);
    const listLogs = listRes.json().data.logs as Array<{ id: string; msg: string }>;
    expect(listLogs).toHaveLength(1);
    expect(listLogs[0]!.id).toBe('log_proj_a_1');
    expect(listLogs[0]!.msg).toBe('Real message A');

    const crossProjectById = await app.inject({ method: 'GET', url: '/api/v1/logs/log_proj_b_1' });
    expect(crossProjectById.statusCode, crossProjectById.body).toBe(404);

    const lifecycleById = await app.inject({ method: 'GET', url: '/api/v1/logs/log_lifecycle_1' });
    expect(lifecycleById.statusCode).toBe(404);

    const relatedRes = await app.inject({ method: 'GET', url: '/api/v1/logs/log_proj_a_1/related' });
    expect(relatedRes.statusCode).toBe(200);
    expect(relatedRes.json().data.logs).toHaveLength(0);

    const sumRes = await app.inject({
      method: 'POST',
      url: '/api/v1/logs/summarize',
      payload: { filters: { nodeId: 'host_1' }, groupBy: 'node' },
    });
    expect(sumRes.statusCode).toBe(200);
    expect(sumRes.json().data.summary.total).toBe(1);

    await app.close();
  });

  // case: S-421.5
  it('denies project-bearing logs without PROJECTS_READ or scope.projectId and suppresses global stats for tenant wildcard callers', async () => {
    const now = Date.now();
    await persistence.ingestCommittedBatch([
      {
        record: {
          id: 'sec_proj_a_1',
          timestamp: now,
          level: 'info',
          message: 'Tenant A project log',
          source: 'host-agent',
          fields: {
            tenantId: 'tenant_a',
            nodeId: 'host_1',
            projectId: 'proj_a',
            logKind: 'execution',
            executionId: 'exec_s1',
          },
        },
        tenantId: 'tenant_a',
        nodeId: 'host_1',
        clientEventId: 'sa1',
        payloadFingerprint: 'fp-sa1',
      },
      {
        record: {
          id: 'sec_lifecycle_1',
          timestamp: now + 5,
          level: 'info',
          message: 'Tenant A lifecycle log',
          source: 'host-agent',
          fields: {
            tenantId: 'tenant_a',
            nodeId: 'host_1',
            logKind: 'lifecycle',
          },
        },
        tenantId: 'tenant_a',
        nodeId: 'host_1',
        clientEventId: 'sl1',
        payloadFingerprint: 'fp-sl1',
      },
    ]);

    delete process.env.KB_PROJECT_ID;
    process.env.KB_SECURED_MODE = 'true';
    process.env.GATEWAY_INTERNAL_SECRET = 'test-secret';

    const app = Fastify({ logger: false });
    registerEnvelopeMiddleware(app as unknown as Parameters<typeof registerEnvelopeMiddleware>[0], BASE_CONFIG);
    await registerLogRoutes(app as unknown as Parameters<typeof registerLogRoutes>[0]);
    await app.ready();

    // Secured operator with LOGS_READ but WITHOUT PROJECTS_READ and WITHOUT projectId: must NOT see project-bearing execution logs.
    const limitedHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: 'op_1',
        namespaceId: 'tenant_a',
        tier: 'pro',
        permissions: [PERMISSIONS.USERS_READ, PERMISSIONS.LOGS_READ],
      },
      'test-secret',
    );
    const limitedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/logs?nodeId=host_1',
      headers: limitedHeaders,
    });
    expect(limitedRes.statusCode, limitedRes.body).toBe(200);
    expect(limitedRes.json().data.logs.map((l: { id: string }) => l.id)).toEqual(['sec_lifecycle_1']);
    expect(limitedRes.json().data.stats.persistence).toBeUndefined();

    // Tenant-scoped wildcard caller (no KB_PROJECT_ID): global persistence stats must still be suppressed.
    const tenantWildcardHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: 'owner_a',
        namespaceId: 'tenant_a',
        tier: 'enterprise',
        permissions: ['*'],
      },
      'test-secret',
    );
    const wildcardListRes = await app.inject({
      method: 'GET',
      url: '/api/v1/logs?nodeId=host_1',
      headers: tenantWildcardHeaders,
    });
    expect(wildcardListRes.statusCode, wildcardListRes.body).toBe(200);
    expect(wildcardListRes.json().data.stats.persistence).toBeUndefined();

    const wildcardStatsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/stats',
      headers: tenantWildcardHeaders,
    });
    expect(wildcardStatsRes.statusCode, wildcardStatsRes.body).toBe(200);
    expect(wildcardStatsRes.json().data.persistence).toBeUndefined();

    await app.close();
  });
});

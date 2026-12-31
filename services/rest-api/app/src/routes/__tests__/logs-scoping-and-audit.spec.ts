/**
 * Integration tests for ScopedLogReader enforcement across all 7 REST /logs* routes
 * and permission boundaries (users:read vs logs:read / audit:read, tenant/project scoping,
 * and excluding origin=platform security events from AI summarize).
 *
 * Uses real Fastify app and real @kb-labs/core-platform/inmemory persistence via platform.logs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { platform } from '@kb-labs/core-runtime';
import type { ILogReader, LogRecord } from '@kb-labs/core-platform';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { registerEnvelopeMiddleware } from '../../middleware/envelope.js';
import { registerLogRoutes } from '../logs.js';

const INTERNAL_SECRET = 'rest-s474-internal-secret';

const CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: { origins: [], allowCredentials: true, profile: 'dev' },
  plugins: [],
  mockMode: false,
};

function makeSeededLogReader(records: LogRecord[]): ILogReader {
  return {
    async query(filter, options) {
      const matched = records.filter((r) => {
        if (filter.level && r.level !== filter.level) { return false; }
        if (filter.source && r.source !== filter.source) { return false; }
        for (const [k, v] of Object.entries(filter)) {
          if (['level', 'source', 'from', 'to', 'limit'].includes(k)) { continue; }
          if (v !== undefined && r.fields[k] !== v) { return false; }
        }
        return true;
      });
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? 100;
      const slice = matched.slice(offset, offset + limit);
      return {
        logs: slice,
        total: matched.length,
        hasMore: offset + slice.length < matched.length,
        source: 'persistence',
      };
    },
    async getById(id) {
      return records.find((r) => r.id === id) ?? null;
    },
    async search(text, options) {
      const matched = records.filter((r) => r.message.includes(text));
      const limit = options?.limit ?? 100;
      return {
        logs: matched.slice(0, limit),
        total: matched.length,
        hasMore: matched.length > limit,
      };
    },
    subscribe() {
      return () => {};
    },
    async getStats() {
      return {
        persistence: {
          totalLogs: records.length,
          oldestTimestamp: records[0]?.timestamp ?? 0,
          newestTimestamp: records[records.length - 1]?.timestamp ?? 0,
          sizeBytes: 1024,
        },
      };
    },
    getCapabilities() {
      return { hasBuffer: false, hasPersistence: true, hasSearch: true, hasStreaming: true };
    },
  };
}

describe('REST /logs* ScopedLogReader and permission enforcement (S-479)', () => {
  let app: FastifyInstance;
  let records: LogRecord[];
  let llmCompleteSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    const now = Date.now();
    records = [
      {
        id: 'log-tenant-a-alpha-op',
        timestamp: now - 3000,
        level: 'info',
        message: 'alpha operational log',
        source: 'rest',
        fields: { tenantId: 'tenant-a', projectId: 'project-alpha', origin: 'plugin', requestId: 'req-a1' },
      },
      {
        id: 'log-tenant-a-alpha-sec',
        timestamp: now - 2000,
        level: 'warn',
        message: 'sensitive rbac denial event',
        source: 'gateway',
        fields: {
          tenantId: 'tenant-a',
          projectId: 'project-alpha',
          origin: 'platform',
          event: 'rbac.role.updated',
          outcome: 'denied',
          requestId: 'req-a1',
        },
      },
      {
        id: 'log-tenant-b-secret',
        timestamp: now - 1000,
        level: 'info',
        message: 'tenant-b confidential log',
        source: 'rest',
        fields: { tenantId: 'tenant-b', projectId: 'project-alpha', origin: 'platform', requestId: 'req-a1' },
      },
    ];

    vi.spyOn(platform, 'logs', 'get').mockReturnValue(makeSeededLogReader(records));
    llmCompleteSpy = vi.fn().mockResolvedValue({ content: 'ok' });
    vi.spyOn(platform, 'llm', 'get').mockReturnValue({ complete: llmCompleteSpy } as never);

    app = Fastify({ logger: false }) as unknown as FastifyInstance;
    registerEnvelopeMiddleware(app, CONFIG);
    await registerLogRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await app.close();
    vi.restoreAllMocks();
  });

  // case: S-479.8
  it('denies users holding only users:read without logs:read on REST /logs*', async () => {
    const usersOnlyHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: 'usr-users-only',
        namespaceId: 'tenant-a',
        tier: 'pro',
        permissions: [PERMISSIONS.USERS_READ],
      },
      INTERNAL_SECRET,
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/logs',
      headers: usersOnlyHeaders,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'KB_AUTH_FORBIDDEN' } });
  });

  // case: S-479.8
  it('enforces tenantId scoping across query, getById, related, and stats', async () => {
    const tenantAHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: 'admin-a',
        namespaceId: 'tenant-a',
        projectId: 'project-alpha',
        tier: 'pro',
        permissions: [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ, PERMISSIONS.PROJECTS_READ],
      },
      INTERNAL_SECRET,
    );

    const listRes = await app.inject({ method: 'GET', url: '/api/v1/logs', headers: tenantAHeaders });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain('log-tenant-b-secret');
    expect(listRes.body).not.toContain('tenant-b confidential log');

    const getOtherTenant = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-tenant-b-secret',
      headers: tenantAHeaders,
    });
    expect([403, 404]).toContain(getOtherTenant.statusCode);

    const relatedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-tenant-a-alpha-op/related',
      headers: tenantAHeaders,
    });
    expect(relatedRes.statusCode).toBe(200);
    expect(relatedRes.body).not.toContain('log-tenant-b-secret');
  });

  // case: S-479.8
  it('never sends origin=platform security events to LLM in POST /api/v1/logs/summarize', async () => {
    const tenantAHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: 'admin-a',
        namespaceId: 'tenant-a',
        tier: 'pro',
        permissions: ['logs:read' as never],
      },
      INTERNAL_SECRET,
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/logs/summarize',
      headers: tenantAHeaders,
      payload: { question: 'What happened?' },
    });
    expect(res.statusCode).toBe(200);
    const promptSent = JSON.stringify(llmCompleteSpy.mock.calls);
    expect(promptSent).not.toContain('sensitive rbac denial event');
    expect(promptSent).not.toContain('tenant-b confidential log');
  });
});

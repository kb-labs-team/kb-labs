import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { ManifestV3, PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import type { ExecutionBackend, ExecutionRequest } from '../../types.js';
import { mountRoutes } from '../route-mounter.js';
import { mountEventStreams } from '../../sse/channel-mounter.js';

function createCapturingBackend() {
  const requests: ExecutionRequest[] = [];
  const backend: ExecutionBackend = {
    execute: vi.fn(async (req: ExecutionRequest) => {
      requests.push(req);
      return { ok: true, data: { ok: true }, executionTimeMs: 1 };
    }),
    healthCheck: vi.fn(async () => ({ healthy: true })),
    shutdown: vi.fn(async () => {}),
    getStats: vi.fn(() => ({ totalExecutions: requests.length, activeExecutions: 0, successCount: requests.length, errorCount: 0, avgExecutionTimeMs: 1 })),
  } as unknown as ExecutionBackend;
  return { backend, requests };
}

describe('route-mounter and SSE security hardening', () => {
  it('strips x-internal-secret, propagates identity metadata, and fails closed in secured mode', async () => {
    const server = Fastify();
    const { backend, requests } = createCapturingBackend();
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@test/sec',
      version: '1.0.0',
      rest: {
        routes: [{ method: 'GET', path: '/items', handler: './rest/items.js#default' }],
      },
    };

    await mountRoutes(server, manifest, {
      backend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/api',
      securedMode: true,
      resolveIdentity: (req) =>
        req.headers.authorization === 'Bearer valid'
          ? {
              tenantId: 'tenant-1',
              projectId: 'proj-1',
              userId: 'user-1',
              mode: 'secured',
              securedMode: true,
              permissions: [],
            }
          : undefined,
    });

    const unauth = await server.inject({ method: 'GET', url: '/api/items' });
    expect(unauth.statusCode).toBe(401);
    expect(requests).toHaveLength(0);

    const ok = await server.inject({
      method: 'GET',
      url: '/api/items',
      headers: {
        authorization: 'Bearer valid',
        'x-internal-secret': 'super-secret-value',
        'x-tenant-id': 'spoofed-tenant',
      },
    });
    expect(ok.statusCode).toBe(200);
    const descriptor = requests[0]?.descriptor as PluginContextDescriptor;
    expect(descriptor.mode).toBe('secured');
    expect(descriptor.userId).toBe('user-1');
    expect(descriptor.tenantId).toBe('tenant-1');
    expect(descriptor.projectId).toBe('proj-1');
    expect(descriptor.hostContext.host).toBe('rest');
    if (descriptor.hostContext.host === 'rest') {
      expect(descriptor.hostContext.securedMode).toBe(true);
      expect(descriptor.hostContext.headers?.['x-internal-secret']).toBeUndefined();
      expect(descriptor.hostContext.tenantId).toBe('tenant-1');
    }

    await server.close();
  });

  it('fails closed on SSE streams in secured mode and ignores raw x-tenant-id header', async () => {
    const server = Fastify();
    const { backend, requests } = createCapturingBackend();
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@test/sse-sec',
      version: '1.0.0',
      permissions: {
        platform: {
          activity: { read: true, publish: true },
          analyticsRead: { types: ['llm.completion.completed'], payload: true },
        },
      },
      sse: {
        streams: [{ path: '/events', handler: './rest/events.js#default' }],
      },
    };

    await mountEventStreams(server, manifest, {
      backend,
      logger: new NoOpLogger(),
      serviceId: 'rest',
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/api',
      securedMode: true,
      resolveIdentity: () => undefined,
    });

    const unauth = await server.inject({
      method: 'GET',
      url: '/api/events',
      headers: { 'x-tenant-id': 'spoofed' },
    });
    expect(unauth.statusCode).toBe(401);
    expect(requests).toHaveLength(0);

    await server.close();
  });
});

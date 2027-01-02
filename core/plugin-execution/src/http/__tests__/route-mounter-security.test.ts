import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, serializeError } from '@kb-labs/core-platform';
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

describe('S-381.9 — route-mounter error stack hygiene', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function invokeFailingRoute(
    envOverrides: Record<string, string | undefined>,
    opts: { identitySecuredMode?: boolean; throwInExecute?: boolean } = {},
  ) {
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_DEPLOYMENT_MODE', '');
    vi.stubEnv('KB_TOPOLOGY', '');
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('NODE_ENV', 'test');
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v !== undefined) {
        vi.stubEnv(k, v);
      }
    }
    const server = Fastify();
    const producerErr = new Error('internal boom detail');
    producerErr.stack = 'Error: internal boom detail\n    at /secret/path/handler.ts:42:7';
    const envelope = createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
      message: 'Unexpected failure.',
      correlationId: 'req-stack-test',
    });
    const isIdentitySecured = opts.identitySecuredMode ?? envOverrides.KB_SECURED_MODE === 'true';
    const backend: ExecutionBackend = {
      execute: vi.fn(async () => {
        if (opts.throwInExecute) {
          throw Object.assign(new Error(envelope.message), envelope, {
            error: serializeError(producerErr),
          });
        }
        return {
          ok: false,
          error: { ...envelope, error: serializeError(producerErr) },
          executionTimeMs: 1,
        };
      }),
      healthCheck: vi.fn(async () => ({ healthy: true })),
      shutdown: vi.fn(async () => {}),
      getStats: vi.fn(() => ({ totalExecutions: 1, activeExecutions: 0, successCount: 0, errorCount: 1, avgExecutionTimeMs: 1 })),
    } as unknown as ExecutionBackend;
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@test/stack',
      version: '1.0.0',
      rest: {
        routes: [{ method: 'GET', path: '/boom', handler: './rest/boom.js#default' }],
      },
    };
    await mountRoutes(server, manifest, {
      backend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/api',
      resolveIdentity: () => ({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        userId: 'user-1',
        mode: isIdentitySecured ? 'secured' : 'local',
        securedMode: isIdentitySecured,
        permissions: [],
      }),
    });
    try {
      return await server.inject({ method: 'GET', url: '/api/boom', headers: { 'x-request-id': 'req-stack-test' } });
    } finally {
      await server.close();
    }
  }

  // case: S-381.9
  it.each([
    { label: 'KB_SECURED_MODE=true', env: { KB_SECURED_MODE: 'true' } },
    { label: 'KB_SECURED_MODE=1', env: { KB_SECURED_MODE: '1' } },
    { label: 'KB_DEPLOYMENT_MODE=secured', env: { KB_DEPLOYMENT_MODE: 'secured' } },
    { label: 'KB_DEPLOYMENT_MODE=cloud', env: { KB_DEPLOYMENT_MODE: 'cloud' } },
    { label: 'KB_TOPOLOGY=secured', env: { KB_TOPOLOGY: 'secured' } },
    { label: 'KB_TOPOLOGY=cloud', env: { KB_TOPOLOGY: 'cloud' } },
    { label: 'GATEWAY_INTERNAL_SECRET set', env: { GATEWAY_INTERNAL_SECRET: 'secret-value' } },
    { label: 'NODE_ENV=production', env: { NODE_ENV: 'production' } },
  ])('omits cause stack trace from HTTP error envelopes when $label', async ({ env }) => {
    const res = await invokeFailingRoute(env);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('/secret/path/handler.ts');
    const body = res.json() as { ok: false; error: { cause?: string } };
    expect(body.ok).toBe(false);
    expect(body.error.cause).toBeUndefined();
  });

  // case: S-381.9
  it('omits cause stack trace when resolveIdentity marks request securedMode even if options.securedMode and env are unset', async () => {
    const resResult = await invokeFailingRoute({}, { identitySecuredMode: true });
    expect(resResult.statusCode).toBe(500);
    expect(resResult.body).not.toContain('/secret/path/handler.ts');
    expect((resResult.json() as { error: { cause?: string } }).error.cause).toBeUndefined();

    const resThrown = await invokeFailingRoute({}, { identitySecuredMode: true, throwInExecute: true });
    expect(resThrown.statusCode).toBe(500);
    expect(resThrown.body).not.toContain('/secret/path/handler.ts');
    expect((resThrown.json() as { error: { cause?: string } }).error.cause).toBeUndefined();
  });

  // case: S-381.9
  it('preserves cause stack trace in non-production local mode for developer diagnostics', async () => {
    const res = await invokeFailingRoute({});
    expect(res.statusCode).toBe(500);
    const body = res.json() as { ok: false; error: { cause?: string } };
    expect(body.ok).toBe(false);
    expect(body.error.cause).toContain('/secret/path/handler.ts:42:7');
  });
});

import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { ProjectRoutingError, registerProjectRoutes, type ProjectRouting } from '../project-routing.js';

const PROJECT_SERVICES = [{ serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' }];

describe('Gateway passive routing & RBAC for execution/workers (S-476)', () => {
  let app: FastifyInstance | undefined;
  let upstream: Server | undefined;

  afterEach(async () => {
    await app?.close();
    await new Promise<void>((resolve) => {
      if (!upstream) { resolve(); return; }
      upstream.closeAllConnections();
      upstream.close(() => resolve());
    });
    app = undefined;
    upstream = undefined;
  });

  async function setup(options: {
    runtimeState: 'ready' | 'stopped';
    unknownProject?: boolean;
    permissions?: string[];
  }) {
    const seen: Array<{ method?: string; url?: string }> = [];
    upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { schema: 'kb.execution.workers/1', runtimeState: 'ready', runtimeGeneration: 'gen-live', workers: [] } }));
      });
    });
    await new Promise<void>((resolve) => { upstream!.listen(0, '127.0.0.1', resolve); });
    const port = (upstream.address() as { port: number }).port;

    const acquire = vi.fn(async () => {
      throw new Error('acquire() must not be called for passive lookup');
    });
    const acquireIfReady = vi.fn(async (projectId: string) => {
      if (options.unknownProject) {
        throw new ProjectRoutingError(createErrorEnvelope('KB_PROJECT_UNKNOWN', { details: { path: projectId } }));
      }
      if (options.runtimeState !== 'ready') {
        return { status: 'inactive' as const, runtimeState: options.runtimeState };
      }
      return {
        status: 'ready' as const,
        upstream: {
          host: '127.0.0.1',
          port,
          headers: { 'x-kb-runtime-token': 'tok' },
          release: () => undefined,
        },
      };
    });
    const projectRouting: ProjectRouting = {
      acquire,
      acquireIfReady,
      status: () => ({ limit: 4, active: 0, runtimes: [] }),
    };

    const resolveProjectService = vi.fn(async () => ({
      baseUrl: `http://127.0.0.1:${port}`,
      pathPrefix: '/rest',
      headers: { 'x-kb-runtime-token': 'tok' },
      release: () => undefined,
    }));

    const pdp = {
      check: vi.fn(),
      enumeratePermissions: vi.fn(),
      checkPermission: vi.fn(),
      enumerateScopedPermissions: vi.fn(async () => ({
        permissions: options.permissions ?? [],
        policyRevision: 1,
      })),
    };

    app = Fastify();
    app.addHook('onRequest', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'u-1',
        namespaceId: 'ns-1',
        tier: 'pro',
        permissions: options.permissions ?? [],
      };
    });
    await registerProjectRoutes(
      app,
      PROJECT_SERVICES,
      { resolveProjectService },
      5_000,
      { authEnabled: true },
      undefined,
      {
        pdp,
        internalSecret: 'gw-exec-workers-secret',
        projectRouting,
      },
    );
    await app.ready();
    return { app, seen, acquire, acquireIfReady, resolveProjectService };
  }

  // case: S-476.1
  it('returns passive stopped snapshot without starting runtime and 404 for unknown project', async () => {
    const stopped = await setup({
      runtimeState: 'stopped',
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ],
    });
    const res = await stopped.app.inject({
      method: 'GET',
      url: '/api/v1/projects/prj_cold/rest/execution/workers',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      schema: 'kb.execution.workers/1',
      projectId: 'prj_cold',
      runtimeState: 'stopped',
      runtimeGeneration: null,
      mode: 'unavailable',
      workers: [],
    });
    expect(stopped.acquireIfReady).toHaveBeenCalledWith('prj_cold');
    expect(stopped.resolveProjectService).not.toHaveBeenCalled();
    expect(stopped.acquire).not.toHaveBeenCalled();
    await stopped.app.close();
    app = undefined;

    const unknown = await setup({
      runtimeState: 'stopped',
      unknownProject: true,
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ],
    });
    const notFound = await unknown.app.inject({
      method: 'GET',
      url: '/api/v1/projects/prj_missing/rest/execution/workers',
    });
    expect(notFound.statusCode).toBe(404);
    expect(unknown.resolveProjectService).not.toHaveBeenCalled();
  });

  // case: S-476.3
  // case: S-476.4
  it('rejects recycle and stale-generation warm passively on stopped runtime with 409', async () => {
    const ctx = await setup({
      runtimeState: 'stopped',
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE],
    });
    const recycle = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/worker_1/recycle',
      payload: { runtimeGeneration: 'gen-old' },
    });
    expect(recycle.statusCode).toBe(409);
    expect(recycle.json().error.code).toBe('WORKER_STATE_CONFLICT');
    expect(ctx.resolveProjectService).not.toHaveBeenCalled();

    const staleHeaderWarm = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/warm',
      headers: { 'x-kb-runtime-generation': 'gen-old' },
      payload: { runtimeGeneration: 'gen-old' },
    });
    expect(staleHeaderWarm.statusCode).toBe(409);
    expect(staleHeaderWarm.json().error.code).toBe('WORKER_STATE_CONFLICT');
    expect(ctx.resolveProjectService).not.toHaveBeenCalled();

    // Body-only stale generation MUST also reject passively without starting the runtime.
    const staleBodyWarm = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/warm',
      payload: { runtimeGeneration: 'gen-old' },
    });
    expect(staleBodyWarm.statusCode).toBe(409);
    expect(staleBodyWarm.json().error.code).toBe('WORKER_STATE_CONFLICT');
    expect(ctx.resolveProjectService).not.toHaveBeenCalled();

    // Conflicting header vs body generation fails with 409 WORKER_STATE_CONFLICT.
    const conflictingWarm = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/warm',
      headers: { 'x-kb-runtime-generation': 'gen-a' },
      payload: { runtimeGeneration: 'gen-b' },
    });
    expect(conflictingWarm.statusCode).toBe(409);
    expect(conflictingWarm.json().error.code).toBe('WORKER_STATE_CONFLICT');
    expect(ctx.resolveProjectService).not.toHaveBeenCalled();

    // Malformed JSON fails with 400 KB_RUNTIME_INPUT_INVALID without starting the runtime.
    const malformedWarm = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/warm',
      headers: { 'content-type': 'application/json' },
      payload: '{bad json',
    });
    expect(malformedWarm.statusCode).toBe(400);
    expect(malformedWarm.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');
    expect(ctx.resolveProjectService).not.toHaveBeenCalled();

    // Explicit warm without generation header or body starts the runtime.
    const explicitWarm = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/warm',
      payload: {},
    });
    expect(explicitWarm.statusCode).toBe(200);
    expect(ctx.resolveProjectService).toHaveBeenCalledWith('prj_cold', 'rest');
  });

  // case: S-476.2
  it('forwards GET directly via acquireIfReady lease when runtime is ready', async () => {
    const ctx = await setup({
      runtimeState: 'ready',
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ],
    });
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/prj_hot/rest/execution/workers',
    });
    expect(res.statusCode).toBe(200);
    expect(ctx.seen).toEqual([{ method: 'GET', url: '/rest/api/v1/execution/workers' }]);
    expect(ctx.resolveProjectService).not.toHaveBeenCalled();
  });

  // case: S-476.5
  it('denies callers lacking PLATFORM_SETTINGS_READ/WRITE without invoking acquireIfReady', async () => {
    const ctx = await setup({
      runtimeState: 'stopped',
      permissions: [PERMISSIONS.PROJECTS_READ],
    });
    const getRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/projects/prj_cold/rest/execution/workers',
    });
    expect(getRes.statusCode).toBe(403);
    expect(ctx.acquireIfReady).not.toHaveBeenCalled();

    const readOnly = await setup({
      runtimeState: 'stopped',
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ],
    });
    const postRes = await readOnly.app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_cold/rest/execution/workers/warm',
      payload: {},
    });
    expect(postRes.statusCode).toBe(403);
    expect(readOnly.resolveProjectService).not.toHaveBeenCalled();
  });
});

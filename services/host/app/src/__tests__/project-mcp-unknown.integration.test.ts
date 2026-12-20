import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorEnvelopeError } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createProjectRegistry, requireProjectContext } from '@kb-labs/core-project-registry';
import { registerProjectRoutes } from '@kb-labs/gateway-app';
import { createProjectRouting } from '../project-runtime/routing.js';
import type { ProjectRuntimeManager } from '../project-runtime/manager.js';

describe('unknown project MCP and CLI context handling', () => {
  let app: FastifyInstance | undefined;
  let kbHome: string | undefined;
  let projectARoot: string | undefined;
  let unregisteredDir: string | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    if (kbHome) { await rm(kbHome, { recursive: true, force: true }); kbHome = undefined; }
    if (projectARoot) { await rm(projectARoot, { recursive: true, force: true }); projectARoot = undefined; }
    if (unregisteredDir) { await rm(unregisteredDir, { recursive: true, force: true }); unregisteredDir = undefined; }
  });

  // case: S-196.9
  it('returns KB_PROJECT_UNKNOWN for an unregistered project MCP endpoint and directory without starting a runtime or falling back', async () => {
    kbHome = await mkdtemp(join(tmpdir(), 'kb-s196-home-'));
    projectARoot = await realpath(await mkdtemp(join(tmpdir(), 'kb-s196-project-a-')));
    unregisteredDir = await realpath(await mkdtemp(join(tmpdir(), 'kb-s196-unregistered-')));

    // Register Project A so any fallback to the first registered project would be caught.
    const registry = createProjectRegistry({ root: kbHome });
    const { project: projectA } = await registry.add(projectARoot);
    expect(projectA.id).toBeTruthy();

    let acquireCalls = 0;
    const manager: Pick<ProjectRuntimeManager, 'acquire' | 'status'> = {
      async acquire() {
        acquireCalls += 1;
        throw new Error('Must not acquire a runtime for an unregistered project ID');
      },
      status() {
        return { limit: 4, active: 0, runtimes: [] };
      },
    };
    const routing = createProjectRouting({
      registry,
      manager: manager as ProjectRuntimeManager,
      logger: new NoOpLogger(),
    });

    app = Fastify();
    await registerProjectRoutes(
      app,
      [{ serviceId: 'mcp', rewritePrefix: '/', healthCheck: '/health' }],
      {
        async resolveProjectService(projectId: string) {
          const upstream = await routing.acquire(projectId);
          return {
            baseUrl: `http://${upstream.host}:${upstream.port}`,
            pathPrefix: '/mcp',
            headers: upstream.headers,
            release: upstream.release,
          };
        },
      },
    );
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_unregistered_missing/mcp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

    expect(acquireCalls).toBe(0);
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    const body = response.json() as { ok: boolean; error?: { code?: string; hint?: string }; result?: unknown };
    expect(body.ok).toBe(false);
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe('KB_PROJECT_UNKNOWN');
    expect(body.error?.hint).toMatch(/kb project add|project/i);

    // Positive control: registered Project A resolves to its own root.
    expect((await registry.findContainingPath(projectARoot))?.project.id).toBe(projectA.id);

    // Unregistered working directory returns typed KB_PROJECT_UNKNOWN with registration/directory hint.
    let cliError: unknown;
    try {
      const resolved = await registry.findContainingPath(unregisteredDir);
      requireProjectContext(resolved?.project.root, unregisteredDir);
    } catch (error) {
      cliError = error;
    }
    expect(cliError).toBeInstanceOf(ErrorEnvelopeError);
    if (cliError instanceof ErrorEnvelopeError) {
      expect(cliError.envelope.code).toBe('KB_PROJECT_UNKNOWN');
      expect(cliError.envelope.hint).toMatch(/kb project add|cd/i);
    }
  });
});

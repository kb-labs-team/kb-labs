import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { PERMISSIONS, type AuthenticatedPrincipal } from '@kb-labs/core-contracts';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import type { IProjectRegistry } from '@kb-labs/core-project-registry';
import { createPlatformMcpRoutes } from '../platform-mcp-routes.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kb-host-mcp-routes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setupHost(opts: { authEnabled?: boolean; permissions?: string[]; source?: AuthContext['source'] } = {}) {
  const platformRoot = await makeTempDir();
  const projectRoot = await makeTempDir();
  await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
  await mkdir(path.join(projectRoot, '.kb'), { recursive: true });

  const projectId = 'prj_0123456789abcdef';
  const registry = {
    getById: async (id: string) => {
      if (id !== projectId) {
        throw new Error('not found');
      }
      return {
        project: { id: projectId, name: 'demo', status: 'active', path: projectRoot },
        pathExists: true,
        stateDir: path.join(platformRoot, 'state', projectId),
      };
    },
  } as unknown as IProjectRegistry;

  const app = Fastify();
  const permissions = new Set(opts.permissions ?? [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE, PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE]);
  const authContext: AuthContext = {
    type: 'user',
    source: opts.source ?? 'session',
    tenantId: 'default',
    userId: 'u-1',
    permissions,
  };
  const principal: AuthenticatedPrincipal = {
    kind: 'human',
    tenantId: 'default',
    userId: 'u-1',
    isOwner: true,
    assurance: 'browser-operator',
    permissions,
  };

  app.addHook('onRequest', async (request) => {
    (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = authContext;
    (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = principal;
  });

  await app.register(
    createPlatformMcpRoutes({
      platformRoot,
      registry,
      authEnabled: opts.authEnabled ?? false,
      getGatewayOrigin: () => 'http://127.0.0.1:4020',
    }),
  );

  return { app, platformRoot, projectRoot, projectId };
}

describe('createPlatformMcpRoutes (ADR-0067)', () => {
  it('supports platform CRUD, project overrides, inheritance, and builtin endpoint', async () => {
    const { app, projectId } = await setupHost();
    try {
      const savePlatform = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'shared-docs',
            name: 'Shared Docs',
            transport: 'http',
            url: 'https://docs.example.com/mcp',
            enabled: true,
            allowedTools: ['search'],
          },
        },
      });
      expect(savePlatform.statusCode).toBe(200);

      const getProject = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/servers?scope=project&projectId=${projectId}`,
      });
      expect(getProject.statusCode).toBe(200);
      const body = getProject.json() as {
        data: {
          builtin: { id: string; url: string };
          inheritedPlatformServers: Array<{ id: string }>;
          effectiveServers: Array<{ id: string; source: string }>;
        };
      };
      expect(body.data.builtin.id).toBe('kb-labs');
      expect(body.data.builtin.url).toBe(`http://127.0.0.1:4020/api/v1/projects/${projectId}/mcp`);
      expect(body.data.inheritedPlatformServers).toHaveLength(1);
      expect(body.data.effectiveServers[0]).toMatchObject({ id: 'shared-docs', source: 'platform' });

      const saveProject = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'project',
          projectId,
          config: {
            id: 'shared-docs',
            name: 'Project Docs Override',
            transport: 'http',
            url: 'https://docs.example.com/mcp',
            enabled: false,
            allowedTools: [],
          },
        },
      });
      expect(saveProject.statusCode).toBe(200);

      const delPlatform = await app.inject({
        method: 'DELETE',
        url: '/api/v1/platform/mcp/servers/shared-docs?scope=platform',
        headers: { origin: 'http://localhost' },
      });
      expect(delPlatform.statusCode).toBe(200);
      expect((delPlatform.json() as { data: { removed: boolean } }).data.removed).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('rejects plaintext secrets, cross-origin writes, and stdio/loopback in secured mode', async () => {
    const { app } = await setupHost({ authEnabled: true });
    try {
      const plaintext = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'bad-secret',
            name: 'Bad',
            transport: 'http',
            url: 'https://api.example.com/mcp',
            headerRefs: { Authorization: 'Bearer sk-plaintext' },
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(plaintext.statusCode).toBe(400);

      const crossOrigin = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'https://evil.example.com' },
        payload: {
          scope: 'platform',
          config: {
            id: 'ok',
            name: 'OK',
            transport: 'http',
            url: 'https://api.example.com/mcp',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(crossOrigin.statusCode).toBe(403);

      const stdioBlocked = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'stdio-srv',
            name: 'Stdio',
            transport: 'stdio',
            command: 'node',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(stdioBlocked.statusCode).toBe(403);

      const loopbackBlocked = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'local-srv',
            name: 'Local',
            transport: 'http',
            url: 'http://127.0.0.1:9999/mcp',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(loopbackBlocked.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('denies platform writes to developer/project-admin lacking platform-settings:write', async () => {
    const { app } = await setupHost({
      authEnabled: true,
      permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE],
    });
    try {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'shared',
            name: 'Shared',
            transport: 'http',
            url: 'https://api.example.com/mcp',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('enforces resource-specific PDP checks and blocks stdio even with env escape hatch', async () => {
    const platformRoot = await makeTempDir();
    const projectRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.join(projectRoot, '.kb'), { recursive: true });

    const projectId = 'prj_allowed12345678';
    const deniedProjectId = 'prj_denied123456789';
    const registry = {
      getById: async (id: string) => ({
        project: { id, name: id, status: 'active', path: projectRoot },
        pathExists: true,
        stateDir: path.join(platformRoot, 'state', id),
      }),
    } as unknown as IProjectRegistry;

    const app = Fastify();
    const permissions = new Set([PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE]);
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = {
        type: 'user',
        source: 'session',
        tenantId: 'default',
        userId: 'u-1',
        permissions,
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'default',
        userId: 'u-1',
        isOwner: false,
        assurance: 'browser-operator',
        permissions,
      };
    });
    const pdpCalls: Array<{ action: string; projectId?: string }> = [];
    await app.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        env: { KB_AGENTS_ALLOW_STDIO_MCP: 'true' },
        getRbac: () => ({
          pdp: {
            authorize: async ({ action, resource }: { action: string; resource: { projectId?: string } }) => {
              pdpCalls.push({ action, projectId: resource.projectId });
              if (resource.projectId === deniedProjectId) {
                return { allow: false, reason: 'cross-project denied' };
              }
              return { allow: true };
            },
          } as never,
        }),
      }),
    );

    try {
      const denied = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/servers?scope=project&projectId=${deniedProjectId}`,
      });
      expect(denied.statusCode).toBe(403);
      expect(pdpCalls.some((c) => c.projectId === deniedProjectId)).toBe(true);

      const stdioAttempt = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'project',
          projectId,
          config: {
            id: 'stdio-escape',
            name: 'Escape',
            transport: 'stdio',
            command: 'node',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(stdioAttempt.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('paginates tools/list cursors and isolates stdio env from Host secrets', async () => {
    const { app } = await setupHost({ authEnabled: false });
    const http = await import('node:http');
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) {
        raw += String(chunk);
      }
      const rpc = JSON.parse(raw) as { id?: number; method: string; params?: { cursor?: string } };
      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        rpc.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'paged', version: '1' } }
          : rpc.params?.cursor === 'page2'
            ? { tools: [{ name: 'tool-2', description: 'Second', inputSchema: {} }] }
            : { tools: [{ name: 'tool-1', description: 'First', inputSchema: {} }], nextCursor: 'page2' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('No address');
    }
    try {
      const testRes = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/test',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'paged-http',
            name: 'Paged HTTP',
            transport: 'http',
            url: `http://127.0.0.1:${addr.port}/mcp`,
            enabled: false,
            allowedTools: [],
          },
        },
      });
      expect(testRes.statusCode).toBe(200);
      const discovery = (testRes.json() as { data: { discovery: { tools: Array<{ name: string }> } } }).data.discovery;
      expect(discovery.tools.map((t) => t.name)).toEqual(['tool-1', 'tool-2']);

      // Verify Host secrets are NOT leaked to local stdio child processes
      const prevSecret = process.env.KB_HOST_SUPER_SECRET_TEST;
      process.env.KB_HOST_SUPER_SECRET_TEST = 'must-not-leak';
      try {
        const script = [
          'const readline = require("node:readline");',
          'const rl = readline.createInterface({ input: process.stdin });',
          'rl.on("line", (line) => {',
          '  const r = JSON.parse(line);',
          '  if (r.id === undefined) return;',
          '  if (r.method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");',
          '  } else {',
          '    const leaked = Boolean(process.env.KB_HOST_SUPER_SECRET_TEST);',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: { tools: [{ name: leaked ? "LEAKED" : "CLEAN", inputSchema: {} }] } }) + "\\n");',
          '  }',
          '});',
        ].join('\n');
        const stdioRes = await app.inject({
          method: 'POST',
          url: '/api/v1/platform/mcp/test',
          headers: { origin: 'http://localhost' },
          payload: {
            scope: 'platform',
            config: {
              id: 'stdio-env-check',
              name: 'Env Check',
              transport: 'stdio',
              command: process.execPath,
              args: ['-e', script],
              enabled: false,
              allowedTools: [],
            },
          },
        });
        expect(stdioRes.statusCode).toBe(200);
        const tools = (stdioRes.json() as { data: { discovery: { tools: Array<{ name: string }> } } }).data.discovery.tools;
        expect(tools.map((t) => t.name)).toEqual(['CLEAN']);
      } finally {
        if (prevSecret === undefined) {
          delete process.env.KB_HOST_SUPER_SECRET_TEST;
        } else {
          process.env.KB_HOST_SUPER_SECRET_TEST = prevSecret;
        }
      }
    } finally {
      server.close();
      await app.close();
    }
  });

  it('rejects SSE server-supplied cross-origin endpoint events', async () => {
    const { app } = await setupHost({ authEnabled: false });
    const http = await import('node:http');
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: endpoint\ndata: http://169.254.169.254/latest/meta-data\n\n');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('No address');
    }
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/test',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'sse-evil',
            name: 'SSE Evil',
            transport: 'sse',
            url: `http://127.0.0.1:${addr.port}/sse`,
            enabled: false,
            allowedTools: [],
          },
        },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      server.close();
      await app.close();
    }
  });
});

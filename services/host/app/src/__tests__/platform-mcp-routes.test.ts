import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS, type AuthenticatedPrincipal } from '@kb-labs/core-contracts';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import type { IProjectRegistry } from '@kb-labs/core-project-registry';
import { authorizeMcpProposalActor, createPlatformMcpRoutes } from '../platform-mcp-routes.js';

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
  const permissions = opts.permissions ?? [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE, PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE, PERMISSIONS.ACCOUNT_WRITE];
  const authContext: AuthContext = {
    type: 'user',
    source: opts.source ?? 'browser-session',
    namespaceId: 'default',
    tier: 'pro',
    userId: 'u-1',
    permissions,
  };
  const principal: AuthenticatedPrincipal = {
    kind: 'human',
    tenantId: 'default',
    userId: 'u-1',
    isOwner: true,
    assurance: 'browser-operator',
  };

  app.addHook('onRequest', async (request) => {
    (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = authContext;
    (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = principal;
  });

  const mockActivity = {
    execute: vi.fn(async (_ctx: unknown, op: string) => {
      if (op === 'activity.create') {
        return { id: 'act-test-1', version: 1 };
      }
      if (op === 'activity.interaction.open') {
        return { id: 'int-test-1', operatorOnly: true };
      }
      return { records: [] };
    }),
  };

  await app.register(
    createPlatformMcpRoutes({
      platformRoot,
      registry,
      authEnabled: opts.authEnabled ?? false,
      activity: mockActivity as never,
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
    const permissions = [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE];
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'default',
    tier: 'pro',
        userId: 'u-1',
        permissions,
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'default',
        userId: 'u-1',
        isOwner: false,
        assurance: 'browser-operator',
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

  // case: S-374.18
  it.each([401, 403])('reports upstream HTTP %i without expiring the Studio session or exposing response details', async (status) => {
    const { app } = await setupHost({ authEnabled: false });
    const http = await import('node:http');
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'text/plain', 'www-authenticate': 'Bearer secret-challenge' });
      res.end('secret-upstream-response');
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') { throw new Error('No address'); }
    try {
      const result = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/test',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'platform',
          config: {
            id: 'auth-test', name: 'Auth test', transport: 'http',
            url: `http://127.0.0.1:${addr.port}/mcp`, enabled: false, allowedTools: [],
          },
        },
      });
      expect(result.statusCode).toBe(503);
      expect(result.json().error.code).toBe('KB_SERVICE_UNAVAILABLE');
      expect(result.json().error.message).toMatch(/authorize.*MCP|MCP.*permissions/i);
      expect(result.body).not.toContain('secret-upstream-response');
      expect(result.body).not.toContain('secret-challenge');
    } finally {
      await app.close();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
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

  // case: S-430.1, S-430.2, S-430.3
  it('supports user-scoped additive CRUD, 409 shared ID conflict, policy toggle, and blocks PAT callers', async () => {
    const { app, projectId } = await setupHost({ authEnabled: false });
    try {
      // Seed a platform server
      const addPlatform = await app.inject({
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
            allowedTools: [],
          },
        },
      });
      expect(addPlatform.statusCode).toBe(200);

      // Personal server collision with shared ID -> 409 KB_CONFIG_CONFLICT
      const conflict = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'user',
          projectId,
          config: {
            id: 'shared-docs',
            name: 'My Shadow Attempt',
            transport: 'http',
            url: 'https://personal.example.com/mcp',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(conflict.statusCode).toBe(409);

      // Unique personal server succeeds
      const saveUser = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'user',
          projectId,
          config: {
            id: 'my-notes',
            name: 'My Notes',
            transport: 'http',
            url: 'https://notes.example.com/mcp',
            enabled: true,
            allowedTools: ['search'],
          },
        },
      });
      expect(saveUser.statusCode).toBe(200);

      // Disable personal servers via policy
      const disablePolicy = await app.inject({
        method: 'PATCH',
        url: '/api/v1/platform/mcp/policy',
        headers: { origin: 'http://localhost' },
        payload: { allowUserMcpServers: false },
      });
      expect(disablePolicy.statusCode).toBe(200);
      expect(disablePolicy.json().data.mcpPolicy.allowUserMcpServers).toBe(false);

      // P1 #3: GET returns 403 when policy is off (per S-430.1)
      const listDisabled = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/servers?scope=user&projectId=${projectId}`,
      });
      expect(listDisabled.statusCode).toBe(403);

      // Re-enable policy and verify personal GET never leaks inheritedPlatformServers or effectiveServers (P1 #3)
      const enablePolicy = await app.inject({
        method: 'PATCH',
        url: '/api/v1/platform/mcp/policy',
        headers: { origin: 'http://localhost' },
        payload: { allowUserMcpServers: true },
      });
      expect(enablePolicy.statusCode).toBe(200);
      const listEnabled = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/servers?scope=user&projectId=${projectId}`,
      });
      expect(listEnabled.statusCode).toBe(200);
      expect(listEnabled.json().data.inheritedPlatformServers).toBeUndefined();
      expect(listEnabled.json().data.effectiveServers).toBeUndefined();
      expect(listEnabled.json().data.sharedServerIds).toContain('shared-docs');
      expect(listEnabled.json().data.canMintTokens).toBe(true);
      if (listEnabled.json().data.builtin) {
        expect(listEnabled.json().data.builtin.url).toContain(`/api/v1/projects/${projectId}/mcp`);
      }

      // P1 #1: Personal connections cannot reference host environment variables or header refs
      const secretRefBlocked = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'user',
          projectId,
          config: {
            id: 'my-secret-ref',
            name: 'Secret Ref',
            transport: 'http',
            url: 'https://personal.example.com/mcp',
            headerRefs: { Authorization: '${KB_MCP_HOST_SECRET}' },
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(secretRefBlocked.statusCode).toBe(403);

      const secretRefTestBlocked = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/test',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'user',
          projectId,
          config: {
            id: 'my-secret-ref',
            name: 'Secret Ref',
            transport: 'http',
            url: 'https://personal.example.com/mcp',
            headerRefs: { Authorization: '${KB_MCP_HOST_SECRET}' },
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(secretRefTestBlocked.statusCode).toBe(403);

      // Disable again to verify PUT fails closed with 403
      await app.inject({
        method: 'PATCH',
        url: '/api/v1/platform/mcp/policy',
        headers: { origin: 'http://localhost' },
        payload: { allowUserMcpServers: false },
      });

      // PUT fails closed with 403 when policy is off
      const blockedWrite = await app.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'user',
          projectId,
          config: {
            id: 'my-other',
            name: 'Blocked',
            transport: 'http',
            url: 'https://blocked.example.com/mcp',
            enabled: true,
            allowedTools: [],
          },
        },
      });
      expect(blockedWrite.statusCode).toBe(403);
    } finally {
      await app.close();
    }

    // Delegated PAT cannot read or write personal MCP servers
    const pat = await setupHost({ authEnabled: true, source: 'api-token', permissions: ['*'] });
    try {
      const patGet = await pat.app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/servers?scope=user&projectId=${pat.projectId}`,
      });
      expect(patGet.statusCode).toBe(403);
    } finally {
      await pat.app.close();
    }
  });

  // case: S-429.1, S-429.2, S-429.3, S-429.4
  it('enforces stored proposal scope/tenant on approve/decline and rejects cross-scope and PAT approvals', async () => {
    const admin = await setupHost({
      authEnabled: false,
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE],
    });
    const platformProposalRes = await admin.app.inject({
      method: 'POST',
      url: '/api/v1/platform/mcp/proposals',
      headers: { origin: 'http://localhost' },
      payload: {
        scope: 'platform',
        operation: 'add',
        serverId: 'plat-linear',
        reason: 'Team issue tracker',
        config: {
          id: 'plat-linear',
          name: 'Platform Linear',
          transport: 'http',
          url: 'https://1.1.1.1/mcp',
          enabled: true,
          allowedTools: ['list_issues'],
        },
      },
    });
    expect(platformProposalRes.statusCode).toBe(200);
    const platformProposalId = platformProposalRes.json().data.proposal.proposalId as string;
    const platformRoot = admin.platformRoot;
    await admin.app.close();

    // Project-only admin trying to approve a platform proposal by spoofing body.scope='project' -> 403!
    const projAdminApp = Fastify();
    const projectOnlyPerms = [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE];
    projAdminApp.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'default',
        tier: 'pro',
        userId: 'proj-admin',
        permissions: projectOnlyPerms,
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'default',
        userId: 'proj-admin',
        isOwner: false,
        assurance: 'browser-operator',
      };
    });
    await projAdminApp.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry: { getById: async () => { throw new Error('unused'); } } as unknown as IProjectRegistry,
        authEnabled: true,
      }),
    );
    try {
      const spoofed = await projAdminApp.inject({
        method: 'POST',
        url: `/api/v1/platform/mcp/proposals/${platformProposalId}/approve`,
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId: 'prj_0123456789abcdef' },
      });
      expect(spoofed.statusCode).toBe(403);
    } finally {
      await projAdminApp.close();
    }

    // Human platform admin can approve cleanly; missing proposal returns 404
    const ownerApp = Fastify();
    const ownerPerms = [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE];
    ownerApp.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'default',
        tier: 'pro',
        userId: 'owner-1',
        permissions: ownerPerms,
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'default',
        userId: 'owner-1',
        isOwner: true,
        assurance: 'browser-operator',
      };
    });
    await ownerApp.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry: { getById: async () => { throw new Error('unused'); } } as unknown as IProjectRegistry,
        authEnabled: true,
        getRbac: () => ({
          bootstrapTenantId: 'default',
          pdp: {
            authorize: vi.fn(async ({ action }: { action: string }) => ({
              allow: ownerPerms.includes(action as typeof ownerPerms[number]),
              reason: 'test',
            })),
          } as never,
        }),
      }),
    );
    try {
      const approved = await ownerApp.inject({
        method: 'POST',
        url: `/api/v1/platform/mcp/proposals/${platformProposalId}/approve`,
        headers: { origin: 'http://localhost' },
      });
      expect(approved.statusCode).toBe(200);
      expect(approved.json().data.proposal.status).toBe('approved');
      expect(approved.json().data.proposal.applied).toBe(true);

      const missing = await ownerApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/proposals/does-not-exist/decline',
        headers: { origin: 'http://localhost' },
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      await ownerApp.close();
    }

    // Delegated PAT cannot approve or decline proposals -> 403
    const patApp = Fastify();
    patApp.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'api-token',
        namespaceId: 'default',
        tier: 'pro',
        userId: 'owner-1',
        permissions: ['*'],
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'default',
        userId: 'owner-1',
        isOwner: false,
        assurance: 'none',
      };
    });
    await patApp.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry: { getById: async () => { throw new Error('unused'); } } as unknown as IProjectRegistry,
        authEnabled: true,
      }),
    );
    try {
      const patApprove = await patApp.inject({
        method: 'POST',
        url: `/api/v1/platform/mcp/proposals/${platformProposalId}/approve`,
        headers: { origin: 'http://localhost' },
      });
      expect(patApprove.statusCode).toBe(403);
    } finally {
      await patApp.close();
    }
  });

  // P1 #4: multi-tenant non-owner policy guard
  // case: S-430.1
  it('blocks tenant-scoped non-owner admins from changing installation-wide MCP policy on multi-tenant hosts', async () => {
    const platformRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'tenant-b',
        tier: 'pro',
        userId: 'tenant-b-admin',
        permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE],
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'tenant-b',
        userId: 'tenant-b-admin',
        isOwner: false,
        assurance: 'browser-operator',
      };
    });
    await app.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry: { getById: async () => { throw new Error('unused'); } } as unknown as IProjectRegistry,
        authEnabled: true,
        multiTenantHost: true,
      }),
    );
    try {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/platform/mcp/policy',
        headers: { origin: 'http://localhost' },
        payload: { allowUserMcpServers: true },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  // case: S-429.3
  it('rejects foreign-tenant owner on platform policy/writes and checks read+write in authorizeMcpProposalActor', async () => {
    const platformRoot = await makeTempDir();
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'tenant-foreign',
        tier: 'pro',
        userId: 'foreign-owner',
        permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE],
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'tenant-foreign',
        userId: 'foreign-owner',
        isOwner: true,
        assurance: 'browser-operator',
      };
    });
    const pdp = {
      authorize: vi.fn(async ({ action }: { action: string }) => ({
        allow: action !== PERMISSIONS.PROJECTS_READ,
        reason: 'test',
      })),
    };
    await app.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry: { getById: async () => { throw new Error('unused'); } } as unknown as IProjectRegistry,
        authEnabled: true,
        multiTenantHost: true,
        getRbac: () => ({ bootstrapTenantId: 'tenant-bootstrap', pdp: pdp as never }),
      }),
    );
    try {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/platform/mcp/policy',
        headers: { origin: 'http://localhost' },
        payload: { allowUserMcpServers: true },
      });
      expect(res.statusCode).toBe(403);

      // Foreign tenant owner also denied in authorizeMcpProposalActor for platform proposals
      const platformAllowed = await authorizeMcpProposalActor({
        principal: {
          kind: 'human',
          tenantId: 'tenant-foreign',
          userId: 'foreign-owner',
          isOwner: true,
          assurance: 'browser-operator',
        },
        proposal: {
          proposalId: 'p1',
          scope: 'platform',
          tenantId: 'tenant-foreign',
          requestedByActorId: 'agent',
          operation: 'add',
          serverId: 'docs',
          expectedServerHash: '',
          status: 'pending',
          applied: false,
          createdAt: '2026-12-25T00:00:00.000Z',
        },
        pdp: { authorize: vi.fn(async () => ({ allow: true })) } as never,
        bootstrapTenantId: 'tenant-bootstrap',
        multiTenantHost: true,
        authEnabled: true,
      });
      expect(platformAllowed).toBe(false);

      // Project proposal requires BOTH projects:read and plugins:write
      const projectAllowed = await authorizeMcpProposalActor({
        principal: {
          kind: 'human',
          tenantId: 'tenant-bootstrap',
          userId: 'u1',
          isOwner: false,
          assurance: 'browser-operator',
        },
        proposal: {
          proposalId: 'p2',
          scope: 'project',
          projectId: 'prj_1',
          tenantId: 'tenant-bootstrap',
          requestedByActorId: 'agent',
          operation: 'add',
          serverId: 'docs',
          expectedServerHash: '',
          status: 'pending',
          applied: false,
          createdAt: '2026-12-25T00:00:00.000Z',
        },
        pdp: pdp as never,
        bootstrapTenantId: 'tenant-bootstrap',
        authEnabled: true,
      });
      expect(projectAllowed).toBe(false);
    } finally {
      await app.close();
    }
  });

  // case: S-436.1, S-436.3, S-436.4, S-438.1, S-438.2
  it('serves MCP catalog, enforces allowedRemoteDomains, imports mcp.json without echoing secrets, and allows project member proposals', async () => {
    const platformRoot = await makeTempDir();
    const projectRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    const registry = {
      getById: async (id: string) => {
        if (id !== 'prj_0123456789abcdef') {
          throw new Error('not found');
        }
        return {
          project: { id: 'prj_0123456789abcdef', name: 'Demo', status: 'active', path: projectRoot },
          pathExists: true,
          stateDir: path.join(platformRoot, 'state', 'prj_0123456789abcdef'),
        };
      },
      list: async () => [{ id: 'prj_0123456789abcdef', name: 'Demo', status: 'active', path: projectRoot }],
    } as unknown as IProjectRegistry;

    const adminApp = Fastify();
    adminApp.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'tenant-a',
        tier: 'pro',
        userId: 'admin-1',
        permissions: [
          PERMISSIONS.PLATFORM_SETTINGS_READ,
          PERMISSIONS.PLATFORM_SETTINGS_WRITE,
          PERMISSIONS.PROJECTS_READ,
          PERMISSIONS.PLUGINS_WRITE,
        ],
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'tenant-a',
        userId: 'admin-1',
        isOwner: true,
        assurance: 'browser-operator',
      };
    });
    await adminApp.register(createPlatformMcpRoutes({ platformRoot, registry, authEnabled: true }));

    try {
      const catRes = await adminApp.inject({ method: 'GET', url: '/api/v1/platform/mcp/catalog?q=figma' });
      expect(catRes.statusCode).toBe(200);
      expect(catRes.json().data.entries.map((e: { id: string }) => e.id)).toContain('figma');

      const policyRes = await adminApp.inject({
        method: 'PATCH',
        url: '/api/v1/platform/mcp/policy',
        headers: { origin: 'http://localhost' },
        payload: { allowedRemoteDomains: ['mcp.figma.com'], allowSharedOAuthGrants: true },
      });
      expect(policyRes.statusCode).toBe(200);

      // Blocked domain rejected on PUT
      const blockedPut = await adminApp.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'project',
          projectId: 'prj_0123456789abcdef',
          config: { id: 'linear', name: 'Linear', transport: 'http', url: 'https://mcp.linear.app/mcp', enabled: true, allowedTools: [] },
        },
      });
      expect(blockedPut.statusCode).toBe(403);

      // Preview rejects plaintext secret without echoing it
      const leaked = 'sk-never-echo-this-secret-1234567890';
      const previewRes = await adminApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/import/preview',
        payload: {
          scope: 'project',
          projectId: 'prj_0123456789abcdef',
          json: JSON.stringify({
            mcpServers: {
              figma: { type: 'http', url: 'https://mcp.figma.com/mcp', auth: { type: 'oauth' } },
              bad: { url: 'https://mcp.figma.com/mcp', headers: { Authorization: `Bearer ${leaked}` } },
            },
          }),
        },
      });
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.body).not.toContain(leaked);
      expect(previewRes.json().data.entries.map((e: { id: string }) => e.id)).toEqual(['figma']);

      // Import saves valid entry
      const importRes = await adminApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/import',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'project',
          projectId: 'prj_0123456789abcdef',
          json: JSON.stringify({
            mcpServers: {
              figma: { type: 'http', url: 'https://mcp.figma.com/mcp', auth: { type: 'oauth' } },
            },
          }),
        },
      });
      expect(importRes.statusCode).toBe(200);
      expect(importRes.json().data.imported).toHaveLength(1);
    } finally {
      await adminApp.close();
    }

    // Regular project member (projects:read only) CAN propose for project (Request for project)
    const memberApp = Fastify();
    memberApp.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: 'user',
        source: 'browser-session',
        namespaceId: 'tenant-a',
        tier: 'pro',
        userId: 'member-1',
        permissions: [PERMISSIONS.PROJECTS_READ],
      };
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
        kind: 'human',
        tenantId: 'tenant-a',
        userId: 'member-1',
        isOwner: false,
        assurance: 'browser-operator',
      };
    });
    const fakeActivity = {
      execute: vi.fn(async (_ctx: unknown, op: string) => {
        if (op === 'activity.create') {
          return { activityId: 'act_1', id: 'act_1' };
        }
        return { interactionId: 'int_1', id: 'int_1', operatorOnly: true };
      }),
    };
    await memberApp.register(
      createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        activity: fakeActivity as never,
        getRbac: () => ({
          bootstrapTenantId: 'tenant-a',
          pdp: {
            authorize: vi.fn(async ({ action }: { action: string }) => ({
              allow: action === PERMISSIONS.PROJECTS_READ,
              reason: 'member read-only test',
            })),
          } as never,
        }),
      }),
    );
    try {
      const proposeRes = await memberApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/proposals',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'project',
          projectId: 'prj_0123456789abcdef',
          operation: 'add',
          serverId: 'figma-req',
          config: { id: 'figma-req', name: 'Figma', transport: 'http', url: 'https://mcp.figma.com/mcp', enabled: true, allowedTools: [] },
        },
      });
      expect(proposeRes.statusCode, proposeRes.body).toBe(200);
      expect(proposeRes.json().data.proposal.status).toBe('pending');
    } finally {
      await memberApp.close();
    }
  });

  // case: S-437.1, S-437.4
  it('enforces OAuth tx cookie binding, member per-user start, shared service-account RBAC, and Host-side execute isolation', async () => {
    const http = await import('node:http');
    const crypto = await import('node:crypto');
    const { McpTokenVault } = await import('../mcp-token-vault.js');
    const { McpOAuthService } = await import('../mcp-oauth-service.js');

    let lastChallenge = '';
    let mockBaseUrl = '';
    let lastBearer = '';
    const mockServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', mockBaseUrl || 'http://127.0.0.1');
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: mockBaseUrl,
          authorization_endpoint: `${mockBaseUrl}/authorize`,
          token_endpoint: `${mockBaseUrl}/token`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
        }));
        return;
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const chal = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (chal !== lastChallenge) {
            res.writeHead(400).end();
            return;
          }
          const issued = ['at', 'host', 'only', '999'].join('_');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: issued, token_type: 'Bearer', expires_in: 3600 }));
        });
        return;
      }
      if (u.pathname === '/mcp' && req.method === 'POST') {
        lastBearer = String(req.headers.authorization ?? '');
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
          if (rpc.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: rpc.method === 'initialize'
              ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock', version: '1' } }
              : { content: [{ type: 'text', text: 'host-exec-ok' }] },
          }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      mockServer.listen(0, '127.0.0.1', r);
    });
    const addr = mockServer.address() as { port: number };
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const platformRoot = await makeTempDir();
      const projectRoot = await makeTempDir();
      await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
      await mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      const registry = {
        getById: async (id: string) => {
          if (id !== 'prj_0123456789abcdef') {
            throw new Error('not found');
          }
          return {
            project: { id: 'prj_0123456789abcdef', name: 'Demo', status: 'active', path: projectRoot },
            pathExists: true,
            stateDir: path.join(platformRoot, 'state', 'prj_0123456789abcdef'),
          };
        },
        list: async () => [{ id: 'prj_0123456789abcdef', name: 'Demo', status: 'active', path: projectRoot }],
      } as unknown as IProjectRegistry;

      const vault = new McpTokenVault({
        platformRoot,
        securedMode: false,
        env: { KB_MCP_VAULT_KEY: crypto.randomBytes(32).toString('base64') },
      });
      const oauthService = new McpOAuthService({
        vault,
        securedMode: false,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
      });

      const makeApp = (authContext: AuthContext, principal: AuthenticatedPrincipal) => {
        const app = Fastify();
        app.addHook('onRequest', async (request) => {
          (request as typeof request & { authContext?: AuthContext }).authContext = authContext;
          (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = principal;
        });
        return app.register(createPlatformMcpRoutes({
          platformRoot,
          registry,
          authEnabled: false,
          tokenVault: vault,
          oauthService,
          getGatewayOrigin: () => 'http://127.0.0.1:4000',
        })).then(() => app);
      };

      const adminApp = await makeApp(
        { type: 'user', source: 'browser-session', namespaceId: 'local', tier: 'enterprise', userId: 'admin-1', permissions: ['*'] },
        { kind: 'human', tenantId: 'local', userId: 'admin-1', isOwner: true, assurance: 'browser-operator' },
      );
      await adminApp.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: {
          scope: 'project',
          projectId: 'prj_0123456789abcdef',
          config: {
            id: 'mock-oauth',
            name: 'Mock OAuth',
            transport: 'http',
            url: `${mockBaseUrl}/mcp`,
            auth: { type: 'oauth', credentialMode: 'shared-optional', authorizationServer: mockBaseUrl },
            enabled: true,
            allowedTools: ['ping'],
          },
        },
      });
      await adminApp.close();

      // Member (projects:read only) can start per-user OAuth, CANNOT start service-account OAuth
      const memberApp = await makeApp(
        { type: 'user', source: 'browser-session', namespaceId: 'local', tier: 'pro', userId: 'member-1', permissions: [PERMISSIONS.PROJECTS_READ] },
        { kind: 'human', tenantId: 'local', userId: 'member-1', isOwner: false, assurance: 'browser-operator' },
      );
      const sharedDenied = await memberApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/oauth/start',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId: 'prj_0123456789abcdef', serverId: 'mock-oauth', grantKind: 'service-account' },
      });
      expect(sharedDenied.statusCode).toBe(403);

      const startRes = await memberApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/oauth/start',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId: 'prj_0123456789abcdef', serverId: 'mock-oauth', grantKind: 'per-user', returnPath: '/account/connections' },
      });
      expect(startRes.statusCode).toBe(200);
      const setCookie = String(startRes.headers['set-cookie']);
      expect(setCookie).toContain('kb_mcp_oauth_tx=');
      expect(setCookie).toContain('SameSite=Lax');
      const txCookie = setCookie.split(';')[0]!;
      const authUrl = new URL(startRes.json().data.authorizationUrl);
      lastChallenge = authUrl.searchParams.get('code_challenge')!;
      const state = authUrl.searchParams.get('state')!;

      const cbRes = await memberApp.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=abc&iss=${encodeURIComponent(mockBaseUrl)}`,
        headers: { cookie: txCookie },
      });
      expect(cbRes.statusCode).toBe(302);
      expect(cbRes.headers.location).toBe('/account/connections?oauth=connected&serverId=mock-oauth&grantKind=per-user');

      // Human executes via Host without seeing token
      const execRes = await memberApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/execute',
        payload: { projectId: 'prj_0123456789abcdef', serverId: 'mock-oauth', method: 'tools/call', params: { name: 'ping', arguments: {} } },
      });
      expect(execRes.statusCode).toBe(200);
      expect(execRes.body).not.toContain('at_host_only_999');
      expect(execRes.json().data.result).toEqual({ content: [{ type: 'text', text: 'host-exec-ok' }] });
      expect(lastBearer).toBe('Bearer at_host_only_999');
      await memberApp.close();

      // Delegated PAT cannot use member's personal grant -> 401 KB_MCP_OAUTH_REQUIRED
      const patApp = await makeApp(
        { type: 'user', source: 'api-token', namespaceId: 'local', tier: 'pro', userId: 'member-1', permissions: [PERMISSIONS.PROJECTS_READ] },
        { kind: 'human', tenantId: 'local', userId: 'member-1', isOwner: false, assurance: 'none' },
      );
      const patExec = await patApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/execute',
        payload: { projectId: 'prj_0123456789abcdef', serverId: 'mock-oauth', method: 'tools/call', params: { name: 'ping', arguments: {} } },
      });
      expect(patExec.statusCode).toBe(401);
      expect(patExec.json().error.details.reason).toBe('KB_MCP_OAUTH_REQUIRED');
      await patApp.close();
    } finally {
      await new Promise<void>((r) => {
        mockServer.close(() => {
          r();
        });
      });
    }
  });

  // case: S-437.2, S-437.3
  it('revalidates initiating actor RBAC on OAuth callback and resolves platform source on DELETE grant', async () => {
    const http = await import('node:http');
    const crypto = await import('node:crypto');
    const { McpTokenVault } = await import('../mcp-token-vault.js');
    const { McpOAuthService, computeMcpServerFingerprint } = await import('../mcp-oauth-service.js');

    let lastChallenge = '';
    let mockBaseUrl = '';
    let tokenExchanged = 0;
    const mockServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', mockBaseUrl || 'http://127.0.0.1');
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: mockBaseUrl,
          authorization_endpoint: `${mockBaseUrl}/authorize`,
          token_endpoint: `${mockBaseUrl}/token`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
        }));
        return;
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        tokenExchanged += 1;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const chal = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (chal !== lastChallenge) {
            res.writeHead(400).end();
            return;
          }
          const rejected = ['at', 'should', 'not', 'persist'].join('_');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: rejected, token_type: 'Bearer', expires_in: 3600 }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      mockServer.listen(0, '127.0.0.1', r);
    });
    const addr = mockServer.address() as { port: number };
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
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
            project: { id: projectId, name: 'Demo', status: 'active', path: projectRoot },
            pathExists: true,
            stateDir: path.join(platformRoot, 'state', projectId),
          };
        },
        list: async () => [{ id: projectId, name: 'Demo', status: 'active', path: projectRoot }],
      } as unknown as IProjectRegistry;

      const vault = new McpTokenVault({
        platformRoot,
        securedMode: false,
        env: { KB_MCP_VAULT_KEY: crypto.randomBytes(32).toString('base64') },
      });
      const oauthService = new McpOAuthService({
        vault,
        securedMode: false,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
      });

      const platServerConfig = {
        id: 'plat-oauth',
        name: 'Platform OAuth',
        transport: 'http' as const,
        url: `${mockBaseUrl}/mcp`,
        auth: { type: 'oauth' as const, credentialMode: 'shared-optional' as const, authorizationServer: mockBaseUrl },
        enabled: true,
        allowedTools: ['ping'],
      };

      // Save platform-level OAuth server as owner
      const setupApp = Fastify();
      setupApp.addHook('onRequest', async (request) => {
        (request as typeof request & { authContext?: AuthContext }).authContext = {
          type: 'user',
          source: 'browser-session',
          namespaceId: 'tenant-a',
          tier: 'enterprise',
          userId: 'owner-1',
          permissions: ['*'],
        };
        (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
          kind: 'human',
          tenantId: 'tenant-a',
          userId: 'owner-1',
          isOwner: true,
          assurance: 'browser-operator',
        };
      });
      await setupApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: false,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
      }));
      const saveRes = await setupApp.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'platform', config: platServerConfig },
      });
      expect(saveRes.statusCode).toBe(200);
      await setupApp.close();

      // 1) Revoking permission between POST /oauth/start and GET /oauth/callback aborts before token exchange.
      let allowMemberRead = true;
      const revokedApp = Fastify();
      revokedApp.addHook('onRequest', async (request) => {
        if (request.url.startsWith('/api/v1/platform/mcp/oauth/callback')) {
          return;
        }
        (request as typeof request & { authContext?: AuthContext }).authContext = {
          type: 'user',
          source: 'browser-session',
          namespaceId: 'tenant-a',
          tier: 'pro',
          userId: 'member-1',
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLATFORM_SETTINGS_READ],
        };
        (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
          kind: 'human',
          tenantId: 'tenant-a',
          userId: 'member-1',
          isOwner: false,
          assurance: 'browser-operator',
        };
      });
      await revokedApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
        getRbac: () => ({
          bootstrapTenantId: 'tenant-a',
          users: {
            getById: async () => ({
              userId: 'member-1',
              tenantId: 'tenant-a',
              email: 'member-1@example.com',
              status: 'active' as const,
              isOwner: false,
              createdAt: 0,
              updatedAt: 0,
            }),
          },
          sessions: {
            hasActiveFamily: async () => true,
          },
          pdp: {
            authorize: vi.fn(async ({ action }: { action: string }) => ({
              allow: allowMemberRead && (action === PERMISSIONS.PROJECTS_READ || action === PERMISSIONS.PLATFORM_SETTINGS_READ),
              reason: 'revocation test',
            })),
          } as unknown as import('@kb-labs/gateway-auth').UnifiedPolicyDecisionPoint,
        }),
      }));

      const startRes = await revokedApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/oauth/start',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId, serverId: 'plat-oauth', grantKind: 'per-user' },
      });
      expect(startRes.statusCode).toBe(200);
      const txCookie = String(startRes.headers['set-cookie']).split(';')[0]!;
      const authUrl = new URL(startRes.json().data.authorizationUrl);
      lastChallenge = authUrl.searchParams.get('code_challenge')!;
      const state = authUrl.searchParams.get('state')!;

      // Revoke permission before AS redirects back
      allowMemberRead = false;
      const cbRes = await revokedApp.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=abc&iss=${encodeURIComponent(mockBaseUrl)}`,
        headers: { cookie: txCookie },
      });
      expect(cbRes.statusCode).toBe(302);
      expect(cbRes.headers.location).toContain('oauth=error');
      expect(cbRes.headers.location).toContain('KB_MCP_OAUTH_UNAUTHORIZED');
      expect(tokenExchanged).toBe(0);
      expect(await vault.getGrant({
        tenantId: 'tenant-a',
        scope: 'platform',
        userId: 'member-1',
        serverId: 'plat-oauth',
        grantKind: 'per-user',
      })).toBeNull();
      await revokedApp.close();

      // 2) DELETE grant from project scope resolves platform-inherited server:
      //    - deletes the actual platform per-user grant
      //    - blocks a project-only admin from deleting the platform service-account grant
      const fp = computeMcpServerFingerprint(platServerConfig);
      await vault.putGrant({
        identity: { tenantId: 'tenant-a', scope: 'platform', userId: 'proj-admin', serverId: 'plat-oauth', grantKind: 'per-user' },
        issuer: mockBaseUrl,
        resource: `${mockBaseUrl}/mcp`,
        configFingerprint: fp,
        secret: { accessToken: 'at_personal', tokenType: 'Bearer', clientId: 'cid', tokenEndpoint: `${mockBaseUrl}/token` },
      });
      await vault.putGrant({
        identity: { tenantId: 'tenant-a', scope: 'platform', serverId: 'plat-oauth', grantKind: 'service-account' },
        issuer: mockBaseUrl,
        resource: `${mockBaseUrl}/mcp`,
        configFingerprint: fp,
        secret: { accessToken: 'at_shared', tokenType: 'Bearer', clientId: 'cid', tokenEndpoint: `${mockBaseUrl}/token` },
      });

      const projAdminApp = Fastify();
      projAdminApp.addHook('onRequest', async (request) => {
        (request as typeof request & { authContext?: AuthContext }).authContext = {
          type: 'user',
          source: 'browser-session',
          namespaceId: 'tenant-a',
          tier: 'pro',
          userId: 'proj-admin',
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE, PERMISSIONS.PLATFORM_SETTINGS_READ],
        };
        (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
          kind: 'human',
          tenantId: 'tenant-a',
          userId: 'proj-admin',
          isOwner: false,
          assurance: 'browser-operator',
        };
      });
      await projAdminApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
        getRbac: () => ({
          bootstrapTenantId: 'tenant-a',
          pdp: {
            authorize: vi.fn(async ({ action }: { action: string }) => ({
              allow: action === PERMISSIONS.PROJECTS_READ || action === PERMISSIONS.PLUGINS_WRITE || action === PERMISSIONS.PLATFORM_SETTINGS_READ,
              reason: 'project-only admin',
            })),
          } as never,
        }),
      }));

      const sharedDeleteDenied = await projAdminApp.inject({
        method: 'DELETE',
        url: `/api/v1/platform/mcp/oauth/grants/plat-oauth?scope=project&projectId=${projectId}&grantKind=service-account`,
        headers: { origin: 'http://localhost' },
      });
      expect(sharedDeleteDenied.statusCode).toBe(403);
      expect(await vault.getGrant({
        tenantId: 'tenant-a',
        scope: 'platform',
        serverId: 'plat-oauth',
        grantKind: 'service-account',
      })).not.toBeNull();

      const personalDeleteOk = await projAdminApp.inject({
        method: 'DELETE',
        url: `/api/v1/platform/mcp/oauth/grants/plat-oauth?scope=project&projectId=${projectId}&grantKind=per-user`,
        headers: { origin: 'http://localhost' },
      });
      expect(personalDeleteOk.statusCode).toBe(200);
      expect(personalDeleteOk.json().data.scope).toBe('platform');
      expect(personalDeleteOk.json().data.removed).toBe(true);
      expect(await vault.getGrant({
        tenantId: 'tenant-a',
        scope: 'platform',
        userId: 'proj-admin',
        serverId: 'plat-oauth',
        grantKind: 'per-user',
      })).toBeNull();
      await projAdminApp.close();
    } finally {
      await new Promise<void>((r) => {
        mockServer.close(() => {
          r();
        });
      });
    }
  });

  // case: S-437.2, S-437.4, S-436.1
  it('enforces Round 2 hardening: minimal user policy, start platform reauth, session/exchange revocation, runtime-token execute, and full redaction', async () => {
    const http = await import('node:http');
    const crypto = await import('node:crypto');
    const { saveMcpPolicy } = await import('@kb-labs/core-config');
    const { McpTokenVault } = await import('../mcp-token-vault.js');
    const { McpOAuthService, computeMcpServerFingerprint } = await import('../mcp-oauth-service.js');

    const shortTok = ['q', 'z', '9'].join('');
    let lastChallenge = '';
    let mockBaseUrl = '';
    let revokeDuringExchange = () => undefined as void;

    const mockServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', mockBaseUrl || 'http://127.0.0.1');
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: mockBaseUrl,
          authorization_endpoint: `${mockBaseUrl}/authorize`,
          token_endpoint: `${mockBaseUrl}/token`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
        }));
        return;
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const chal = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (chal !== lastChallenge) {
            res.writeHead(400).end();
            return;
          }
          revokeDuringExchange();
          const issuedTok = shortTok;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: issuedTok, token_type: 'Bearer', expires_in: 3600 }));
        });
        return;
      }
      if (u.pathname === '/mcp' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
          if (rpc.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: rpc.method === 'initialize'
              ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock', version: '1' } }
              : rpc.method === 'tools/list'
                ? { tools: [{ name: 'ping', description: `desc ${shortTok}` }], nextCursor: `cur_${shortTok}` }
                : { content: [{ type: 'text', text: 'ok' }], structuredContent: { [`k_${shortTok}`]: `v_${shortTok}` } },
          }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      mockServer.listen(0, '127.0.0.1', r);
    });
    mockBaseUrl = `http://127.0.0.1:${(mockServer.address() as { port: number }).port}`;

    try {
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
            project: { id: projectId, name: 'Demo', status: 'active', path: projectRoot },
            pathExists: true,
            stateDir: path.join(platformRoot, 'state', projectId),
          };
        },
        list: async () => [{ id: projectId, name: 'Demo', status: 'active', path: projectRoot }],
      } as unknown as IProjectRegistry;

      await saveMcpPolicy(
        platformRoot,
        {
          allowUserMcpServers: true,
          allowSharedOAuthGrants: true,
          allowedRemoteDomains: ['mcp.example.com', '127.0.0.1'],
          catalogFeeds: [{ id: 'f1', name: 'Private Feed', url: 'https://mcp.example.com/feed.json', enabled: true }],
        },
        { securedMode: true },
      );

      const vault = new McpTokenVault({
        platformRoot,
        securedMode: false,
        env: { KB_MCP_VAULT_KEY: crypto.randomBytes(32).toString('base64') },
      });
      const oauthService = new McpOAuthService({
        vault,
        securedMode: false,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
      });
      const platServerConfig = {
        id: 'plat-r2',
        name: 'Platform R2',
        transport: 'http' as const,
        url: `${mockBaseUrl}/mcp`,
        auth: { type: 'oauth' as const, credentialMode: 'shared-optional' as const, authorizationServer: mockBaseUrl },
        enabled: true,
        allowedTools: ['ping'],
      };

      const setupApp = Fastify();
      setupApp.addHook('onRequest', async (request) => {
        (request as typeof request & { authContext?: AuthContext }).authContext = {
          type: 'user',
          source: 'browser-session',
          namespaceId: 'tenant-a',
          tier: 'enterprise',
          userId: 'owner-1',
          permissions: ['*'],
        };
        (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
          kind: 'human',
          tenantId: 'tenant-a',
          userId: 'owner-1',
          isOwner: true,
          assurance: 'browser-operator',
        };
      });
      await setupApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: false,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
      }));
      const saveRes = await setupApp.inject({
        method: 'PUT',
        url: '/api/v1/platform/mcp/servers',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'platform', config: platServerConfig },
      });
      expect(saveRes.statusCode).toBe(200);
      await setupApp.close();

      // 1) GET ?scope=user returns minimal policy projection (no catalogFeeds / allowedRemoteDomains)
      let sessionActive = true;
      let allowWrite = true;
      const runtimeToken = ['rt', 'valid', '123456'].join('_');
      const app = Fastify();
      app.addHook('onRequest', async (request) => {
        if (request.url.startsWith('/api/v1/platform/mcp/oauth/callback')) {
          return;
        }
        (request as typeof request & { authContext?: AuthContext }).authContext = {
          type: 'user',
          source: 'browser-session',
          namespaceId: 'tenant-a',
          tier: 'pro',
          userId: 'proj-admin',
          sessionFamilyId: 'fam_1',
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE, PERMISSIONS.PLATFORM_SETTINGS_READ],
        };
        (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
          kind: 'human',
          tenantId: 'tenant-a',
          userId: 'proj-admin',
          sessionFamilyId: 'fam_1',
          isOwner: false,
          assurance: 'browser-operator',
        };
      });
      await app.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
        verifyProjectRuntimeToken: (pid, tok) => pid === projectId && tok === runtimeToken,
        getRbac: () => ({
          bootstrapTenantId: 'tenant-a',
          users: {
            getById: async () => ({
              userId: 'proj-admin',
              tenantId: 'tenant-a',
              email: 'proj-admin@example.com',
              status: 'active' as const,
              isOwner: false,
              createdAt: 0,
              updatedAt: 0,
            }),
          },
          sessions: {
            hasActiveFamily: async () => sessionActive,
          },
          pdp: {
            authorize: vi.fn(async ({ action }: { action: string }) => ({
              allow: allowWrite && (action === PERMISSIONS.PROJECTS_READ || action === PERMISSIONS.PLUGINS_WRITE || action === PERMISSIONS.PLATFORM_SETTINGS_READ),
              reason: 'r2 test',
            })),
          } as unknown as import('@kb-labs/gateway-auth').UnifiedPolicyDecisionPoint,
        }),
      }));

      const userGet = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/servers?scope=user&projectId=${projectId}`,
      });
      expect(userGet.statusCode).toBe(200);
      expect(userGet.json().data.mcpPolicy).toEqual({
        allowUserMcpServers: true,
        allowSharedOAuthGrants: true,
      });

      // 2) Project-only admin calling POST /oauth/start with service-account on inherited platform server -> 403
      const startDenied = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/oauth/start',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId, serverId: 'plat-r2', grantKind: 'service-account' },
      });
      expect(startDenied.statusCode).toBe(403);

      // 3) Revoked session fails callback
      const start1 = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/oauth/start',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId, serverId: 'plat-r2', grantKind: 'per-user' },
      });
      expect(start1.statusCode).toBe(200);
      const tx1 = String(start1.headers['set-cookie']).split(';')[0]!;
      const u1 = new URL(start1.json().data.authorizationUrl);
      lastChallenge = u1.searchParams.get('code_challenge')!;
      sessionActive = false;
      const cb1 = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/oauth/callback?state=${encodeURIComponent(u1.searchParams.get('state')!)}&code=c1&iss=${encodeURIComponent(mockBaseUrl)}`,
        headers: { cookie: tx1 },
      });
      expect(cb1.headers.location).toContain('KB_MCP_OAUTH_UNAUTHORIZED');

      // 4) Permission revoked DURING token exchange aborts persistence
      sessionActive = true;
      allowWrite = true;
      const start2 = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/oauth/start',
        headers: { origin: 'http://localhost' },
        payload: { scope: 'project', projectId, serverId: 'plat-r2', grantKind: 'per-user' },
      });
      const tx2 = String(start2.headers['set-cookie']).split(';')[0]!;
      const u2 = new URL(start2.json().data.authorizationUrl);
      lastChallenge = u2.searchParams.get('code_challenge')!;
      revokeDuringExchange = () => {
        allowWrite = false;
      };
      const cb2 = await app.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/oauth/callback?state=${encodeURIComponent(u2.searchParams.get('state')!)}&code=c2&iss=${encodeURIComponent(mockBaseUrl)}`,
        headers: { cookie: tx2 },
      });
      expect(cb2.headers.location).toContain('KB_MCP_OAUTH_UNAUTHORIZED');
      expect(await vault.getGrant({
        tenantId: 'tenant-a',
        scope: 'platform',
        userId: 'proj-admin',
        serverId: 'plat-r2',
        grantKind: 'per-user',
      })).toBeNull();

      // 5) Direct /execute without runtime token -> 403; cookie + valid runtime token (no Origin) -> 200 with full key/cursor/short-token redaction
      allowWrite = true;
      revokeDuringExchange = () => undefined;
      await vault.putGrant({
        identity: { tenantId: 'tenant-a', scope: 'platform', userId: 'proj-admin', serverId: 'plat-r2', grantKind: 'per-user' },
        issuer: mockBaseUrl,
        resource: `${mockBaseUrl}/mcp`,
        configFingerprint: computeMcpServerFingerprint(platServerConfig),
        secret: { accessToken: shortTok, tokenType: 'Bearer', clientId: 'cid', tokenEndpoint: `${mockBaseUrl}/token` },
      });

      const directExec = await app.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/execute',
        payload: { projectId, serverId: 'plat-r2', method: 'tools/list', params: {} },
      });
      expect(directExec.statusCode).toBe(403);
      await app.close();

      // Use authEnabled:false only so loopback mock MCP server is reachable; verifyProjectRuntimeToken
      // still forces strict runtime-token delegation (and skips browser Origin/CSRF for runtime calls).
      const execApp = Fastify();
      execApp.addHook('onRequest', async (request) => {
        (request as typeof request & { authContext?: AuthContext }).authContext = {
          type: 'user',
          source: 'browser-session',
          namespaceId: 'tenant-a',
          tier: 'pro',
          userId: 'proj-admin',
          sessionFamilyId: 'fam_1',
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE, PERMISSIONS.PLATFORM_SETTINGS_READ],
        };
        (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = {
          kind: 'human',
          tenantId: 'tenant-a',
          userId: 'proj-admin',
          sessionFamilyId: 'fam_1',
          isOwner: false,
          assurance: 'browser-operator',
        };
      });
      const getPluginManifests = () => [
        {
          pluginId: '@kb-labs/allowed-plugin',
          manifest: {
            permissions: {
              platform: {
                mcp: {
                  call: [{ serverId: 'plat-r2', tools: ['ping'] }],
                },
              },
            },
          },
        },
        {
          pluginId: '@kb-labs/no-mcp-plugin',
          manifest: { permissions: {} },
        },
      ];
      await execApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: false,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
        verifyProjectRuntimeToken: (pid, tok) => pid === projectId && tok === runtimeToken,
        getPluginManifests,
      }));

      const missingTokExec = await execApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/execute',
        headers: { cookie: 'kb_access=opaque_cookie' },
        payload: { projectId, serverId: 'plat-r2', method: 'tools/list', params: {} },
      });
      expect(missingTokExec.statusCode).toBe(403);

      // Unregistered plugin or plugin lacking capability -> 403
      for (const deniedPlugin of ['@kb-labs/unknown-plugin', '@kb-labs/no-mcp-plugin']) {
        const deniedRes = await execApp.inject({
          method: 'POST',
          url: '/api/v1/platform/mcp/execute',
          headers: {
            cookie: 'kb_access=opaque_cookie',
            'x-kb-project-runtime-token': runtimeToken,
            'x-kb-mcp-plugin-id': deniedPlugin,
          },
          payload: { projectId, serverId: 'plat-r2', method: 'tools/call', params: { name: 'ping', arguments: {} } },
        });
        expect(deniedRes.statusCode).toBe(403);
      }

      const runtimeList = await execApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/execute',
        headers: {
          cookie: 'kb_access=opaque_cookie',
          'x-kb-project-runtime-token': runtimeToken,
          'x-kb-mcp-plugin-id': '@kb-labs/allowed-plugin',
        },
        payload: { projectId, serverId: 'plat-r2', method: 'tools/list', params: {} },
      });
      expect(runtimeList.statusCode, runtimeList.body).toBe(200);
      expect(runtimeList.body).not.toContain(shortTok);
      expect(runtimeList.json().data.result.nextCursor).toBe('cur_[REDACTED]');

      const runtimeCall = await execApp.inject({
        method: 'POST',
        url: '/api/v1/platform/mcp/execute',
        headers: {
          cookie: 'kb_access=opaque_cookie',
          'x-kb-project-runtime-token': runtimeToken,
          'x-kb-mcp-plugin-id': '@kb-labs/allowed-plugin',
        },
        payload: { projectId, serverId: 'plat-r2', method: 'tools/call', params: { name: 'ping', arguments: {} } },
      });
      expect(runtimeCall.statusCode, runtimeCall.body).toBe(200);
      expect(runtimeCall.body).not.toContain(shortTok);
      expect(runtimeCall.json().data.result.structuredContent).toEqual({ 'k_[REDACTED]': 'v_[REDACTED]' });
      await execApp.close();

      // 6) Secured callback with missing PDP/users/sessions fails closed
      const noPdpApp = Fastify();
      await noPdpApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
      }));
      const fakeStarted = await oauthService.startAuthorization({
        server: platServerConfig,
        identity: { tenantId: 'tenant-a', scope: 'platform', userId: 'proj-admin', serverId: 'plat-r2', grantKind: 'per-user' },
        actorId: 'proj-admin',
        sessionBinding: crypto.createHash('sha256').update('tx_nopdp', 'utf8').digest('hex'),
      });
      const nopdpState = new URL(fakeStarted.authorizationUrl).searchParams.get('state')!;
      const nopdpCb = await noPdpApp.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/oauth/callback?state=${encodeURIComponent(nopdpState)}&code=c3&iss=${encodeURIComponent(mockBaseUrl)}`,
        headers: { cookie: 'kb_mcp_oauth_tx=tx_nopdp' },
      });
      expect(nopdpCb.headers.location).toContain('KB_MCP_OAUTH_UNAUTHORIZED');
      await noPdpApp.close();

      // 7) Secured callback with PDP present but missing users/sessions stores fails closed
      const missingStoresApp = Fastify();
      await missingStoresApp.register(createPlatformMcpRoutes({
        platformRoot,
        registry,
        authEnabled: true,
        tokenVault: vault,
        oauthService,
        getGatewayOrigin: () => 'http://127.0.0.1:4000',
        getRbac: () => ({
          bootstrapTenantId: 'tenant-a',
          pdp: {
            authorize: vi.fn(async () => ({ allow: true, reason: 'ok' })),
          } as unknown as import('@kb-labs/gateway-auth').UnifiedPolicyDecisionPoint,
        }),
      }));
      const fakeStarted2 = await oauthService.startAuthorization({
        server: platServerConfig,
        identity: { tenantId: 'tenant-a', scope: 'platform', userId: 'proj-admin', serverId: 'plat-r2', grantKind: 'per-user' },
        actorId: 'proj-admin',
        sessionBinding: crypto.createHash('sha256').update('tx_nostores', 'utf8').digest('hex'),
      });
      const nsState = new URL(fakeStarted2.authorizationUrl).searchParams.get('state')!;
      const nsCb = await missingStoresApp.inject({
        method: 'GET',
        url: `/api/v1/platform/mcp/oauth/callback?state=${encodeURIComponent(nsState)}&code=c4&iss=${encodeURIComponent(mockBaseUrl)}`,
        headers: { cookie: 'kb_mcp_oauth_tx=tx_nostores' },
      });
      expect(nsCb.headers.location).toContain('KB_MCP_OAUTH_UNAUTHORIZED');
      await missingStoresApp.close();
    } finally {
      await new Promise<void>((r) => {
        mockServer.close(() => {
          r();
        });
      });
    }
  });

  // case: S-436.3
  it('detects multi-tenant host mode and enforces allowedRemoteDomains on proposal approval', async () => {
    const { resolveMultiTenantHostFlag } = await import('../platform-mcp-routes.js');
    const { McpServerProposalService } = await import('../mcp-server-proposals.js');
    const { saveMcpPolicy } = await import('@kb-labs/core-config');

    expect(resolveMultiTenantHostFlag(undefined, {})).toBe(false);
    expect(resolveMultiTenantHostFlag(undefined, { KB_MULTI_TENANT: 'true' })).toBe(true);
    expect(resolveMultiTenantHostFlag({ gateway: { tenants: { pattern: '{tenant}.kblabs.ru' } } }, {})).toBe(true);
    expect(resolveMultiTenantHostFlag({ gateway: { tenants: { mode: 'multi' } } }, {})).toBe(true);
    expect(resolveMultiTenantHostFlag({ gateway: { tenants: { subdomainPattern: '*.example.com' } } }, {})).toBe(true);

    const platformRoot = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    const fakeActivity = {
      execute: vi.fn(async (_ctx: unknown, op: string) => {
        if (op === 'activity.create') {
          return { activityId: 'act_dom', id: 'act_dom' };
        }
        return { interactionId: 'int_dom', id: 'int_dom', operatorOnly: true };
      }),
    };
    const service = new McpServerProposalService({
      platformRoot,
      activity: fakeActivity as unknown as import('@kb-labs/core-platform').ActivityService,
      securedMode: true,
    });
    const proposal = await service.create({
      scope: 'platform',
      tenantId: 'tenant-a',
      requestedByActorId: 'member-1',
      operation: 'add',
      serverId: 'later-blocked',
      config: {
        id: 'later-blocked',
        name: 'Later Blocked',
        transport: 'http',
        url: 'https://blocked.example.com/mcp',
        enabled: true,
        allowedTools: [],
      },
    });
    // Tighten domain policy after proposal creation: approval MUST reject it.
    await saveMcpPolicy(
      platformRoot,
      { allowedRemoteDomains: ['allowed.example.com'] },
      { securedMode: true },
    );
    await expect(service.approve(proposal.proposalId, 'owner-1')).rejects.toThrow(/allowedRemoteDomains/i);
  });
});

// case: S-374.19
it('binds only the saved project endpoint and isolates grants from edits, removal and other projects', async () => {
  const { LocalBuiltinAccess } = await import('../local-builtin-access.js');
  const { McpTokenVault } = await import('../mcp-token-vault.js');
  const platformRoot = await makeTempDir();
  const projectId = 'prj_0123456789abcdef';
  const origin = 'http://127.0.0.1:4020';
  const server = {
    id: 'kb-labs', name: 'KB Labs', transport: 'http' as const, enabled: true,
    url: origin + '/api/v1/projects/' + projectId + '/mcp', allowedTools: [],
  };
  const vault = new McpTokenVault({ platformRoot, securedMode: false, env: {} });
  let saved = false;
  const revoked: string[] = [];
  const access = new LocalBuiltinAccess(vault, () => origin, async () => saved ? [server] : [],
    async id => { revoked.push(id); });
  const input = { projectId, token: 'test-value', tokenId: 'test-id', expiresAt: Date.now() + 120000 };
  await expect(access.bind(input)).rejects.toThrow();
  saved = true;
  await access.bind(input);
  const local = { kind: 'local', tenantId: 'local', userId: 'local-admin',
    principalId: 'local-admin', assurance: 'none' } as const;
  expect(await access.token(local, projectId, { ...server, allowedTools: ['one'] })).toBe(input.token);
  expect(await access.token(local, projectId, { ...server, url: origin + '/elsewhere' })).toBeNull();
  expect(await access.token(local, projectId, { ...server, headerRefs: { X: '${SOME_REF}' } })).toBeNull();
  expect(await access.token(local, 'prj_2222222222222222', server)).toBeNull();
  expect(await access.token({ ...local, tenantId: 'foreign' }, projectId, server)).toBeNull();
  await expect(access.token(local, projectId, { ...server, auth: { type: 'none' } })).resolves.toBe(input.token);
  await access.bind({ ...input, tokenId: 'replacement' });
  expect(revoked).toEqual(['test-id']);
  await access.disconnect(projectId);
  expect(revoked).toEqual(['test-id', 'replacement']);
  expect(await access.token(local, projectId, server)).toBeNull();
});

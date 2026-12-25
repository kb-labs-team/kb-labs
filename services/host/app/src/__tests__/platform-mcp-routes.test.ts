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
  const permissions = opts.permissions ?? [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE, PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE];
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
});

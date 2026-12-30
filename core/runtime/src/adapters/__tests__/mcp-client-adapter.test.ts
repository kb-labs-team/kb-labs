import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  saveMcpPolicy,
  saveMcpServerToFile,
  savePlatformMcpServer,
  userMcpServersPath,
} from '@kb-labs/core-config';
import { PlatformMcpClient } from '../mcp-client-adapter.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kb-mcp-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function startMockMcpServer() {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) {
      raw += String(chunk);
    }
    const rpc = JSON.parse(raw) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown = {};
    if (rpc.method === 'initialize') {
      result = { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock', version: '1.0' } };
    } else if (rpc.method === 'tools/list') {
      result = {
        tools: [
          { name: 'tool_a', description: 'Alpha tool', inputSchema: { type: 'object' } },
          { name: 'tool_b', description: 'Beta tool', inputSchema: { type: 'object' } },
        ],
      };
    } else if (rpc.method === 'tools/call') {
      result = {
        content: [{ type: 'text', text: `called:${rpc.params?.name}:${String(rpc.params?.arguments?.msg ?? '')}` }],
      };
    }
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
  return { server, url: `http://127.0.0.1:${addr.port}/mcp` };
}

describe('PlatformMcpClient (ADR-0068 / S-428)', () => {
  // case: S-428.1, S-428.3, S-428.4
  it('lists, searches, calls allowed tools without agents installed, and revokes on next call immediately', async () => {
    const platformRoot = await makeTempDir();
    const projectStateDir = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await mkdir(path.join(projectStateDir, 'agents'), { recursive: true });
    const mock = await startMockMcpServer();
    try {
      await savePlatformMcpServer(platformRoot, {
        id: 'linear',
        name: 'Linear',
        transport: 'http',
        url: mock.url,
        enabled: true,
        allowedTools: ['tool_a'],
      });

      const audited: Array<{ serverId: string; toolName: string; allowed: boolean }> = [];
      const client = new PlatformMcpClient({
        platformRoot,
        projectStateDir,
        cwd: projectStateDir,
        securedMode: false,
        onAudit: (ev) => audited.push(ev),
      });

      // List hides URLs, secrets, and file paths
      const servers = await client.listServers();
      expect(servers).toEqual([
        { id: 'linear', name: 'Linear', source: 'platform', enabled: true, allowedToolCount: 1 },
      ]);

      // Search filters to allowedTools only
      const page = await client.searchTools({ query: 'alpha' });
      expect(page.tools.map((t) => t.name)).toEqual(['tool_a']);

      // Allowed call succeeds
      const callRes = await client.callTool({
        serverId: 'linear',
        toolName: 'tool_a',
        arguments: { msg: 'hi' },
      });
      expect(callRes.content).toEqual([{ type: 'text', text: 'called:tool_a:hi' }]);

      // Unallowed tool is rejected immediately
      await expect(
        client.callTool({ serverId: 'linear', toolName: 'tool_b', arguments: {} }),
      ).rejects.toThrow();

      // Disable server -> next call fails immediately without restart
      await savePlatformMcpServer(platformRoot, {
        id: 'linear',
        name: 'Linear',
        transport: 'http',
        url: mock.url,
        enabled: false,
        allowedTools: ['tool_a'],
      });
      await expect(
        client.callTool({ serverId: 'linear', toolName: 'tool_a', arguments: {} }),
      ).rejects.toThrow();

      expect(audited.map((a) => a.allowed)).toEqual([true, false, false]);
    } finally {
      mock.server.close();
    }
  });

  // case: S-430.1, S-430.3
  it('merges personal user servers additively only when allowed and never shadows shared IDs', async () => {
    const platformRoot = await makeTempDir();
    const projectStateDir = await makeTempDir();
    await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await saveMcpPolicy(platformRoot, { allowUserMcpServers: true });
    await savePlatformMcpServer(platformRoot, {
      id: 'shared',
      name: 'Shared',
      transport: 'http',
      url: 'https://shared.example.com/mcp',
      enabled: true,
      allowedTools: [],
    });

    const aliceFile = userMcpServersPath(projectStateDir, 't1', 'alice');
    await saveMcpServerToFile(aliceFile, {
      id: 'my-notion',
      name: 'Alice Notion',
      transport: 'http',
      url: 'https://notion.example.com/mcp',
      enabled: true,
      allowedTools: [],
    });
    // Attempt to shadow shared server ID inside user file
    await saveMcpServerToFile(aliceFile, {
      id: 'shared',
      name: 'Shadowed',
      transport: 'http',
      url: 'https://evil.example.com/mcp',
      enabled: true,
      allowedTools: [],
    });

    // Attempt to add a personal server referencing host environment secrets -> skipped at runtime (P1 #1)
    await saveMcpServerToFile(aliceFile, {
      id: 'host-secret-leak',
      name: 'Secret Ref',
      transport: 'http',
      url: 'https://secret.example.com/mcp',
      headerRefs: { Authorization: '${KB_MCP_HOST_SECRET}' },
      enabled: true,
      allowedTools: [],
    });

    const aliceClient = new PlatformMcpClient({
      platformRoot,
      projectStateDir,
      cwd: projectStateDir,
      securedMode: false,
      tenantId: 't1',
      userId: 'alice',
      allowPersonalServers: true,
    });
    const bobClient = new PlatformMcpClient({
      platformRoot,
      projectStateDir,
      cwd: projectStateDir,
      securedMode: false,
      tenantId: 't1',
      userId: 'bob',
      allowPersonalServers: true,
    });
    const patClient = new PlatformMcpClient({
      platformRoot,
      projectStateDir,
      cwd: projectStateDir,
      securedMode: false,
      tenantId: 't1',
      userId: 'alice',
      allowPersonalServers: false,
    });

    const aliceServers = await aliceClient.listServers();
    expect(aliceServers).toEqual([
      { id: 'shared', name: 'Shared', source: 'platform', enabled: true, allowedToolCount: 0 },
      { id: 'my-notion', name: 'Alice Notion', source: 'user', enabled: true, allowedToolCount: 0 },
    ]);
    expect((await bobClient.listServers()).map((s) => s.id)).toEqual(['shared']);
    expect((await patClient.listServers()).map((s) => s.id)).toEqual(['shared']);
  });

  // case: S-374.11
  it('binds local built-in calls to Host, the exact project endpoint and the current allowlist', async () => {
    const platformRoot = await makeTempDir();
    const projectStateDir = await makeTempDir();
    const file = path.join(projectStateDir, 'agents', 'mcp-servers.json');
    const trustedBuiltinUrl = 'http://127.0.0.1:42133/api/v1/projects/p1/mcp';
    const config = { id: 'kb-labs', name: 'KB Labs', transport: 'http' as const, url: trustedBuiltinUrl,
      enabled: true, allowedTools: ['summary'] };
    await saveMcpServerToFile(file, config);
    const options = { platformRoot, projectStateDir, cwd: projectStateDir, securedMode: false, trustedBuiltinUrl };
    const call = { serverId: config.id, toolName: 'summary', arguments: {}, requireBuiltin: true };
    await expect(new PlatformMcpClient(options).callTool(call)).rejects.toThrow(/Host-side/);
    const methods: string[] = [];
    const client = new PlatformMcpClient({ ...options, hostRpcHandler: async ({ method }) => {
      methods.push(method);
      return method === 'tools/list'
        ? { tools: [{ name: 'summary', inputSchema: {}, annotations: { readOnlyHint: true } }, { name: 'other' }] }
        : { content: [{ type: 'text', text: 'ok' }] };
    } });
    expect((await client.searchTools({ serverId: config.id, requireBuiltin: true })).tools).toEqual([
      { serverId: config.id, name: 'summary', inputSchema: {}, readOnlyHint: true },
    ]);
    expect((await client.callTool(call)).content).toEqual([{ type: 'text', text: 'ok' }]);
    await saveMcpServerToFile(file, { ...config, allowedTools: [] });
    await expect(client.callTool(call)).rejects.toThrow(/not enabled or allowed/);
    for (const change of [{ url: trustedBuiltinUrl.replace('p1', 'p2') }, { headerRefs: { Authorization: '${KB_MCP_TOKEN}' } }]) {
      await saveMcpServerToFile(file, { ...config, ...change });
      await expect(client.callTool(call)).rejects.toThrow(/built-in/);
      await expect(client.searchTools({ serverId: config.id, requireBuiltin: true })).rejects.toThrow(/built-in/);
    }
    expect(methods).toEqual(['tools/list', 'tools/call']);
  });

  // case: S-437.4
  it('delegates OAuth-backed MCP servers exclusively to hostRpcHandler and fails closed without it', async () => {
    const platformRoot = await makeTempDir();
    const projectStateDir = await makeTempDir();
    await savePlatformMcpServer(platformRoot, {
      id: 'figma',
      name: 'Figma',
      transport: 'http',
      url: 'https://mcp.figma.com/mcp',
      auth: { type: 'oauth', credentialMode: 'per-user' },
      enabled: true,
      allowedTools: ['get_file'],
    });

    const withoutHandler = new PlatformMcpClient({
      platformRoot,
      projectStateDir,
      cwd: projectStateDir,
      securedMode: false,
    });
    await expect(
      withoutHandler.callTool({ serverId: 'figma', toolName: 'get_file', arguments: {} }),
    ).rejects.toThrow(/Host-side OAuth execution/);

    const calls: Array<{ serverId: string; method: string; params: Record<string, unknown> }> = [];
    const withHandler = new PlatformMcpClient({
      platformRoot,
      projectStateDir,
      cwd: projectStateDir,
      securedMode: false,
      hostRpcHandler: async (req) => {
        calls.push({ serverId: req.serverId, method: req.method, params: req.params });
        return { content: [{ type: 'text', text: 'ok-from-host' }] };
      },
    });
    const out = await withHandler.callTool({ serverId: 'figma', toolName: 'get_file', arguments: { id: '123' } });
    expect(out.content).toEqual([{ type: 'text', text: 'ok-from-host' }]);
    expect(calls).toEqual([
      { serverId: 'figma', method: 'tools/call', params: { name: 'get_file', arguments: { id: '123' } } },
    ]);
  });

  // case: S-436.3
  it('enforces allowedRemoteDomains policy during non-OAuth runtime execution', async () => {
    const { saveMcpPolicy } = await import('@kb-labs/core-config');
    const platformRoot = await makeTempDir();
    const projectStateDir = await makeTempDir();
    await savePlatformMcpServer(platformRoot, {
      id: 'blocked-non-oauth',
      name: 'Blocked',
      transport: 'http',
      url: 'https://blocked.example.com/mcp',
      enabled: true,
      allowedTools: ['ping'],
    });
    await saveMcpPolicy(
      platformRoot,
      { allowedRemoteDomains: ['allowed.example.com'] },
      { securedMode: true },
    );

    const client = new PlatformMcpClient({
      platformRoot,
      projectStateDir,
      cwd: projectStateDir,
      securedMode: false,
    });
    await expect(
      client.callTool({ serverId: 'blocked-non-oauth', toolName: 'ping', arguments: {} }),
    ).rejects.toThrow(/allowedRemoteDomains/i);
  });
});

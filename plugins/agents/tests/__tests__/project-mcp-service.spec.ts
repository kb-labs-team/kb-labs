import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectMcpService } from '../../src/mcp/project-service.js';
import { createToolRegistry } from '../../src/tools/index.js';
import { deserialize, serialize } from '@kb-labs/sdk/testing';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { ToolCatalog } from '../../src/core/tools/tool-catalog.js';
import { resolveBuiltinMcpEndpoint } from '../../src/mcp/builtin-endpoint.js';
import { authorizeTool } from '../../src/core/tools/tool-authority.js';
import { createServer } from 'node:http';
import { once } from 'node:events';

const roots: string[] = [];
const previousHome = process.env.KB_HOME;
const previousPlatformRoot = process.env.KB_PLATFORM_ROOT;
afterEach(async () => {
  if (previousHome === undefined) { delete process.env.KB_HOME; } else { process.env.KB_HOME = previousHome; }
  if (previousPlatformRoot === undefined) { delete process.env.KB_PLATFORM_ROOT; } else { process.env.KB_PLATFORM_ROOT = previousPlatformRoot; }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agent-mcp-'));
  roots.push(root);
  process.env.KB_HOME = join(root, 'home');
  delete process.env.KB_PLATFORM_ROOT;
  await mkdir(join(root, 'project'));
  return { root, service: new ProjectMcpService(join(root, 'project')) };
}
const config = { id: 'example', name: 'Example', transport: 'stdio' as const,
  command: 'node', args: ['server.js'], enabled: true, allowedTools: ['read'] };

describe('project MCP settings', () => {
  // case: S-374.8
  it('resolves only the credential-free canonical project MCP endpoint to the live gateway', () => {
    const original = 'http://127.0.0.1:4020/api/v1/projects/prj_test/mcp';
    const server = { id: 'kb-labs', url: original };
    expect(resolveBuiltinMcpEndpoint(server, 'prj_test', 'http://127.0.0.1:4000')).toBe(
      'http://127.0.0.1:4000/api/v1/projects/prj_test/mcp');
    expect(resolveBuiltinMcpEndpoint({ ...server, id: 'custom' }, 'prj_test', 'http://127.0.0.1:4000')).toBe(original);
    expect(resolveBuiltinMcpEndpoint({ ...server, headerRefs: { Authorization: '${KB_MCP_TOKEN}' } }, 'prj_test', 'http://127.0.0.1:4000')).toBe(original);
    expect(resolveBuiltinMcpEndpoint(server, 'prj_other', 'http://127.0.0.1:4000')).toBe(original);
    for (const url of [original + '?token=x', original + '#fragment', original.replace('http:', 'https:'),
      original.replace('127.0.0.1', 'example.test')]) {
      expect(resolveBuiltinMcpEndpoint({ ...server, url }, 'prj_test', 'http://127.0.0.1:4000')).toBe(url);
    }
    expect(resolveBuiltinMcpEndpoint(server, 'prj_test', 'http://example.test')).toBe(original);
  });

  // case: S-374.8
  it('discovers an allowed deferred tool through global search without exposing direct execution', async () => {
    const { root, service } = await fixture();
    const script = join(root, 'catalog.cjs');
    const names = Array.from({ length: 40 }, (_, i) => 'workflow__workflow_runs_list_' + i);
    await writeFile(script, `
      const readline = require('node:readline'); const names = ${JSON.stringify(names)};
      readline.createInterface({input: process.stdin}).on('line', line => {
        const r = JSON.parse(line); if (r.id === undefined) return;
        const result = r.method === 'initialize'
          ? { protocolVersion: r.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { tools: names.map(name => ({ name, description: 'List workflow runs', inputSchema: { type: 'object', properties: {} } })) };
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result}) + '\\n');
      });`);
    await service.save({ ...config, command: process.execPath, args: [script], allowedTools: names.slice(0, 39) });
    const packs = await service.activePacks();
    try {
      const manager = new ToolManager(); packs.forEach(pack => manager.register(pack));
      expect(manager.getTools()).toMatchObject([
        { mcpServerId: config.id, mcpOperation: 'search' },
        { mcpServerId: config.id, mcpOperation: 'call' },
      ]);
      const catalog = new ToolCatalog(manager.getTools());
      expect(catalog.search(names[12]!).tools).toMatchObject([{ name: names[12], via: 'mcp_example_search' }]);
      expect(catalog.search(names[39]!).totalMatches).toBe(0);
      expect(catalog.isActive(names[12]!)).toBe(false);
    } finally { await Promise.all(packs.map(pack => pack.dispose())); }
  });
  // case: S-374.6
  it('defers large catalogs and enforces the exact approved tool name on calls', async () => {
    const { root, service } = await fixture();
    const script = join(root, 'catalog.cjs');
    const names = Array.from({ length: 40 }, (_, index) => 'plugin__operation_' + index);
    await writeFile(script, `
      const readline = require('node:readline');
      const names = ${JSON.stringify(names)};
      readline.createInterface({input: process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        const result = request.method === 'initialize'
          ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : request.method === 'tools/list'
          ? { tools: names.map(name => ({ name, description: 'Project operation ' + name, inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } })) }
          : { content: [{ type: 'text', text: request.params.name + ':' + request.params.arguments.id }] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
      });
    `);
    await service.save({ ...config, command: process.execPath, args: [script], allowedTools: names.slice(0, 39) });
    const mockProposalEndpoint = (svc: ProjectMcpService) => ({
      gatewayUrl: 'http://127.0.0.1:4020',
      projectId: 'prj_test',
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          operation: 'add' | 'update' | 'remove';
          serverId: string;
          config?: typeof config;
          sessionId?: string;
        };
        const p = await svc.propose(body.operation, body.serverId, body.config, body.sessionId);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              proposal: {
                proposalId: p.id,
                operation: p.operation,
                serverId: p.serverId,
                status: p.status,
                createdAt: p.createdAt,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const registry = createToolRegistry({
      workingDir: root,
      sessionId: 'session-one',
      mcp: service,
      pluginEnableEndpoint: mockProposalEndpoint(service),
    });
    for (const [tool, input] of [
      ['mcp_list', {}], ['mcp_test', { id: config.id }], ['mcp_tools', { id: config.id }],
      ['mcp_add', { config: { ...config, id: 'new-server', allowedTools: names.slice(0, 39) } }],
      ['mcp_update', { config: { ...config, command: process.execPath, args: [script], allowedTools: names.slice(0, 39) } }],
    ] as const) {
      const result = await registry.execute(tool, input);
      expect(result.success).toBe(true);
      expect(result.output).not.toContain('plugin__operation_');
      expect(result.output).toContain('39');
    }
    const packs = await service.activePacks();
    try {
      const manager = new ToolManager();
      packs.forEach(pack => manager.register(pack));
      await manager.initializeAll();
      expect(manager.getToolNames()).toEqual(['mcp_example_call', 'mcp_example_search']);
      const search = await manager.execute('mcp_example_search', { query: 'operation_12' });
      expect(search.success).toBe(true);
      expect(JSON.parse(search.output ?? '')).toMatchObject({ tools: [
        { name: 'plugin__operation_12', inputSchema: { properties: { id: { type: 'string' } }, additionalProperties: false } },
      ] });
      const broad = await manager.execute('mcp_example_search', { query: 'plugin' });
      expect(JSON.parse(broad.output ?? '').tools.length).toBeLessThanOrEqual(10);
      expect(await manager.execute('mcp_example_call', { name: names[12], arguments: { id: 'one' } }))
        .toMatchObject({ success: true, output: 'plugin__operation_12:one' });
      expect(await manager.execute('mcp_example_call', { name: names[39], arguments: {} })).toMatchObject({ success: false });
      expect(await manager.execute('mcp_example_call', { name: 'unknown', arguments: {} })).toMatchObject({ success: false });
    } finally { await Promise.all(packs.map(pack => pack.dispose())); }
  });
  // case: S-374.3
  it.each(['http', 'sse'] as const)('discovers a local %s server without saving the draft', async transport => {
    const { service } = await fixture();
    let stream: import('node:http').ServerResponse | undefined;
    const server = createServer(async (req, res) => {
      if (transport === 'sse' && req.method === 'GET') {
        stream = res;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('event: endpoint\ndata: /messages\n\n');
        return;
      }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let body = '';
      for await (const chunk of req) { body += String(chunk); }
      const request = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
      if (request.id === undefined) { res.writeHead(202).end(); return; }
      const result = request.method === 'initialize'
        ? { protocolVersion: request.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] };
      const message = JSON.stringify({ jsonrpc: '2.0', id: request.id, result });
      if (transport === 'sse') {
        stream?.write('event: message\ndata: ' + message + '\n\n');
        res.writeHead(202).end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(message);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('No server address'); }
    try {
      const result = await service.testConfig({ id: 'remote', name: 'Remote', transport,
        url: 'http://127.0.0.1:' + address.port + '/mcp', enabled: true, allowedTools: ['read'] });
      expect(result.tools.map(tool => tool.name)).toEqual(['read']);
      expect(await service.list()).toEqual([]);
    } finally {
      stream?.end();
      server.closeAllConnections();
      server.close();
    }
  });
  // case: S-374.3
  it('discovers and invokes only approved allowed tools from a local server', async () => {
    const { root, service } = await fixture();
    const script = join(root, 'server.cjs');
    await writeFile(script, `
      const readline = require('node:readline');
      readline.createInterface({input: process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        const result = request.method === 'initialize'
          ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : request.method === 'tools/list'
          ? { tools: ['read', 'write'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) }
          : { content: [{ type: 'text', text: 'ok' }] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
      });
    `);
    await service.save({ ...config, command: process.execPath, args: [script] });
    const discovery = await service.test(config.id);
    expect(discovery.tools.map(tool => tool.name)).toEqual(['read', 'write']);
    expect(await service.tools(config.id)).toEqual(discovery);
    const packs = await service.activePacks();
    try {
      expect(packs).toHaveLength(1);
      const manager = new ToolManager();
      packs.forEach(pack => manager.register(pack));
      await manager.initializeAll();
      expect(manager.getToolNames()).toEqual(['read']);
      expect(manager.getTool('read')).toMatchObject({ mcpServerId: config.id, mcpOperation: 'direct' });
      expect(() => serialize(manager.getTools().map(tool => tool.definition))).not.toThrow();
      expect(await manager.execute('read', {})).toMatchObject({ success: true, output: 'ok' });
      await service.save({ ...config, command: process.execPath, args: [script], enabled: false });
      expect(await manager.execute('read', {})).toMatchObject({ success: false });
      const request = { name: 'read', readOnly: false, capability: 'mcp', withinGrantedScope: true, input: {} };
      expect((await authorizeTool(request, 'full')).allowed).toBe(true);
      expect((await authorizeTool(request, 'ask')).allowed).toBe(false);
    } finally { await Promise.all(packs.map(pack => pack.dispose())); }
    await service.save({ ...config, command: process.execPath, args: [script], allowedTools: [] });
    const empty = await service.activePacks();
    try { expect(empty[0]?.tools).toHaveLength(0); }
    finally { await Promise.all(empty.map(pack => pack.dispose())); }
    await service.save({ ...config, enabled: false });
    expect(await service.activePacks()).toEqual([]);
  });
  // case: S-374.4
  it('exposes proposal-only agent tools with serializable definitions and trusted session identity', async () => {
    const { root, service } = await fixture();
    const registry = createToolRegistry({
      workingDir: root,
      sessionId: 'session-one',
      mcp: service,
      pluginEnableEndpoint: {
        gatewayUrl: 'http://127.0.0.1:4020',
        projectId: 'prj_test',
        fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as {
            operation: 'add' | 'update' | 'remove';
            serverId: string;
            config?: typeof config;
            sessionId?: string;
          };
          const p = await service.propose(body.operation, body.serverId, body.config, body.sessionId);
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                proposal: {
                  proposalId: p.id,
                  operation: p.operation,
                  serverId: p.serverId,
                  status: p.status,
                  createdAt: p.createdAt,
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      },
    });
    expect(registry.getToolNames()).toEqual(expect.arrayContaining([
      'mcp_list', 'mcp_add', 'mcp_test', 'mcp_tools', 'mcp_update', 'mcp_remove',
    ]));
    expect(deserialize(serialize(registry.getDefinitions()))).toEqual(registry.getDefinitions());
    const proposalRequest = { name: 'mcp_add', readOnly: false, capability: 'mcp_settings', input: {} };
    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect((await authorizeTool(proposalRequest, mode)).allowed).toBe(true);
    }
    const result = await registry.execute('mcp_add', { config });
    expect(result.success).toBe(true);
    expect(await service.list()).toEqual([]);
    expect(await service.proposals()).toMatchObject([{ sessionId: 'session-one', status: 'pending' }]);
  });
  // case: S-374.4
  it('keeps proposals pending until approved and isolates project settings', async () => {
    const { root, service } = await fixture();
    const proposal = await service.propose('add', config.id, config);
    expect(await service.list()).toEqual([]);
    await expect(service.test(config.id)).rejects.toThrow();
    expect((await service.approve(proposal.id)).status).toBe('approved');
    expect(await service.list()).toEqual([config]);
    expect(await new ProjectMcpService(join(root, 'other')).list()).toEqual([]);
  });
  // case: S-374.3
  it('rejects inline secrets and invalid configuration before saving', async () => {
    const { service } = await fixture();
    await expect(service.save({ ...config, envRefs: { TOKEN: 'plain-secret-value' } })).rejects.toThrow();
    await expect(service.save({ ...config, transport: 'http', url: 'https://user:pass@example.org' })).rejects.toThrow();
    expect(await service.list()).toEqual([]);
  });
  // case: S-374.4
  it('declines changes without applying them and supports removal', async () => {
    const { service } = await fixture();
    await service.save(config);
    const proposal = await service.propose('remove', config.id);
    await service.decline(proposal.id);
    expect(await service.list()).toEqual([config]);
    await service.remove(config.id);
    expect(await service.list()).toEqual([]);
  });
  // ADR-0067: platform MCP inheritance
  it('inherits platform MCP servers from KB_PLATFORM_ROOT and lets project overrides win by id', async () => {
    const { root, service } = await fixture();
    const platformRoot = join(root, 'platform');
    await mkdir(join(platformRoot, '.kb'), { recursive: true });
    process.env.KB_PLATFORM_ROOT = platformRoot;

    // Missing platform file is ignored gracefully.
    expect(await service.list()).toEqual([]);

    const platformShared = {
      id: 'shared',
      name: 'Platform Shared',
      transport: 'http' as const,
      url: 'http://127.0.0.1:4100/mcp',
      enabled: true,
      allowedTools: ['platform_read'],
    };
    const platformOnly = {
      id: 'platform-only',
      name: 'Platform Only',
      transport: 'stdio' as const,
      command: 'node',
      args: ['platform.js'],
      enabled: true,
      allowedTools: ['info'],
    };
    await writeFile(
      join(platformRoot, '.kb', 'mcp-servers.json'),
      JSON.stringify({ servers: [platformShared, platformOnly] }),
      'utf8',
    );

    expect(await service.list()).toEqual([platformShared, platformOnly]);

    // Overriding a platform server via save() writes only to project state (as an add).
    const projectOverride = {
      ...platformShared,
      name: 'Project Shared Override',
      allowedTools: ['project_read'],
    };
    await service.save(projectOverride);
    expect(await service.list()).toEqual([projectOverride, platformOnly]);

    // Another project still sees the unmodified platform defaults.
    const otherProject = join(root, 'other-project');
    await mkdir(otherProject);
    expect(await new ProjectMcpService(otherProject).list()).toEqual([platformShared, platformOnly]);

    // Removing the project override restores the inherited platform server.
    await service.remove('shared');
    expect(await service.list()).toEqual([platformShared, platformOnly]);

    // Proposal operations stay strictly scoped to project state.
    await expect(service.propose('remove', 'platform-only')).rejects.toThrow('Server state changed');
  });

  it('handles Host-initialized project files without proposals and caches discovery for inherited platform servers', async () => {
    const { root, service } = await fixture();
    const platformRoot = join(root, 'platform');
    await mkdir(join(platformRoot, '.kb'), { recursive: true });
    process.env.KB_PLATFORM_ROOT = platformRoot;

    // Simulate a Host-written project file lacking `proposals` key.
    const stateFile = join(root, 'home', 'projects');
    await service.list();
    const { resolveRuntimeStatePath } = await import('@kb-labs/sdk');
    const file = resolveRuntimeStatePath(join(root, 'project'), ['agents', 'mcp-servers.json']);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, JSON.stringify({ servers: [] }), 'utf8');
    void stateFile;

    const proposal = await service.propose('add', 'proj-new', {
      id: 'proj-new',
      name: 'Proj New',
      transport: 'stdio',
      command: 'echo',
      enabled: true,
      allowedTools: [],
    });
    expect(proposal.status).toBe('pending');

    // Write an inherited platform HTTP server and verify test() + tools() succeed.
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let body = '';
      for await (const chunk of req) { body += String(chunk); }
      if (!body.trim()) { res.writeHead(204).end(); return; }
      const rpc = JSON.parse(body) as { id?: number; method: string };
      if (rpc.id === undefined) { res.writeHead(202).end(); return; }
      const result = rpc.method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'plat', version: '1' } }
        : { tools: [{ name: 'plat_ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('No address'); }
    try {
      await writeFile(
        join(platformRoot, '.kb', 'mcp-servers.json'),
        JSON.stringify({
          servers: [{
            id: 'plat-http',
            name: 'Platform HTTP',
            transport: 'http',
            url: `http://127.0.0.1:${address.port}/mcp`,
            enabled: true,
            allowedTools: ['plat_ping'],
          }],
        }),
        'utf8',
      );
      const discovery = await service.test('plat-http', { securedMode: false });
      expect(discovery.tools.map(t => t.name)).toEqual(['plat_ping']);
      const cached = await service.tools('plat-http');
      expect(cached.tools.map(t => t.name)).toEqual(['plat_ping']);
    } finally {
      server.close();
    }
  });
});

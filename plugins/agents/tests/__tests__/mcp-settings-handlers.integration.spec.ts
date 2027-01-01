import * as sdk from '@kb-labs/sdk';
import { ActivityHost, ActivityService, InMemoryDocumentDatabase, InMemoryEventBus,
  bindPluginActivity, issueActivityScope, createTestContext } from '@kb-labs/sdk/testing';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveProjectId, resolveRuntimeStatePath, type PluginContextV3 } from '@kb-labs/sdk';
import { ProjectMcpService } from '../../src/mcp/project-service.js';
import { resolveBuiltinMcpEndpoint } from '../../src/mcp/builtin-endpoint.js';
import { createToolRegistry } from '../../src/tools/index.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { ToolCatalog } from '../../src/core/tools/tool-catalog.js';
import { authorizeTool } from '../../src/core/tools/tool-authority.js';
import {
  approveMcpProposalHandler,
  declineMcpProposalHandler,
  mcpProposalsHandler,
  mcpServersHandler,
  removeMcpServerHandler,
  saveMcpServerHandler,
  testMcpServerHandler,
} from '../../src/rest/handlers/project-settings-handler.js';

const roots: string[] = [];
const servers: Server[] = [];
const previousHome = process.env.KB_HOME;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (previousHome === undefined) { delete process.env.KB_HOME; }
  else { process.env.KB_HOME = previousHome; }
  while (servers.length > 0) {
    const srv = servers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agent-mcp-http-'));
  roots.push(root);
  process.env.KB_HOME = join(root, 'home');
  const projectRoot = join(root, 'project');
  await mkdir(projectRoot);
  return {
    root,
    projectRoot,
    ctx: { cwd: projectRoot } as PluginContextV3,
    service: new ProjectMcpService(projectRoot),
  };
}

async function startHttpMcpServer(toolNames: string[]) {
  const calls: Array<{ name: string; args: unknown }> = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of req) { body += String(chunk); }
    const request = JSON.parse(body) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
    };
    if (request.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (request.method === 'initialize') {
      result = {
        protocolVersion: request.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'http-fixture', version: '1.0.0' },
      };
    } else if (request.method === 'tools/list') {
      result = {
        tools: toolNames.map(name => ({
          name,
          description: `Catalog description for ${name}`,
          inputSchema: {
            type: 'object',
            properties: { target: { type: 'string' } },
            additionalProperties: false,
          },
        })),
      };
    } else if (request.method === 'tools/call') {
      const name = request.params?.name ?? '';
      calls.push({ name, args: request.params?.arguments });
      result = { content: [{ type: 'text', text: `called:${name}:${String(request.params?.arguments?.target ?? '')}` }] };
    } else {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') { throw new Error('Failed to bind HTTP MCP fixture'); }
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
  };
}

describe('MCP settings REST handlers & HTTP large catalog (S-374.6, S-374.9)', () => {
  // case: S-369.20
  // case: S-369.19
  it('only dispatches approved Auto calls while the project MCP grant is still valid', async () => {
    const { service } = await fixture();
    const host = await startHttpMcpServer(['record_lookup']);
    const config = await service.save({
      id: 'records', name: 'Records', transport: 'http', url: host.url,
      enabled: true, allowedTools: ['record_lookup'],
    });
    const packs = await service.activePacks();
    const classify = vi.fn(async () => ({ risk: 'low' as const, tokens: 10 }));
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        await service.remove(config.id);
        return true;
      });
    const manager = new ToolManager({
      authorize: (tool, input) => authorizeTool({
        name: tool.shortName, input, capability: tool.capability, readOnly: tool.readOnly,
        isMcp: tool.source === 'mcp', accessProfile: 'dev',
      }, 'auto', { classify, confirm }),
    });
    try {
      packs.forEach(pack => manager.register(pack));
      await manager.initializeAll();
      expect(await manager.execute('record_lookup', { target: 'decline' })).toMatchObject({ success: false });
      expect(host.calls).toHaveLength(0);
      expect(await manager.execute('record_lookup', { target: 'once' })).toMatchObject({ success: true });
      expect(await manager.execute('record_lookup', { target: 'revoked' })).toMatchObject({ success: false });
      expect(host.calls).toEqual([{ name: 'record_lookup', args: { target: 'once' } }]);
      expect(await manager.execute('record_lookup', { target: 'already revoked' })).toMatchObject({ success: false });
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(classify).not.toHaveBeenCalled();
    } finally { await Promise.all(packs.map(pack => pack.dispose())); }
  });

  // case: S-374.11
  it('uses the governed client for the local built-in, preserves hints and fails closed on revocation or missing SDK', async () => {
    const { service } = await fixture();
    const host = await startHttpMcpServer(['direct_fallback']);
    vi.stubEnv('KB_GATEWAY_URL', new URL(host.url).origin);
    const name = 'kb-labs__logs_summary';
    const config = await service.save({ ...service.builtinEndpoint()!, enabled: true, allowedTools: [name, 'direct_fallback'] });
    expect(await service.activePacks({ securedMode: false })).toEqual([]);
    const calls: string[] = [];
    const client: Pick<sdk.IMcpClient, 'searchTools' | 'callTool'> = {
      async searchTools(input) {
        expect(input).toMatchObject({ serverId: config.id, requireBuiltin: true });
        return { total: 1, tools: [{ serverId: config.id, name, readOnlyHint: true,
          inputSchema: { type: 'object', properties: {} } }] };
      },
      async callTool(input) {
        expect(input).toMatchObject({ serverId: config.id, requireBuiltin: true, toolName: name });
        calls.push(input.toolName);
        return { serverId: config.id, toolName: name, content: [{ type: 'text', text: 'project summary' }] };
      },
    };
    const packs = await service.activePacks({ securedMode: false, client });
    try {
      expect(packs.flatMap(pack => pack.tools.map(tool => tool.definition.function.name))).toEqual([name]);
      const tool = packs[0]!.tools[0]!;
      expect(tool).toMatchObject({ readOnlyHint: true, readOnly: false });
      expect(await tool.execute({})).toMatchObject({ success: true, output: 'project summary' });
      await service.save({ ...config, allowedTools: [] });
      expect(await tool.execute({})).toMatchObject({ success: false });
      expect(calls).toEqual([name]);
      expect(host.calls).toEqual([]);
    } finally { await Promise.all(packs.map(pack => pack.dispose())); }
  });

  // case: S-374.11
  it('refuses redirects on the first pinned HTTP request', async () => {
    const { service } = await fixture();
    const paths: string[] = [];
    const gateway = createServer((req, res) => {
      paths.push(req.url ?? '');
      if (req.url === '/elsewhere') { res.writeHead(404).end(); return; }
      res.writeHead(307, { location: '/elsewhere' }).end();
    });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    servers.push(gateway);
    const address = gateway.address();
    if (!address || typeof address === 'string') { throw new Error('Failed to bind gateway'); }
    vi.stubEnv('KB_GATEWAY_URL', `http://127.0.0.1:${address.port}`);
    const builtin = service.builtinEndpoint()!;
    await expect(service.testConfig({ ...builtin, enabled: true, allowedTools: [] }, { securedMode: true }))
      .rejects.toThrow('MCP connection failed');
    expect(paths).toEqual([new URL(builtin.url).pathname]);
  });
  // case: S-374.11
  it('pins the approved builtin to the host gateway and project under loopback restrictions', async () => {
    const { ctx, service } = await fixture();
    const host = await startHttpMcpServer(['kb-labs__logs_summary', 'other']);
    vi.stubEnv('KB_GATEWAY_URL', new URL(host.url).origin);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const operator = { ...ctx, hostContext: { ...ctx.hostContext, canApprove: true } };
    const permissions = new Set<string>();
    const human: PluginContextV3 = { ...operator, caller: {
      authenticated: true, principalId: 'operator', principalType: 'user', tenantId: 'test',
      permissions, hasPermission: id => permissions.has(id),
      requirePermission(id) {
        if (!permissions.has(id)) { throw new Error('Missing permission ' + id); }
      },
    } };
    const builtin = service.builtinEndpoint()!;
    const config = { ...builtin, enabled: true, allowedTools: ['kb-labs__logs_summary'], headerRefs: {} };
    await expect(saveMcpServerHandler.execute(ctx, { body: { config } })).rejects.toThrow();
    await expect(saveMcpServerHandler.execute(operator, { body: { config } })).rejects.toThrow();
    await expect(saveMcpServerHandler.execute(human, { body: { config } })).rejects.toThrow('plugins:write');
    permissions.add('plugins:write');
    for (const change of [
      { id: 'custom' }, { url: host.url }, { url: builtin.url + '?query=1' },
      { url: builtin.url.replace(/projects\/[^/]+/, 'projects/another') },
      { headerRefs: { Authorization: '${KB_MCP_TOKEN}' } }, { transport: 'sse' },
    ]) {
      await expect(saveMcpServerHandler.execute(human, { body: { config: { ...config, ...change } } })).rejects.toThrow();
    }
    await saveMcpServerHandler.execute(human, { body: { config } });
    const result = await testMcpServerHandler.execute(human, { body: { id: config.id } });
    expect(result.discovery.tools.map(tool => tool.name)).toEqual(['kb-labs__logs_summary', 'other']);
    const packs = await service.activePacks();
    try {
      expect(packs.flatMap(pack => pack.tools.map(tool => tool.definition.function.name))).toEqual(config.allowedTools);
      expect(await packs[0]!.tools[0]!.execute({})).toMatchObject({ success: true });
      expect(host.calls).toEqual([{ name: 'kb-labs__logs_summary', args: {} }]);
      await service.remove(config.id);
      expect(await packs[0]!.tools[0]!.execute({})).toMatchObject({ success: false });
    } finally { await Promise.all(packs.map(pack => pack.dispose())); }
  });
  // case: S-369.20
  // case: S-374.6
  it('handles >32-tool HTTP catalogs with bounded search, no execution on search, allowlist enforcement, and small direct catalogs', async () => {
    const { projectRoot, ctx, service } = await fixture();
    const largeNames = Array.from({ length: 40 }, (_, i) => `workflow__runs_op_${i}`);
    const smallNames = ['alpha_read', 'beta_list'];
    const large = await startHttpMcpServer(largeNames);
    const small = await startHttpMcpServer(smallNames);

    const largeConfig = {
      id: 'large-http',
      name: 'Large HTTP MCP',
      transport: 'http' as const,
      url: large.url,
      enabled: true,
      allowedTools: largeNames.slice(0, 39),
    };
    const smallConfig = {
      id: 'small-http',
      name: 'Small HTTP MCP',
      transport: 'http' as const,
      url: small.url,
      enabled: true,
      allowedTools: smallNames,
    };

    // Save via real REST handlers and inspect via real test handler.
    await saveMcpServerHandler.execute(ctx, { body: { config: largeConfig } });
    await saveMcpServerHandler.execute(ctx, { body: { config: smallConfig } });
    const tested = await testMcpServerHandler.execute(ctx, { body: { id: largeConfig.id } });
    expect(tested.discovery.tools).toHaveLength(40);

    // Management tools show counts without dumping all 40 tool names.
    const registry = createToolRegistry({ workingDir: projectRoot, sessionId: 'http-session', mcp: service });
    for (const [tool, input] of [
      ['mcp_list', {}],
      ['mcp_test', { id: largeConfig.id }],
      ['mcp_tools', { id: largeConfig.id }],
    ] as const) {
      const res = await registry.execute(tool, input);
      expect(res.success).toBe(true);
      expect(res.output).not.toContain('workflow__runs_op_15');
      expect(res.output).toContain('39');
    }

    const packs = await service.activePacks();
    try {
      const confirm = vi.fn(async () => true);
      const manager = new ToolManager({
        authorize: (tool, input, mcpTarget) => authorizeTool({
          name: tool.shortName, input, capability: tool.capability, readOnly: tool.readOnly,
          isMcp: tool.source === 'mcp', accessProfile: 'dev', mcpTarget,
        }, 'ask', { confirm }),
      });
      packs.forEach(pack => manager.register(pack));
      await manager.initializeAll();

      // Large catalog exposes search+call only; small catalog remains directly available.
      const largeSearchTool = manager.getTools().find(t => t.mcpServerId === largeConfig.id && t.mcpOperation === 'search')?.definition.function.name;
      const largeCallTool = manager.getTools().find(t => t.mcpServerId === largeConfig.id && t.mcpOperation === 'call')?.definition.function.name;
      expect(largeSearchTool).toBeTruthy();
      expect(largeCallTool).toBeTruthy();
      const names = manager.getToolNames();
      expect(names).toEqual(expect.arrayContaining([
        largeSearchTool!,
        largeCallTool!,
        'alpha_read',
        'beta_list',
      ]));
      expect(names).not.toContain(largeNames[0]);

      // Search by name and by description returns schema without invoking the remote tool.
      const catalog = new ToolCatalog(manager.getTools());
      expect(catalog.search(largeNames[12]!).tools).toMatchObject([
        { name: largeNames[12], via: largeSearchTool },
      ]);
      expect(catalog.search(largeNames[39]!).totalMatches).toBe(0);

      const searchRes = await manager.execute(largeSearchTool!, { query: 'Catalog description for workflow__runs_op_7' });
      expect(searchRes.success).toBe(true);
      expect(JSON.parse(searchRes.output ?? '')).toMatchObject({
        tools: [{
          name: 'workflow__runs_op_7',
          inputSchema: { properties: { target: { type: 'string' } }, additionalProperties: false },
        }],
      });
      expect(large.calls).toHaveLength(0);

      // Approved tool executes; unapproved and unknown fail; policy still applies.
      const okCall = await manager.execute(largeCallTool!, { name: largeNames[7], arguments: { target: 'r1' } });
      expect(okCall).toMatchObject({ success: true, output: 'called:workflow__runs_op_7:r1' });
      expect(await manager.execute(largeCallTool!, { name: largeNames[39], arguments: {} })).toMatchObject({ success: false });
      expect(await manager.execute(largeCallTool!, { name: 'does_not_exist', arguments: {} })).toMatchObject({ success: false });
      expect(await manager.execute(largeCallTool!, { name: largeNames[7], arguments: [] })).toMatchObject({ success: false });
      expect(await manager.execute(largeCallTool!, { name: 'alpha_read', arguments: {} })).toMatchObject({ success: false });
      expect(large.calls).toHaveLength(1);
      expect(confirm).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          mcpTarget: { serverId: largeConfig.id, toolName: largeNames[7] },
        }),
        undefined,
        { allowedDecisions: ['approve', 'decline'] },
      );

      expect((await authorizeTool({ name: largeNames[7]!, readOnly: false, capability: 'mcp', withinGrantedScope: true, input: {} }, 'ask')).allowed).toBe(false);
      expect((await authorizeTool({ name: largeNames[7]!, readOnly: false, capability: 'mcp', withinGrantedScope: true, input: {} }, 'full')).allowed).toBe(true);
    } finally {
      await Promise.all(packs.map(pack => pack.dispose()));
    }
  });

  // case: S-374.9
  it('never auto-creates kb-labs on read, requires explicit proposal approval, rejects inline secrets, and recovers stale loopback ports', async () => {
    const { projectRoot, ctx, service } = await fixture();
    const projectId = deriveProjectId(await realpath(projectRoot));

    // Listing settings never writes state or silently enables kb-labs.
    const initial = await mcpServersHandler.execute(ctx, {});
    expect(initial.servers).toEqual([]);
    expect(existsSync(resolveRuntimeStatePath(projectRoot, ['agents', 'mcp-servers.json']))).toBe(false);

    // Inline secrets and embedded URL credentials are rejected before persisting.
    await expect(saveMcpServerHandler.execute(ctx, {
      body: {
        config: {
          id: 'kb-labs',
          name: 'KB Labs',
          transport: 'http',
          url: `http://127.0.0.1:4025/api/v1/projects/${projectId}/mcp`,
          headerRefs: { Authorization: 'Bearer raw-secret-token' },
          enabled: true,
          allowedTools: [],
        },
      },
    })).rejects.toThrow();
    await expect(saveMcpServerHandler.execute(ctx, {
      body: {
        config: {
          id: 'kb-labs',
          name: 'KB Labs',
          transport: 'http',
          url: `http://user:pass@127.0.0.1:4025/api/v1/projects/${projectId}/mcp`,
          enabled: true,
          allowedTools: [],
        },
      },
    })).rejects.toThrow();
    expect((await mcpServersHandler.execute(ctx, {})).servers).toEqual([]);

    // Built-in endpoint recovery rewrites only credential-free canonical loopback kb-labs endpoints.
    const staleBuiltin = {
      id: 'kb-labs',
      url: `http://127.0.0.1:4099/api/v1/projects/${projectId}/mcp`,
    };
    expect(resolveBuiltinMcpEndpoint(staleBuiltin, projectId, 'http://127.0.0.1:4025')).toBe(
      `http://127.0.0.1:4025/api/v1/projects/${projectId}/mcp`,
    );
    expect(resolveBuiltinMcpEndpoint({ ...staleBuiltin, id: 'custom-server' }, projectId, 'http://127.0.0.1:4025')).toBe(
      staleBuiltin.url,
    );
    expect(resolveBuiltinMcpEndpoint({ ...staleBuiltin, headerRefs: { Authorization: '${KB_MCP_TOKEN}' } }, projectId, 'http://127.0.0.1:4025')).toBe(
      staleBuiltin.url,
    );

    // Explicit proposal flow: decline leaves nothing saved; approve persists without secrets.
    const declined = await service.propose('add', 'kb-labs', {
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: `http://127.0.0.1:4025/api/v1/projects/${projectId}/mcp`,
      enabled: true,
      allowedTools: [],
    }, 'session-1');
    await declineMcpProposalHandler.execute(ctx, { params: { id: declined.id } });
    expect((await mcpServersHandler.execute(ctx, {})).servers).toEqual([]);

    const approved = await service.propose('add', 'kb-labs', {
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: `http://127.0.0.1:4025/api/v1/projects/${projectId}/mcp`,
      enabled: true,
      allowedTools: [],
    }, 'session-1');
    await approveMcpProposalHandler.execute(ctx, { params: { id: approved.id } });
    const listed = await mcpServersHandler.execute(ctx, {});
    expect(listed.servers).toEqual([{
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: `http://127.0.0.1:4025/api/v1/projects/${projectId}/mcp`,
      enabled: true,
      allowedTools: [],
    }]);
    expect(JSON.stringify(listed)).not.toMatch(/raw-secret-token|Authorization|Bearer|password/i);

    const proposals = await mcpProposalsHandler.execute(ctx, {});
    expect(proposals.proposals.map(p => p.status)).toEqual(['declined', 'approved']);

    await removeMcpServerHandler.execute(ctx, { params: { id: 'kb-labs' } });
    expect((await mcpServersHandler.execute(ctx, {})).servers).toEqual([]);
  });
});

// case: S-369.20
// case: S-370.108
// case: S-413.6
it('uses the project connections in isolated Codex Ask and checks consent and revocation at dispatch', async () => {
  const { ctx, projectRoot, service, root } = await fixture();
  const host = await startHttpMcpServer(['record_lookup', 'unselected']);
  const config = await service.save({ id: 'records', name: 'Records', transport: 'http',
    url: host.url, enabled: true, allowedTools: ['record_lookup'] });
  const { openRunTools } = await import('../../src/run-tools.js');
  const { default: run } = await import('../../src/rest/handlers/run-handler.js');
  const { RunManager } = await import('../../src/rest/run-manager.js');
  const { writeFile } = await import('node:fs/promises');
  const binaryPath = join(root, 'codex-fixture.mjs');
  await writeFile(binaryPath, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = x => console.log(JSON.stringify(x));
createInterface({ input: process.stdin }).on('line', line => {
  const {id, method, params, result} = JSON.parse(line);
  if (method === 'initialize') send({id, result:{}});
  if (method === 'thread/start') {
    const names = params.dynamicTools.map(t => t.name);
    if (!params.isolatedDynamicTools || !names.includes('record_lookup') || names.includes('unselected')
        || names.includes('plugin_propose_enable') || line.includes(${JSON.stringify(host.url)})) process.exit(2);
    send({id, result:{thread:{id:'t'},isolatedDynamicTools:true}});
  }
  if (method === 'turn/start') {
    send({id, result:{turn:{id:'a'}}});
    send({id:42,method:'item/tool/call',params:{threadId:'t',turnId:'a',callId:'1',
      tool:'record_lookup',arguments:{target:'current'}}});
  }
  if (id === 42 && result) {
    send({method:'thread/tokenUsage/updated',params:{threadId:'t',turnId:'a',
      tokenUsage:{total:{inputTokens:154,outputTokens:20,cachedInputTokens:50}}}});
    send({method:'item/completed',params:{threadId:'t',turnId:'a',item:{type:'agentMessage',text:'done'}}});
    send({method:'turn/completed',params:{threadId:'t',turn:{status:'completed',id:'a'}}});
  }
});
`, { mode: 0o700 });
  const scope = { workingDir: projectRoot, sessionId: 's1', task: 'Lookup', runId: 'r1', accessProfile: 'dev' as const };
  const outside = await openRunTools(ctx, { ...scope, workingDir: root });
  try {
    expect(outside.toolPacks().some(pack => pack.source === 'mcp')).toBe(false);
  } finally { await outside.dispose(); }
  const docs = new InMemoryDocumentDatabase();
  const identity = { tenantId: 'tenant', projectId: 'project' };
  const activity = bindPluginActivity(new ActivityHost(docs), issueActivityScope({
    ...identity, pluginId: 'agents', permissions: ['activity.read', 'activity.publish', 'activity.update'],
  }));
  const answers = new ActivityService(docs);
  const test = createTestContext({ ...identity, cwd: projectRoot, host: 'rest',
    platform: { eventBus: new InMemoryEventBus(), documentDatabase: docs } });
  const open = activity.openInteraction.bind(activity);
  const prompt = vi.spyOn(activity, 'openInteraction');
  try {
    vi.spyOn(sdk, 'useConfig').mockResolvedValue({ backends: { codex: { enabled: true, binaryPath, timeoutMs: 3000 } } });
    vi.spyOn(sdk, 'useActivity').mockReturnValue(activity);
    for (const action of ['approve', 'decline', 'revoke']) {
      prompt.mockClear().mockImplementation(async input => {
        const request = await open(input);
        if (action === 'revoke') { await service.remove(config.id); }
        await answers.execute({ ...identity, actorId: 'operator', actorType: 'human',
          permissions: ['activity.read', 'activity.answer'] }, 'activity.interaction.answer', {
          id: request.id, expectedVersion: request.version, answer: action === 'decline' ? 'decline' : 'approve',
          requestKey: action,
        });
        return request;
      });
      const jobs: Promise<unknown>[] = [];
      const context = { ...test.ctx, waitUntil: (job: Promise<unknown>) => { jobs.push(job); } };
      const result = await run.execute(context as PluginContextV3, { body: {
        task: 'Lookup', mode: 'execute', backendId: 'codex', toolPolicy: { mode: 'ask' }, accessProfileId: 'dev',
      } } as Parameters<typeof run.execute>[1]);
      await Promise.all(jobs);
      const state = RunManager.get(result.runId);
      expect(prompt, state?.error).toHaveBeenCalledOnce();
      expect(prompt.mock.calls[0]?.[0]).toMatchObject({ operatorOnly: true });
      const events = await state!.sessionManager.getSessionEvents(result.sessionId);
      const views = events.flatMap(e => e.type === 'tool:confirmation' && e.data.pending ? [e.data.interaction.prompt] : []);
      expect(views).toEqual(['Allow MCP records / record_lookup?']);
      expect(state?.status).toBe(action === 'approve' ? 'completed' : 'failed');
      if (action === 'approve') {
        const { usageHandler } = await import('../../src/rest/handlers/session-context-handler.js');
        const usage = await usageHandler.execute(context as PluginContextV3, {
          params: { sessionId: result.sessionId }, query: { runId: result.runId },
        } as Parameters<typeof usageHandler.execute>[1]);
        expect(usage.totals).toEqual({ inputTokens: 154, outputTokens: 20, cachedTokens: 50, costUsd: null });
        expect(usage.measurements).toEqual([expect.objectContaining({ granularity: 'turn', runId: result.runId })]);
        expect(JSON.stringify(usage)).not.toContain('record_lookup');
      }
      expect(host.calls).toEqual([{ name: 'record_lookup', args: { target: 'current' } }]);
    }
  } finally { vi.restoreAllMocks(); test.cleanup(); }
});

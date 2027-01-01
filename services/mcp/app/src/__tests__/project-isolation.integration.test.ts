import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoOpLogger, UnavailableLogReader } from '@kb-labs/core-platform/noop';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { openCatalog } from '@kb-labs/core-registry';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import type { Policy } from '@kb-labs/core-policy';
import { McpDaemonServer } from '../server.js';

interface McpToolsListPayload {
  result?: {
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
  };
}

async function listCatalog(port: number, id: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const eventData = body.split(/\r?\n/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim()).filter(Boolean).at(-1);
  const payload = JSON.parse(eventData ?? body) as McpToolsListPayload;
  return payload.result?.tools ?? [];
}

async function listTools(port: number, id: number): Promise<string[]> {
  return (await listCatalog(port, id)).map(tool => tool.name);
}

describe('project-scoped MCP tool catalog isolation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startProjectMcp(
    projectRoot: string,
    plugins: Array<{ id: string; dir: string; command: string }>,
    overrides: { authMode?: 'local' | 'secured'; gatewayUrl?: string; projectId?: string; logs?: UnavailableLogReader; localSimulatePermissions?: string[] } = {},
  ) {
    await writeFile(join(projectRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "plugins/*"\n');
    for (const plugin of plugins) {
      const pluginRoot = join(projectRoot, 'plugins', plugin.dir);
      await mkdir(join(pluginRoot, 'dist'), { recursive: true });
      await writeFile(join(pluginRoot, 'package.json'), JSON.stringify({
        name: plugin.id,
        version: '1.0.0',
        kb: { manifest: './dist/manifest.js' },
      }));
      await writeFile(join(pluginRoot, 'dist', 'manifest.json'), JSON.stringify({
        schema: 'kb.plugin/3',
        id: plugin.id,
        version: '1.0.0',
        cli: { commands: [{
          path: plugin.command,
          describe: `Command for ${plugin.id}`,
          handler: `dist/commands/${plugin.command}.js`,
          operationType: 'read',
          flags: [],
        }] },
      }));
    }
    const catalog = await openCatalog({ platformRoot: projectRoot, projectRoot }, { resolvePlatformVersion: async () => 'test' });
    const daemon = new McpDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger: new NoOpLogger(),
      cache: new InMemoryCache(),
      catalog,
      platform: {
        analytics: { track: async () => undefined },
        documentDatabase: createInMemoryDocumentDatabase(),
        logs: overrides.logs,
      } as unknown as PlatformContainer,
      projectRoot,
      projectId: overrides.projectId,
      localSimulatePermissions: overrides.localSimulatePermissions,
      policy: { schemaVersion: '1.0', default: 'allow', rules: [] } satisfies Policy,
      authMode: overrides.authMode ?? 'local',
      ...(overrides.gatewayUrl ? { gatewayUrl: overrides.gatewayUrl } : {}),
      localMcpAuth: 'optional',
    });
    const address = await daemon.start();
    cleanups.push(async () => {
      try { await daemon.stop(); } finally {
        await catalog.dispose();
        await rm(projectRoot, { recursive: true, force: true });
      }
    });
    return Number(new URL(address).port);
  }

  // case: S-374.15, S-374.13, S-473.20, S-374.16
  it('only summarizes scoped events, checks grants on direct calls and rejects invalid intervals', async () => {
    const logs = new UnavailableLogReader();
    const from = '2026-12-28T20:00:00.000Z';
    const to = '2026-12-28T20:26:00.000Z';
    const record = { level: 'warn' as const, source: 'runner', timestamp: Date.parse(from), message: 'private message', fields: { projectId: 'A', tenantId: 'local' } };
    const query = vi.spyOn(logs, 'query').mockResolvedValue({
      source: 'persistence', total: 5, hasMore: false, logs: [
        { ...record, id: '1' },
        { ...record, id: '2', fields: { projectId: 'B', tenantId: 'local' } },
        { ...record, id: '3', fields: { projectId: 'A', tenantId: 'other' } },
        { ...record, id: '4', fields: {} },
        { ...record, id: '5', level: 'error' },
      ],
    });
    const port = await startProjectMcp(await mkdtemp(join(tmpdir(), 'kb-mcp-log-')), [], { projectId: 'A', logs });
    const name = 'kb-labs__logs_summary';
    const catalog = await listCatalog(port, 1);
    for (const read of [name, 'kb-labs__scaffold_preview']) {
      expect(catalog.find(tool => tool.name === read)?.annotations?.readOnlyHint).toBe(true);
    }
    async function call(target: number, args: Record<string, unknown>) {
      const response = await fetch(`http://127.0.0.1:${target}/api/v1/mcp`, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain('private message');
      const data = body.split(/\r?\n/).find(line => line.startsWith('data:'));
      return JSON.parse(data ? data.slice(5) : body).result.structuredContent;
    }
    expect(await call(port, { from, to })).toMatchObject({
      ok: true, data: { from, to, complete: true, counts: { warn: 1, error: 1 },
        warningSources: [{ source: 'runner', count: 1 }], errorSources: [{ source: 'runner', count: 1 }], example: { at: from, source: 'runner' } },
    });
    for (const invalid of [
      { from: to, to: from }, { from: 'invalid', to }, { from, to, projectId: 'B' },
      {}, { from }, { to }, { lastMinutes: 0 }, { lastMinutes: 1441 }, { lastMinutes: 1.5 },
      { lastMinutes: '30' }, { lastMinutes: null }, { lastMinutes: 30, from }, { lastMinutes: 30, to },
      { lastMinutes: 30, from, to }, { lastMinutes: 30, projectId: 'B' },
    ]) {
      expect(await call(port, invalid)).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_MCP_INVALID_ARGUMENTS' } });
    }
    const denied = await startProjectMcp(await mkdtemp(join(tmpdir(), 'kb-mcp-denied-')), [],
      { projectId: 'A', logs, localSimulatePermissions: [] });
    expect(await listTools(denied, 3)).not.toContain(name);
    expect(await call(denied, { from, to })).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(await call(denied, { lastMinutes: 30 })).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(query).toHaveBeenCalledTimes(1);
    for (const grant of ['projects:read', 'project-log-summary:read']) {
      const partial = await startProjectMcp(await mkdtemp(join(tmpdir(), 'kb-mcp-partial-')), [],
        { projectId: 'A', logs, localSimulatePermissions: [grant] });
      expect(await listTools(partial, 3)).not.toContain(name);
      expect(await call(partial, { from, to })).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    }
    expect(query).toHaveBeenCalledTimes(1);
    const scoped = await startProjectMcp(await mkdtemp(join(tmpdir(), 'kb-mcp-summary-')), [],
      { projectId: 'A', logs, localSimulatePermissions: ['projects:read', 'project-log-summary:read'] });
    expect(await listTools(scoped, 4)).toContain(name);
    query.mockResolvedValueOnce({ source: 'persistence', total: 2, hasMore: false, logs: [
      { ...record, id: 'a' }, { ...record, id: 'b', fields: { projectId: 'A' } },
    ] });
    expect(await call(scoped, { from, to })).toMatchObject({ ok: true, data: { counts: { warn: 1 } } });
    query.mockResolvedValueOnce({ source: 'persistence', total: 1400, hasMore: true, logs: [{ ...record, id: '6' }] });
    expect(await call(port, { from, to })).toMatchObject({ ok: true, data: { complete: false, counts: { warn: 1 } } });
    expect(query).toHaveBeenCalledTimes(3);
    expect(await call(port, { from, to, source: 'other' })).toMatchObject({
      ok: true, data: { counts: { warn: 0, error: 0 }, errorSources: [] },
    });
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'warn', source: 'other' }), { limit: 1000 });
    expect(catalog.find(tool => tool.name === name)).toMatchObject({
      inputSchema: { properties: { lastMinutes: { type: 'integer', minimum: 1, maximum: 1440 } } },
    });
    const end = Date.parse(to);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(end);
    try {
      for (const lastMinutes of [1, 30, 1440]) {
        const start = end - lastMinutes * 60_000;
        const included = lastMinutes >= 26 ? 1 : 0;
        expect(await call(scoped, { lastMinutes, source: 'runner' })).toMatchObject({
          ok: true, data: { from: new Date(start).toISOString(), to, complete: true,
            counts: { warn: included, error: included, fatal: 0 } },
        });
        expect(query).toHaveBeenLastCalledWith({ from: start, to: end, level: 'warn', source: 'runner' }, { limit: 1000 });
      }
    } finally {
      clock.mockRestore();
    }
    query.mockRejectedValueOnce(new Error('log reader offline'));
    expect(await call(port, { from, to })).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_LOGS_UNAVAILABLE' } });
  });

  // case: S-196.8
  it('builds each MCP tool catalog solely for its owning project without cross-project leakage across interleaved calls', async () => {
    const projectA = await mkdtemp(join(tmpdir(), 'kb-mcp-proj-a-'));
    const projectB = await mkdtemp(join(tmpdir(), 'kb-mcp-proj-b-'));

    const portA = await startProjectMcp(projectA, [
      { id: '@fixture/alpha-only', dir: 'alpha-only', command: 'ping' },
    ]);
    const portB = await startProjectMcp(projectB, [
      { id: '@fixture/beta-only', dir: 'beta-only', command: 'pong' },
    ]);

    const toolsA1 = await listTools(portA, 1);
    const toolsB1 = await listTools(portB, 2);
    // Interleave requests back to A and B to confirm neither connection retargets.
    const toolsA2 = await listTools(portA, 3);
    const toolsB2 = await listTools(portB, 4);

    expect(toolsA1).toContain('fixture-alpha-only__ping');
    expect(toolsA1).not.toContain('fixture-beta-only__pong');
    expect(toolsA2).toEqual(toolsA1);

    expect(toolsB1).toContain('fixture-beta-only__pong');
    expect(toolsB1).not.toContain('fixture-alpha-only__ping');
    expect(toolsB2).toEqual(toolsB1);
  });

  // case: S-140.5
  it('rejects calling a project A tool through project B with an explicit unknown-tool error', async () => {
    const projectA = await mkdtemp(join(tmpdir(), 'kb-mcp-s140-a-'));
    const projectB = await mkdtemp(join(tmpdir(), 'kb-mcp-s140-b-'));
    const portA = await startProjectMcp(projectA, [{ id: '@fixture/alpha-only', dir: 'alpha-only', command: 'ping' }]);
    const portB = await startProjectMcp(projectB, [{ id: '@fixture/beta-only', dir: 'beta-only', command: 'pong' }]);

    expect(await listTools(portA, 1)).toContain('fixture-alpha-only__ping');
    expect(await listTools(portB, 2)).not.toContain('fixture-alpha-only__ping');

    const response = await fetch(`http://127.0.0.1:${portB}/api/v1/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'fixture-alpha-only__ping', arguments: {} },
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    const eventData = body.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim()).filter(Boolean).at(-1);
    const payload = JSON.parse(eventData ?? body) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(payload.result?.isError).toBe(true);
    expect(payload.result?.content?.[0]?.text ?? '').toMatch(/unknown|not found|tools\/list/i);
  });

  // case: S-140.6
  it('rejects missing and invalid bearer tokens in secured mode with KB_AUTH_REQUIRED and no tool catalog', async () => {
    const project = await mkdtemp(join(tmpdir(), 'kb-mcp-s140-sec-'));
    const port = await startProjectMcp(
      project,
      [{ id: '@fixture/sec-only', dir: 'sec-only', command: 'secret' }],
      { authMode: 'secured', gatewayUrl: 'http://127.0.0.1:49999' },
    );

    for (const headers of [
      { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: 'Bearer invalid-token' },
    ]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(response.status).toBe(401);
      const json = await response.json() as { ok: boolean; error: { code: string; hint: string; correlationId: string } };
      expect(json).toMatchObject({
        ok: false,
        error: {
          code: 'KB_AUTH_REQUIRED',
          correlationId: expect.any(String),
          hint: expect.stringContaining('kb auth login'),
        },
      });
      expect(JSON.stringify(json)).not.toContain('fixture-sec-only__secret');
    }
  });
});

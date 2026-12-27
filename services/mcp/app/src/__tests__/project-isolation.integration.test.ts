import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { openCatalog } from '@kb-labs/core-registry';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import type { Policy } from '@kb-labs/core-policy';
import { McpDaemonServer } from '../server.js';

interface McpToolsListPayload {
  result?: {
    tools?: Array<{ name: string }>;
  };
}

async function listTools(port: number, id: number): Promise<string[]> {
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
  return (payload.result?.tools ?? []).map(tool => tool.name);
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
    overrides: { authMode?: 'local' | 'secured'; gatewayUrl?: string } = {},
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
      } as unknown as PlatformContainer,
      projectRoot,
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

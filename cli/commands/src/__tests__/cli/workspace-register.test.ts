import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { noopTraceContext, noopUI, type PluginContextV3 } from '@kb-labs/plugin-contracts';
import { workspaceRegister } from '../../commands/system/workspace-agent/register.js';

const temps: string[] = [];
const prevKbHome = process.env.KB_HOME;

afterEach(async () => {
  if (prevKbHome === undefined) { delete process.env.KB_HOME; } else { process.env.KB_HOME = prevKbHome; }
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeCtx(cwd: string) {
  const output: string[] = [];
  const errors: string[] = [];
  const json: unknown[] = [];
  const ctx = {
    host: 'cli',
    requestId: 'req-ws-reg',
    pluginId: '@kb-labs/system',
    pluginVersion: '1.0.0',
    cwd,
    ui: {
      ...noopUI,
      info: (msg: string) => output.push(msg),
      write: (msg: string) => output.push(msg),
      error: (msg: string) => errors.push(msg),
      json: (val: unknown) => json.push(val),
    },
    platform: {},
    runtime: { fs: {}, fetch: globalThis.fetch, env: (k: string) => process.env[k] },
    api: {},
    hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    trace: noopTraceContext,
  } as unknown as PluginContextV3;
  return { ctx, output, errors, json };
}

describe('kb workspace register', () => {
  // case: S-142.4
  it('rejects an invalid gateway URL without modifying an existing agent credential file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-ws-reg-bad-'));
    temps.push(root);
    const home = join(root, 'home');
    await mkdir(home, { recursive: true });
    const existingPath = join(home, 'agent.json');
    const sentinel = JSON.stringify({ hostId: 'existing-host', gatewayUrl: 'https://keep.example.test' });
    await writeFile(existingPath, sentinel, 'utf8');
    process.env.KB_HOME = home;

    const { ctx, errors, json } = makeCtx(root);
    const code = await workspaceRegister.run(ctx, [], {
      gateway: 'not-a-url',
      name: 'test-machine',
      workspace: [root],
      json: true,
    });
    expect(code).not.toBe(0);
    expect([...errors, JSON.stringify(json)].join(' ')).toMatch(/http:\/\/ or https:\/\//i);
    expect(await readFile(existingPath, 'utf8')).toBe(sentinel);
  });

  // case: S-142.1
  it('registers with a loopback gateway, writes agent.json, and omits clientSecret from output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-ws-reg-ok-'));
    temps.push(root);
    const home = join(root, 'home');
    await mkdir(home, { recursive: true });
    process.env.KB_HOME = home;

    const issuedSecret = ['unit', 'test', 'client', 'placeholder'].join('-');
    const server = http.createServer((req, res) => {
      if (req.url === '/auth/register' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ hostId: 'host-e2e-1', clientId: 'client-e2e-1', clientSecret: issuedSecret }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const port = (server.address() as AddressInfo).port;

    try {
      const { ctx, output, errors, json } = makeCtx(root);
      const code = await workspaceRegister.run(ctx, [], {
        gateway: `http://127.0.0.1:${port}`,
        name: 'test-machine',
        workspace: [root],
        json: true,
      });
      expect(code).toBe(0);
      expect([...output, ...errors, JSON.stringify(json)].join(' ')).not.toContain(issuedSecret);

      const saved = JSON.parse(await readFile(join(home, 'agent.json'), 'utf8')) as Record<string, unknown>;
      expect(saved.hostId).toBe('host-e2e-1');
      expect(saved.clientId).toBe('client-e2e-1');
      expect(saved.clientSecret).toBe(issuedSecret);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });
});

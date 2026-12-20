import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import {
  CredentialsManager,
  SessionManager,
  saveToken,
  loadToken,
  tokensFilePath,
} from '@kb-labs/sdk/gateway';
import { registryPost, registryPostMultipart, resolveRegistryTarget } from '../registry-http.js';
import authLoginCommand from '../commands/auth-login.js';
import authStatusCommand from '../commands/auth-status.js';
import authLogoutCommand from '../commands/auth-logout.js';
import { manifest } from '../manifest.js';

interface RecordedRequest {
  method: string;
  url: string;
  host: string;
  authorization?: string;
  authorHandle?: string;
}

async function startOriginServer(requests: RecordedRequest[], label: string): Promise<{ server: http.Server; origin: string }> {
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      host: req.headers.host ?? '',
      authorization: req.headers.authorization,
      authorHandle: typeof req.headers['x-author-handle'] === 'string' ? req.headers['x-author-handle'] : undefined,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      server: label,
      host: req.headers.host,
      path: req.url,
      authorization: req.headers.authorization,
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}` };
}

function makeCtx(cwd: string): PluginCommandContextV3 {
  return {
    host: 'cli',
    requestId: 'req-cross-origin-test',
    pluginId: '@kb-labs/marketplace-registry',
    pluginVersion: '0.1.0',
    cwd,
    ui: {
      write: () => {},
      error: () => {},
      success: () => {},
      warn: () => {},
      info: () => {},
      json: () => {},
      chain: () => {},
    },
  } as unknown as PluginCommandContextV3;
}

describe('cross-origin marketplace registry authentication (real two-origin HTTP)', () => {
  let platformServer: http.Server;
  let registryServer: http.Server;
  let originA: string;
  let originB: string;
  const requestsA: RecordedRequest[] = [];
  const requestsB: RecordedRequest[] = [];

  let tmpHome: string;
  let tmpProject: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['KB_HOME', 'KB_GATEWAY_URL', 'KB_REGISTRY_URL', 'KB_REGISTRY_TOKEN', 'KB_REGISTRY_AUTHOR_HANDLE'] as const;

  beforeAll(async () => {
    const serverA = await startOriginServer(requestsA, 'platform-a');
    const serverB = await startOriginServer(requestsB, 'registry-b');
    platformServer = serverA.server;
    registryServer = serverB.server;
    originA = serverA.origin;
    originB = serverB.origin;
    expect(originA).not.toBe(originB);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => platformServer.close(() => resolve()));
    await new Promise<void>((resolve) => registryServer.close(() => resolve()));
  });

  beforeEach(async () => {
    requestsA.length = 0;
    requestsB.length = 0;
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-cross-origin-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-cross-origin-proj-'));
    process.env.KB_HOME = tmpHome;
    process.env.KB_GATEWAY_URL = originA;
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) { delete process.env[key]; }
      else { process.env[key] = savedEnv[key]; }
    }
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('declares KB_REGISTRY_TOKEN, KB_REGISTRY_URL, KB_REGISTRY_AUTHOR_HANDLE and hub auth commands in manifest', () => {
    expect(manifest.permissions.env?.read).toEqual(
      expect.arrayContaining(['KB_GATEWAY_URL', 'KB_REGISTRY_URL', 'KB_REGISTRY_AUTHOR_HANDLE', 'KB_REGISTRY_TOKEN']),
    );
    const paths = manifest.cli.commands.map((command) => command.path);
    expect(paths).toEqual(expect.arrayContaining(['hub auth login', 'hub auth status', 'hub auth logout']));
  });

  // case: S-026.7
  it('fails closed with KB_AUTH_REQUIRED naming Registry B when only Platform A has credentials', async () => {
    const expiresAt = Date.now() + 600_000;
    await new SessionManager().save({
      gatewayUrl: originA,
      accessToken: 'session-token-a',
      refreshToken: 'session-refresh-a',
      expiresAt,
      email: 'alice@platform-a.test',
    });
    await new CredentialsManager().save({
      gatewayUrl: originA,
      accessToken: 'machine-token-a',
      refreshToken: 'machine-refresh-a',
      expiresAt,
    });
    await saveToken({
      gatewayUrl: originA,
      token: 'api-token-a',
      handle: 'alice',
      createdAt: Date.now(),
    });

    await expect(
      registryPostMultipart('/packages/publish', Buffer.from('tarball'), { meta: '{}' }, 'alice', {
        registryUrl: originB,
        cwd: tmpProject,
      }),
    ).rejects.toMatchObject({
      envelope: {
        code: 'KB_AUTH_REQUIRED',
        details: { gatewayUrl: originB },
        hint: expect.stringContaining(originB),
      },
    });

    expect(requestsA).toHaveLength(0);
    expect(requestsB).toHaveLength(0);
  });

  // case: S-026.6, S-216.6
  it('sends publish strictly to Registry B with KB_REGISTRY_TOKEN and never rewrites host to Platform A', async () => {
    await new SessionManager().save({
      gatewayUrl: originA,
      accessToken: 'session-token-a',
      refreshToken: 'session-refresh-a',
      expiresAt: Date.now() + 600_000,
    });
    process.env.KB_REGISTRY_TOKEN = 'env-registry-b-token';

    const response = await registryPostMultipart<Record<string, unknown>>(
      '/packages/publish',
      Buffer.from('fake-tarball-bytes'),
      { meta: JSON.stringify({ name: 'demo-plugin' }) },
      'kirill',
      { registryUrl: originB, cwd: tmpProject },
    );

    expect(response.server).toBe('registry-b');
    expect(requestsA).toHaveLength(0);
    expect(requestsB).toHaveLength(1);
    expect(requestsB[0]).toMatchObject({
      method: 'POST',
      url: '/api/v1/registry/packages/publish',
      authorization: 'Bearer env-registry-b-token',
      authorHandle: 'kirill',
    });
  });

  // case: S-216.6, S-026.6
  it('supports hub auth login/status/logout with 0600 tokens.json, origin isolation, and env override', async () => {
    const ctx = makeCtx(tmpProject);
    await new SessionManager().save({
      gatewayUrl: originA,
      accessToken: 'platform-a-session',
      refreshToken: 'platform-a-refresh',
      expiresAt: Date.now() + 600_000,
    });

    const loginResult = await authLoginCommand.execute(ctx, {
      argv: [],
      flags: { registry: originB, token: 'stored-token-b', handle: 'hub-author', name: 'CI', json: true },
    });
    expect(loginResult).toMatchObject({ registryUrl: originB, handle: 'hub-author', name: 'CI' });

    const stat = await fs.stat(tokensFilePath());
    expect(stat.mode & 0o777).toBe(0o600);

    const statusResult = await authStatusCommand.execute(ctx, {
      argv: [],
      flags: { registry: originB, json: true },
    });
    expect(statusResult).toMatchObject({
      registryUrl: originB,
      authenticated: true,
      hasSession: false,
      hasMachineCredential: false,
    });
    expect(JSON.stringify(statusResult)).not.toContain('stored-token-b');

    await registryPost('/packages/check', { ping: true }, { registryUrl: originB, cwd: tmpProject });
    expect(requestsA).toHaveLength(0);
    expect(requestsB).toHaveLength(1);
    expect(requestsB[0]?.authorization).toBe('Bearer stored-token-b');

    // KB_REGISTRY_TOKEN overrides stored token for target origin
    process.env.KB_REGISTRY_TOKEN = 'override-token-b';
    await registryPost('/packages/check', { ping: true }, { registryUrl: originB, cwd: tmpProject });
    expect(requestsB).toHaveLength(2);
    expect(requestsB[1]?.authorization).toBe('Bearer override-token-b');
    delete process.env.KB_REGISTRY_TOKEN;

    // Logout removes only Registry B's token; Platform A session stays untouched
    const logoutResult = await authLogoutCommand.execute(ctx, {
      argv: [],
      flags: { registry: originB, json: true },
    });
    expect(logoutResult).toEqual({ registryUrl: originB, removed: true });
    expect(await loadToken(originB)).toBeNull();
    expect(await new SessionManager().load(originA)).toMatchObject({ accessToken: 'platform-a-session' });
  });

  // case: S-216.7
  it('reads legacy single-object credentials.json and preserves multiple origins without cross-origin leak', async () => {
    const expiresAt = Date.now() + 600_000;
    const legacyPath = path.join(tmpHome, 'credentials.json');
    await fs.writeFile(legacyPath, JSON.stringify({
      gatewayUrl: originA,
      accessToken: 'legacy-machine-a',
      refreshToken: 'legacy-refresh-a',
      expiresAt,
    }), 'utf-8');

    await new CredentialsManager().save({
      gatewayUrl: originB,
      accessToken: 'machine-b',
      refreshToken: 'refresh-b',
      expiresAt,
    });

    await registryPost('/packages/check', { ok: true }, { registryUrl: originB, cwd: tmpProject });
    expect(requestsA).toHaveLength(0);
    expect(requestsB).toHaveLength(1);
    expect(requestsB[0]?.authorization).toBe('Bearer machine-b');

    expect(await new CredentialsManager().load(originA)).toMatchObject({ accessToken: 'legacy-machine-a' });
  });

  it('never silently falls back to KB_GATEWAY_URL and resolves kind:registry from marketplace.sources', async () => {
    await expect(resolveRegistryTarget({ cwd: tmpProject })).rejects.toMatchObject({
      envelope: { code: 'KB_CONFIG_INVALID' },
    });

    await fs.mkdir(path.join(tmpProject, '.kb'), { recursive: true });
    await fs.writeFile(path.join(tmpProject, '.kb', 'kb.config.json'), JSON.stringify({
      marketplace: {
        sources: [
          { kind: 'npm', url: 'https://registry.npmjs.org' },
          { kind: 'registry', url: originB },
        ],
      },
    }), 'utf-8');

    await expect(resolveRegistryTarget({ cwd: tmpProject })).resolves.toEqual({
      origin: originB,
      baseUrl: `${originB}/api/v1/registry`,
    });
  });
});

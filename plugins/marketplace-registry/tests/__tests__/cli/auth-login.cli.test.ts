import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { createTestContext } from '@kb-labs/sdk/testing';
import authLoginCommand from '../../../src/commands/auth-login.js';

const ENV_KEYS = ['KB_HOME', 'KB_GATEWAY_URL', 'KB_REGISTRY_URL', 'KB_REGISTRY_TOKEN', 'KB_REGISTRY_AUTHOR_HANDLE'] as const;

describe('@kb-labs/marketplace-registry auth-login CLI command', () => {
  let tmpHome: string;
  let tmpProject: string;
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-login-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-login-proj-'));
    process.env.KB_HOME = tmpHome;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  // audit: marketplace-registry auth-login saves token to real 0600 tokens.json with handle and name
  it('persists API token with 0600 permissions and reports metadata in text and json modes', async () => {
    const registryUrl = 'https://registry.example.test';
    const fixtureToken = ['mkt', 'login', 'fixture', 'tok'].join('_');
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authLoginCommand.execute(ctx, {
      argv: [],
      flags: {
        registry: registryUrl,
        token: fixtureToken,
        handle: 'author-a',
        name: 'ci-publish',
        json: false,
      },
    });

    const expectedPath = tokensFilePath();
    expect(result).toEqual({
      registryUrl,
      handle: 'author-a',
      name: 'ci-publish',
      path: expectedPath,
    });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      `Saved API token for ${registryUrl}`,
      expect.objectContaining({
        summary: {
          Registry: registryUrl,
          Handle: 'author-a',
          Name: 'ci-publish',
          Store: expectedPath,
        },
      }),
    );

    const stat = await fs.stat(expectedPath);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await loadToken(registryUrl)).toMatchObject({
      gatewayUrl: registryUrl,
      token: fixtureToken,
      handle: 'author-a',
      name: 'ci-publish',
    });
  });

  // audit: marketplace-registry auth-login reads token and handle from env and suppresses text in json mode
  it('accepts KB_REGISTRY_TOKEN and KB_REGISTRY_AUTHOR_HANDLE from environment', async () => {
    const registryUrl = 'https://hub.example.test';
    const envToken = ['mkt', 'env', 'fixture', 'tok'].join('_');
    process.env.KB_REGISTRY_URL = registryUrl;
    process.env.KB_REGISTRY_TOKEN = envToken;
    process.env.KB_REGISTRY_AUTHOR_HANDLE = 'env-author';

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authLoginCommand.execute(ctx, {
      argv: [],
      flags: { json: true },
    });

    expect(result).toMatchObject({
      registryUrl,
      handle: 'env-author',
      path: tokensFilePath(),
    });
    expect(ctx.ui.success).not.toHaveBeenCalled();
    expect(await loadToken(registryUrl)).toMatchObject({
      token: envToken,
      handle: 'env-author',
    });
  });

  // audit: marketplace-registry auth-login rejects conflicting flags, missing token, and unconfigured registry
  it('returns typed validation/config failures for invalid login invocations', async () => {
    const fixtureToken = ['mkt', 'conflict', 'tok'].join('_');
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const conflict = await authLoginCommand.execute(ctx, {
      argv: [],
      flags: { registry: 'https://registry.example.test', token: fixtureToken, 'token-stdin': true },
    });
    expect(conflict).toMatchObject({
      ok: false,
      error: { message: 'Choose either --token or --token-stdin, not both.' },
    });

    const missingToken = await authLoginCommand.execute(ctx, {
      argv: [],
      flags: { registry: 'https://registry.example.test' },
    });
    expect(missingToken).toMatchObject({
      ok: false,
      error: { message: 'An API token is required.' },
    });

    const missingRegistry = await authLoginCommand.execute(ctx, {
      argv: [],
      flags: { token: fixtureToken },
    });
    expect(missingRegistry).toMatchObject({
      ok: false,
      error: { code: 'KB_CONFIG_INVALID' },
    });
  });
});

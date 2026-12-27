import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadToken, saveToken } from '@kb-labs/sdk/gateway';
import { createTestContext } from '@kb-labs/sdk/testing';
import authLogoutCommand from '../../../src/commands/auth-logout.js';

const ENV_KEYS = ['KB_HOME', 'KB_GATEWAY_URL', 'KB_REGISTRY_URL', 'KB_REGISTRY_TOKEN', 'KB_REGISTRY_AUTHOR_HANDLE'] as const;

describe('@kb-labs/marketplace-registry auth-logout CLI command', () => {
  let tmpHome: string;
  let tmpProject: string;
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-logout-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-logout-proj-'));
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

  // audit: marketplace-registry auth-logout removes only the targeted origin token
  it('removes saved token for target origin while preserving other origins', async () => {
    const originA = 'https://alpha.example.test';
    const originB = 'https://beta.example.test';
    const tokenA = ['mkt', 'alpha', 'fixture', 'tok'].join('_');
    const tokenB = ['mkt', 'beta', 'fixture', 'tok'].join('_');

    await saveToken({ gatewayUrl: originA, token: tokenA, createdAt: Date.now() });
    await saveToken({ gatewayUrl: originB, token: tokenB, createdAt: Date.now() });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const removed = await authLogoutCommand.execute(ctx, {
      argv: [],
      flags: { registry: originA, json: false },
    });
    expect(removed).toEqual({ registryUrl: originA, removed: true });
    expect(ctx.ui.write).toHaveBeenCalledWith(`Removed saved API token for ${originA}.\n`);
    expect(await loadToken(originA)).toBeNull();
    expect(await loadToken(originB)).toMatchObject({ token: tokenB });

    const second = await authLogoutCommand.execute(ctx, {
      argv: [],
      flags: { registry: originA, json: false },
    });
    expect(second).toEqual({ registryUrl: originA, removed: false });
    expect(ctx.ui.write).toHaveBeenCalledWith(`No saved API token found for ${originA}.\n`);
  });

  // audit: marketplace-registry auth-logout fails cleanly when no registry URL is configured
  it('returns KB_CONFIG_INVALID when no registry target is configured', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authLogoutCommand.execute(ctx, {
      argv: [],
      flags: { json: true },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_CONFIG_INVALID' },
    });
  });
});

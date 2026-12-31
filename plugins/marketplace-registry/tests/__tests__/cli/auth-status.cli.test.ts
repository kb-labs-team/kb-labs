import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialsManager, SessionManager, saveToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { createTestContext } from '@kb-labs/sdk/testing';
import authStatusCommand from '../../../src/commands/auth-status.js';

const ENV_KEYS = ['KB_HOME', 'KB_GATEWAY_URL', 'KB_REGISTRY_URL', 'KB_REGISTRY_TOKEN', 'KB_REGISTRY_AUTHOR_HANDLE'] as const;

describe('@kb-labs/marketplace-registry auth-status CLI command', () => {
  let tmpHome: string;
  let tmpProject: string;
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-status-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-status-proj-'));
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

  // audit: marketplace-registry auth-status reports unauthenticated state with empty store
  it('reports unauthenticated state and helpful message when no credentials exist', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authStatusCommand.execute(ctx, {
      argv: [],
      flags: { json: false },
    });

    expect(result).toEqual({
      authenticated: false,
      status: 'Not signed in',
      scope: 'unknown (imported token)',
      tokens: [],
      storePath: tokensFilePath(),
      note: 'Your Hub publisher account is separate from your Platform account (check `kb auth status`).',
    });
    expect(ctx.ui.write).toHaveBeenCalledWith(
      expect.stringContaining('Status: Not signed in'),
    );
    expect(ctx.ui.write).toHaveBeenCalledWith(
      expect.stringContaining('kb hub auth register --registry <url> --handle <your-handle>'),
    );
  });

  // audit: marketplace-registry auth-status isolates origins, flags expired tokens, and never leaks secrets
  it('filters by registry origin, reports session/machine credential flags, and omits raw tokens', async () => {
    const originA = 'https://alpha.example.test';
    const originB = 'https://beta.example.test';
    const secretTokenA = ['mkt', 'status', 'secret', 'a'].join('_');
    const secretTokenB = ['mkt', 'status', 'secret', 'b'].join('_');

    await saveToken({
      gatewayUrl: originA,
      token: secretTokenA,
      handle: 'alice',
      name: 'expired-key',
      createdAt: Date.now() - 100_000,
      expiresAt: Date.now() - 1_000,
    });
    await saveToken({
      gatewayUrl: originB,
      token: secretTokenB,
      handle: 'bob',
      name: 'active-key',
      createdAt: Date.now(),
    });
    await new SessionManager().save({
      gatewayUrl: originA,
      accessToken: ['session', 'tok', 'a'].join('_'),
      refreshToken: ['refresh', 'tok', 'a'].join('_'),
      expiresAt: Date.now() + 60_000,
    });
    await new CredentialsManager().save({
      gatewayUrl: originA,
      accessToken: ['machine', 'tok', 'a'].join('_'),
      refreshToken: ['machine', 'ref', 'a'].join('_'),
      expiresAt: Date.now() + 60_000,
    });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const scoped = await authStatusCommand.execute(ctx, {
      argv: [],
      flags: { registry: originA, json: true },
    });
    expect(scoped).toMatchObject({
      registryUrl: originA,
      authenticated: true,
      hasSession: true,
      hasMachineCredential: true,
      tokens: [
        expect.objectContaining({
          registryUrl: originA,
          handle: 'alice',
          name: 'expired-key',
          expired: true,
        }),
      ],
    });
    expect(JSON.stringify(scoped)).not.toContain(secretTokenA);
    expect(JSON.stringify(scoped)).not.toContain(secretTokenB);

    await authStatusCommand.execute(ctx, {
      argv: [],
      flags: { registry: originA, json: false },
    });
    expect(ctx.ui.write).toHaveBeenCalledWith(
      expect.stringContaining(`Registry: ${originA}\nHandle: alice\nScope: unknown (imported token)`),
    );
    expect(ctx.ui.write).toHaveBeenCalledWith(
      expect.stringContaining('Status: Expired [expired-key]'),
    );
    expect(ctx.ui.write).toHaveBeenCalledWith(`Session: ${originA}\n`);
    expect(ctx.ui.write).toHaveBeenCalledWith(`Machine credential: ${originA}\n`);
  });
});

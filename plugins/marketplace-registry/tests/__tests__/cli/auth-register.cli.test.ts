import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { createTestContext } from '@kb-labs/sdk/testing';
import authRegisterCommand from '../../../src/commands/auth-register.js';

const ENV_KEYS = [
  'KB_HOME',
  'KB_GATEWAY_URL',
  'KB_REGISTRY_URL',
  'KB_REGISTRY_TOKEN',
  'KB_REGISTRY_AUTHOR_HANDLE',
  'KB_REGISTRY_NEW_PASSWORD',
] as const;

function makeRecoveryCodes(): string[] {
  return Array.from({ length: 8 }, (_, idx) => `ABCD-EFGH-JKLM-234${idx + 2}`);
}

describe('@kb-labs/marketplace-registry auth-register CLI command', () => {
  let tmpHome: string;
  let tmpProject: string;
  let server: http.Server;
  let origin: string;
  let lastRequestBody: Record<string, unknown> | undefined;
  let lastPat = '';
  let lastCodes: string[] = [];
  let nextStatus = 201;
  let nextOverride: Record<string, unknown> | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: Array<() => void> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        lastRequestBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        if (nextOverride) {
          res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextOverride));
          return;
        }
        lastPat = ['kbl', 'pat', randomBytes(24).toString('base64url')].join('_');
        lastCodes = makeRecoveryCodes();
        res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            data: {
              userId: 'user-reg-1',
              tenantId: 'hub',
              handle: String(lastRequestBody?.handle ?? '').toLowerCase(),
              token: lastPat,
              tokenId: 'tid-reg-1',
              expiresAt: Date.now() + 86_400_000,
              scopes: ['registry:publish'],
              recoveryCodes: lastCodes,
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
    const addr = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-reg-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-reg-proj-'));
    process.env.KB_HOME = tmpHome;
    lastRequestBody = undefined;
    nextStatus = 201;
    nextOverride = undefined;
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

  it('registers publisher, saves PAT with 0600, writes recovery codes file with 0600, and hides secrets in JSON mode', async () => {
    const testPw = `HubA!${randomBytes(6).toString('hex')}`;
    const codesPath = path.join(tmpProject, 'codes', 'hub-recovery.txt');
    process.env.KB_REGISTRY_NEW_PASSWORD = testPw;

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authRegisterCommand.execute(ctx, {
      argv: [],
      flags: {
        registry: origin,
        handle: 'Alice-Dev',
        name: 'laptop-key',
        'recovery-codes-out': codesPath,
        json: true,
      },
    });

    expect(lastRequestBody).toMatchObject({
      handle: 'alice-dev',
      tokenName: 'laptop-key',
    });
    expect(lastRequestBody?.['password']).toBe(testPw);

    expect(result).toMatchObject({
      registryUrl: origin,
      userId: 'user-reg-1',
      handle: 'alice-dev',
      tokenId: 'tid-reg-1',
      scopes: ['registry:publish'],
      storePath: tokensFilePath(),
      recoveryCodesPath: codesPath,
    });
    expect(JSON.stringify(result)).not.toContain(lastPat);
    expect(JSON.stringify(result)).not.toContain(lastCodes[0]!);
    expect(ctx.ui.success).not.toHaveBeenCalled();

    const codesStat = await fs.stat(codesPath);
    expect(codesStat.mode & 0o777).toBe(0o600);
    expect((await fs.readFile(codesPath, 'utf-8')).trim().split('\n')).toEqual(lastCodes);

    const tokenStat = await fs.stat(tokensFilePath());
    expect(tokenStat.mode & 0o777).toBe(0o600);
    expect(await loadToken(origin)).toMatchObject({
      gatewayUrl: origin,
      token: lastPat,
      handle: 'alice-dev',
      name: 'laptop-key',
      scopes: ['registry:publish'],
    });
  });

  it('prints recovery codes once in text mode when --recovery-codes-out is omitted', async () => {
    const testPw = `HubA!${randomBytes(6).toString('hex')}`;
    process.env.KB_REGISTRY_NEW_PASSWORD = testPw;

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authRegisterCommand.execute(ctx, {
      argv: [],
      flags: {
        registry: origin,
        handle: 'bob-dev',
        json: false,
      },
    });

    expect(result).toMatchObject({ handle: 'bob-dev', registryUrl: origin });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      `Registered Hub publisher @bob-dev on ${origin}`,
      expect.any(Object),
    );
    expect(ctx.ui.write).toHaveBeenCalledWith(expect.stringContaining(lastCodes[0]!));
    expect(ctx.ui.write).toHaveBeenCalledWith(expect.stringContaining(lastCodes[7]!));
  });

  it('rejects invalid handles, JSON mode without --recovery-codes-out, and missing secret input', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const reserved = await authRegisterCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'kb-labs' },
    });
    expect(reserved).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('reserved') },
    });

    const jsonNoOut = await authRegisterCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'alice-dev', json: true },
    });
    expect(jsonNoOut).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('--recovery-codes-out') },
    });

    const missingSecret = await authRegisterCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'alice-dev' },
    });
    expect(missingSecret).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('required in non-interactive mode') },
    });
  });

  it('does not overwrite saved tokens when the Hub returns a malformed 2xx payload', async () => {
    const existingPat = ['kbl', 'pat', randomBytes(24).toString('base64url')].join('_');
    const testPw = `HubA!${randomBytes(6).toString('hex')}`;
    process.env.KB_REGISTRY_NEW_PASSWORD = testPw;

    const { saveToken } = await import('@kb-labs/sdk/gateway');
    await saveToken({
      gatewayUrl: origin,
      token: existingPat,
      handle: 'alice-dev',
      createdAt: Date.now(),
    });

    nextStatus = 201;
    nextOverride = { ok: true, data: { userId: 'u1', tokenId: 't1', handle: 'alice-dev', token: 'invalid', scopes: ['registry:publish'] } };

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const failed = await authRegisterCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'alice-dev' },
    });
    expect(failed).toMatchObject({
      ok: false,
      error: { code: 'KB_MARKETPLACE_TRANSPORT_FAILED' },
    });
    expect(await loadToken(origin)).toMatchObject({ token: existingPat });
  });
});

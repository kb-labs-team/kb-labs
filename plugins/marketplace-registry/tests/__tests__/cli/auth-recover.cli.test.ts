import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadToken, saveToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { createTestContext } from '@kb-labs/sdk/testing';
import authRecoverCommand from '../../../src/commands/auth-recover.js';

const ENV_KEYS = [
  'KB_HOME',
  'KB_GATEWAY_URL',
  'KB_REGISTRY_URL',
  'KB_REGISTRY_TOKEN',
  'KB_REGISTRY_AUTHOR_HANDLE',
  'KB_REGISTRY_RECOVERY_CODE',
  'KB_REGISTRY_NEW_PASSWORD',
] as const;

function makeRecoveryCodes(): string[] {
  return Array.from({ length: 8 }, (_, idx) => `WXYZ-EFGH-JKLM-567${idx + 2}`);
}

describe('@kb-labs/marketplace-registry auth-recover CLI command', () => {
  let tmpHome: string;
  let tmpProject: string;
  let server: http.Server;
  let origin: string;
  let lastRequestBody: Record<string, unknown> | undefined;
  let lastPat = '';
  let lastCodes: string[] = [];
  let nextStatus = 200;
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
              userId: 'user-rec-1',
              tenantId: 'hub',
              handle: String(lastRequestBody?.handle ?? '').toLowerCase(),
              token: lastPat,
              tokenId: 'tid-rec-1',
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
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-rec-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mkt-rec-proj-'));
    process.env.KB_HOME = tmpHome;
    lastRequestBody = undefined;
    nextStatus = 200;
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

  it('recovers account, rotates local PAT and recovery codes file with 0600, and hides secrets in JSON mode', async () => {
    const oldCode = 'ABCD-EFGH-JKLM-2342';
    const nextPw = `HubB!${randomBytes(6).toString('hex')}`;
    const codesPath = path.join(tmpProject, 'new-recovery-codes.txt');

    await saveToken({
      gatewayUrl: origin,
      token: ['kbl', 'pat', randomBytes(24).toString('base64url')].join('_'),
      handle: 'alice-dev',
      createdAt: Date.now() - 10_000,
    });
    process.env.KB_REGISTRY_RECOVERY_CODE = oldCode;
    process.env.KB_REGISTRY_NEW_PASSWORD = nextPw;

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authRecoverCommand.execute(ctx, {
      argv: [],
      flags: {
        registry: origin,
        name: 'recovered-key',
        'recovery-codes-out': codesPath,
        json: true,
      },
    });

    expect(lastRequestBody).toMatchObject({
      handle: 'alice-dev',
      code: oldCode,
      newPassword: nextPw,
      tokenName: 'recovered-key',
    });

    expect(result).toMatchObject({
      registryUrl: origin,
      userId: 'user-rec-1',
      handle: 'alice-dev',
      tokenId: 'tid-rec-1',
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

    expect(await loadToken(origin)).toMatchObject({
      gatewayUrl: origin,
      token: lastPat,
      handle: 'alice-dev',
      name: 'recovered-key',
    });
  });

  it('prints rotated recovery codes once in text mode when --recovery-codes-out is omitted', async () => {
    const oldCode = 'ABCD-EFGH-JKLM-2343';
    const nextPw = `HubB!${randomBytes(6).toString('hex')}`;
    process.env.KB_REGISTRY_RECOVERY_CODE = oldCode;
    process.env.KB_REGISTRY_NEW_PASSWORD = nextPw;

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const result = await authRecoverCommand.execute(ctx, {
      argv: [],
      flags: {
        registry: origin,
        handle: 'bob-dev',
        json: false,
      },
    });

    expect(result).toMatchObject({ handle: 'bob-dev', registryUrl: origin });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      `Recovered Hub publisher @bob-dev on ${origin}`,
      expect.any(Object),
    );
    expect(ctx.ui.write).toHaveBeenCalledWith(expect.stringContaining(lastCodes[0]!));
  });

  it('validates missing handle, reserved handle, and JSON mode without --recovery-codes-out', async () => {
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const missingHandle = await authRecoverCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin },
    });
    expect(missingHandle).toMatchObject({
      ok: false,
      error: { message: 'Author handle is required for recovery.' },
    });

    const reservedHandle = await authRecoverCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'admin' },
    });
    expect(reservedHandle).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('reserved') },
    });

    const jsonNoOut = await authRecoverCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'alice-dev', json: true },
    });
    expect(jsonNoOut).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('--recovery-codes-out') },
    });
  });

  it('propagates 401 KB_AUTH_REQUIRED when server rejects recovery code', async () => {
    process.env.KB_REGISTRY_RECOVERY_CODE = 'DEAD-BEEF-2345-6789';
    process.env.KB_REGISTRY_NEW_PASSWORD = `HubB!${randomBytes(6).toString('hex')}`;
    nextStatus = 401;
    nextOverride = {
      ok: false,
      error: { code: 'KB_AUTH_REQUIRED', message: 'Invalid or already consumed recovery code.' },
    };

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/marketplace-registry',
      host: 'cli',
      cwd: tmpProject,
    });
    cleanups.push(cleanup);

    const failed = await authRecoverCommand.execute(ctx, {
      argv: [],
      flags: { registry: origin, handle: 'alice-dev' },
    });
    expect(failed).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_REQUIRED' },
    });
  });
});

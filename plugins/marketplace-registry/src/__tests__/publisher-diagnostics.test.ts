import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { SessionManager, loadToken, saveToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { readRecoveryInputs, readSecretInput } from '../auth-prompts.js';
import { classifyRegistryHttpError } from '../diagnostics.js';
import { registryPost, registryPostMultipart } from '../registry-http.js';
import authRegisterCommand from '../commands/auth-register.js';
import authRecoverCommand from '../commands/auth-recover.js';
import authLoginCommand from '../commands/auth-login.js';
import authStatusCommand from '../commands/auth-status.js';
import authLogoutCommand from '../commands/auth-logout.js';
import { manifest } from '../manifest.js';

function makeMockHub() {
  const requests: Array<{ method: string; url: string; authorization?: string; body?: string }> = [];
  const issuedSecrets: string[] = [];
  const issuedCodes: string[] = [];
  let nextMode:
    | 'ok'
    | 'malformed'
    | 'malformed-auth-json'
    | 'official-forbidden'
    | 'official-forbidden-generic-hint'
    | 'auth-forbidden'
    | 'publisher-permission-required'
    | 'invalid-manifest'
    | 'invalid-metadata'
    | 'tarball-too-large'
    | 'archive-invalid'
    | 'version-exists' = 'ok';

  const makePat = () => ['kbl', 'pat', randomBytes(24).toString('base64url')].join('_');
  const makeCodes = () =>
    Array.from({ length: 8 }, (_, i) => `ABCD-EFGH-JKLM-234${i + 2}`);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf-8');
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: rawBody,
      });

      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (nextMode === 'malformed') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>proxy error</html>');
        return;
      }
      if (nextMode === 'malformed-auth-json') {
        sendJson(200, { ok: true, data: { userId: 'u1', tokenId: 't1', handle: 'alice', token: 'not-a-valid-pat', scopes: ['registry:publish'] } });
        return;
      }
      if (nextMode === 'official-forbidden') {
        sendJson(403, { error: { code: 'OFFICIAL_NAMESPACE_FORBIDDEN' } });
        return;
      }
      if (nextMode === 'official-forbidden-generic-hint') {
        sendJson(403, { error: { code: 'OFFICIAL_NAMESPACE_FORBIDDEN', hint: 'Contact support.' } });
        return;
      }
      if (nextMode === 'auth-forbidden') {
        sendJson(403, { error: { code: 'KB_AUTH_FORBIDDEN' } });
        return;
      }
      if (nextMode === 'publisher-permission-required') {
        sendJson(403, { error: { code: 'PUBLISHER_PERMISSION_REQUIRED' } });
        return;
      }
      if (nextMode === 'invalid-manifest') {
        sendJson(422, { error: { code: 'INVALID_MANIFEST', message: 'Missing manifest id' } });
        return;
      }
      if (nextMode === 'invalid-metadata') {
        sendJson(422, { error: { code: 'INVALID_METADATA', message: 'Invalid readme' } });
        return;
      }
      if (nextMode === 'tarball-too-large') {
        sendJson(422, { error: { code: 'TARBALL_TOO_LARGE', message: 'Archive exceeds limit' } });
        return;
      }
      if (nextMode === 'archive-invalid') {
        sendJson(422, { error: { code: 'ARCHIVE_INVALID', message: 'Unresolved workspace:* dep' } });
        return;
      }
      if (nextMode === 'version-exists') {
        sendJson(409, { error: { code: 'VERSION_ALREADY_EXISTS' } });
        return;
      }

      if (req.url === '/auth/signup' || req.url === '/auth/recover/code') {
        const parsed = JSON.parse(rawBody) as { handle: string };
        const secret = makePat();
        const codes = makeCodes();
        issuedSecrets.push(secret);
        issuedCodes.push(...codes);
        sendJson(req.url === '/auth/signup' ? 201 : 200, {
          ok: true,
          data: {
            ok: true,
            userId: 'user-hub-1',
            tenantId: 'hub',
            handle: parsed.handle,
            token: secret,
            tokenId: `tid-${randomBytes(4).toString('hex')}`,
            expiresAt: Date.now() + 3600_000,
            scopes: ['registry:publish'],
            recoveryCodes: codes,
          },
        });
        return;
      }

      if (req.url === '/auth/hub/login') {
        const parsed = JSON.parse(rawBody) as { handle: string };
        const secret = makePat();
        issuedSecrets.push(secret);
        sendJson(200, {
          ok: true,
          data: {
            ok: true,
            userId: 'user-hub-1',
            tenantId: 'hub',
            handle: parsed.handle,
            token: secret,
            tokenId: `tid-${randomBytes(4).toString('hex')}`,
            expiresAt: Date.now() + 3600_000,
            scopes: ['registry:publish'],
          },
        });
        return;
      }

      sendJson(200, { ok: true });
    });
  });

  return {
    server,
    requests,
    issuedSecrets,
    issuedCodes,
    setMode: (mode: typeof nextMode) => { nextMode = mode; },
    reset: () => {
      requests.length = 0;
      issuedSecrets.length = 0;
      issuedCodes.length = 0;
      nextMode = 'ok';
    },
  };
}

function makeCtx(cwd: string): { ctx: PluginCommandContextV3; output: string[] } {
  const output: string[] = [];
  const ctx = {
    host: 'cli',
    requestId: 'req-hub-diag-test',
    pluginId: '@kb-labs/marketplace-registry',
    pluginVersion: '0.1.0',
    cwd,
    ui: {
      write: (text: string) => { output.push(text); },
      error: (text: string) => { output.push(text); },
      success: (text: string, opts?: { summary?: Record<string, string> }) => {
        output.push(text);
        if (opts?.summary) {
          output.push(JSON.stringify(opts.summary));
        }
      },
      warn: (text: string) => { output.push(text); },
      info: (text: string) => { output.push(text); },
      json: () => {},
      chain: () => {},
    },
  } as unknown as PluginCommandContextV3;
  return { ctx, output };
}

describe('Hub publisher CLI UX, anti-confusion diagnostics, and distributed persistence failure', () => {
  const hub = makeMockHub();
  let hubOrigin: string;
  let platformOrigin: string;
  let tmpHome: string;
  let tmpProject: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'KB_HOME',
    'KB_GATEWAY_URL',
    'KB_REGISTRY_URL',
    'KB_REGISTRY_TOKEN',
    'KB_REGISTRY_AUTHOR_HANDLE',
    'KB_REGISTRY_RECOVERY_CODE',
    'KB_REGISTRY_NEW_PASSWORD',
  ] as const;

  beforeAll(async () => {
    await new Promise<void>((resolve) => { hub.server.listen(0, '127.0.0.1', resolve); });
    const port = (hub.server.address() as AddressInfo).port;
    hubOrigin = `http://127.0.0.1:${port}`;
    platformOrigin = 'http://127.0.0.1:49999';
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { hub.server.close(() => resolve()); });
  });

  beforeEach(async () => {
    hub.reset();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-hub-cli-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-hub-cli-proj-'));
    process.env.KB_HOME = tmpHome;
    process.env.KB_GATEWAY_URL = platformOrigin;
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) { delete process.env[key]; }
      else { process.env[key] = savedEnv[key]; }
    }
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('declares hub auth register/recover with --recovery-codes-out and recovery env vars in manifest', () => {
    const paths = manifest.cli.commands.map((c) => c.path);
    expect(paths).toEqual(expect.arrayContaining([
      'hub auth register',
      'hub auth recover',
      'hub auth login',
      'hub auth status',
      'hub auth logout',
    ]));
    expect(manifest.permissions.env?.read).toEqual(
      expect.arrayContaining(['KB_REGISTRY_RECOVERY_CODE', 'KB_REGISTRY_NEW_PASSWORD']),
    );
    const registerCmd = manifest.cli.commands.find((c) => c.path === 'hub auth register');
    const recoverCmd = manifest.cli.commands.find((c) => c.path === 'hub auth recover');
    expect(registerCmd?.flags?.some((f) => f.name === 'recovery-codes-out')).toBe(true);
    expect(recoverCmd?.flags?.some((f) => f.name === 'recovery-codes-out')).toBe(true);
  });

  // case: S-026.8
  it('explains Platform vs Hub separation with zero network calls when only Platform A is signed in', async () => {
    await new SessionManager().save({
      gatewayUrl: platformOrigin,
      accessToken: 'platform-a-only-session',
      refreshToken: 'platform-a-only-refresh',
      expiresAt: Date.now() + 600_000,
    });

    await expect(
      registryPostMultipart('/packages/publish', Buffer.from('tar'), { meta: '{}' }, 'alice', {
        registryUrl: hubOrigin,
        cwd: tmpProject,
      }),
    ).rejects.toMatchObject({
      envelope: {
        code: 'KB_AUTH_REQUIRED',
        details: { gatewayUrl: hubOrigin },
        hint: expect.stringMatching(/separate from your Platform account.*kb hub auth register.*kb hub auth login/is),
      },
    });
    expect(hub.requests).toHaveLength(0);

    const { ctx, output } = makeCtx(tmpProject);
    const status = await authStatusCommand.execute(ctx, { argv: [], flags: { registry: hubOrigin } });
    expect(status).toMatchObject({ authenticated: false, status: 'Not signed in' });
    const text = output.join('\n');
    expect(text).toContain('separate from your Platform account');
    expect(text).toContain('kb auth status');
    expect(text).toContain('kb hub auth register');
    expect(text).toContain('kb hub auth login');
  });

  it('requires --recovery-codes-out in --json mode and keeps JSON output secret-free', async () => {
    process.env.KB_REGISTRY_NEW_PASSWORD = 'AuthorPassword!1';

    // Rejected BEFORE any network call when --recovery-codes-out is omitted in --json mode
    const badRegCtx = makeCtx(tmpProject);
    const badReg = await authRegisterCommand.execute(badRegCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', json: true },
    });
    expect(badReg).toMatchObject({ ok: false });
    expect(hub.requests).toHaveLength(0);

    const badRecCtx = makeCtx(tmpProject);
    const badRec = await authRecoverCommand.execute(badRecCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', json: true },
    });
    expect(badRec).toMatchObject({ ok: false });
    expect(hub.requests).toHaveLength(0);

    // Valid --json --recovery-codes-out writes 8 codes to 0600 file and omits secrets from JSON result
    const codesFile = path.join(tmpProject, 'secrets', 'codes.txt');
    const regCtx = makeCtx(tmpProject);
    const regRes = await authRegisterCommand.execute(regCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', json: true, 'recovery-codes-out': codesFile },
    });
    expect(regRes).toMatchObject({
      registryUrl: hubOrigin,
      handle: 'alice',
      scopes: ['registry:publish'],
      recoveryCodesPath: codesFile,
    });
    const regJson = JSON.stringify(regRes);
    expect(regJson).not.toContain('recoveryCodes"');
    expect(regJson).not.toContain(hub.issuedSecrets[0]!);
    expect(regJson).not.toContain(hub.issuedCodes[0]!);
    expect(regCtx.output).toHaveLength(0);
    expect((await fs.stat(codesFile)).mode & 0o777).toBe(0o600);
    const savedCodes = (await fs.readFile(codesFile, 'utf-8')).trim().split('\n');
    expect(savedCodes).toEqual(hub.issuedCodes.slice(0, 8));
  });

  it('runs register -> status -> login(password) -> recover -> logout with verified vs unknown scopes and zero secret leaks', async () => {
    await new SessionManager().save({
      gatewayUrl: platformOrigin,
      accessToken: 'keep-platform-a',
      refreshToken: 'keep-platform-a-ref',
      expiresAt: Date.now() + 600_000,
    });

    // Register (interactive text mode)
    process.env.KB_REGISTRY_NEW_PASSWORD = 'AuthorPassword!1';
    const regCtx = makeCtx(tmpProject);
    const regRes = await authRegisterCommand.execute(regCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', name: 'laptop' },
    });
    expect(regRes).toMatchObject({
      registryUrl: hubOrigin,
      handle: 'alice',
      scopes: ['registry:publish'],
    });
    expect(regCtx.output.join('\n')).not.toContain(hub.issuedSecrets[0]!);
    expect((await fs.stat(tokensFilePath())).mode & 0o777).toBe(0o600);
    expect(hub.requests[0]?.authorization).toBeUndefined();

    // Status shows verified scope for issued tokens
    const statusCtx = makeCtx(tmpProject);
    const statusRes = await authStatusCommand.execute(statusCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin },
    });
    expect(statusRes).toMatchObject({ authenticated: true, status: 'Authenticated', scope: 'registry:publish' });
    const statusText = statusCtx.output.join('\n');
    expect(statusText).toContain('Handle: alice');
    expect(statusText).toContain('Scope: registry:publish');
    expect(statusText).not.toContain(hub.issuedSecrets[0]!);
    expect(statusText).not.toContain(hub.issuedCodes[0]!);

    // Manually imported token displays unknown scope rather than fabricating registry:publish
    await saveToken({
      gatewayUrl: 'http://127.0.0.1:49998',
      token: 'manual-import-secret',
      handle: 'imported',
      createdAt: Date.now(),
    });
    const impCtx = makeCtx(tmpProject);
    const impStatus = await authStatusCommand.execute(impCtx.ctx, {
      argv: [],
      flags: { registry: 'http://127.0.0.1:49998' },
    });
    expect(impStatus).toMatchObject({ scope: 'unknown (imported token)' });

    // Password login
    const loginCtx = makeCtx(tmpProject);
    const loginRes = await authLoginCommand.execute(loginCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', name: 'ci' },
    });
    expect(loginRes).toMatchObject({ registryUrl: hubOrigin, handle: 'alice', scopes: ['registry:publish'] });
    expect(loginCtx.output.join('\n')).not.toContain(hub.issuedSecrets[1]!);

    // Recover
    process.env.KB_REGISTRY_RECOVERY_CODE = hub.issuedCodes[0]!;
    process.env.KB_REGISTRY_NEW_PASSWORD = 'NewAuthorPassword!2';
    const recCtx = makeCtx(tmpProject);
    const recRes = await authRecoverCommand.execute(recCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice' },
    });
    expect(recRes).toMatchObject({ registryUrl: hubOrigin, handle: 'alice', scopes: ['registry:publish'] });
    expect(recCtx.output.join('\n')).toMatch(/revoked/i);
    expect(recCtx.output.join('\n')).not.toContain(hub.issuedSecrets[2]!);

    // Logout keeps Platform A session untouched
    const logoutCtx = makeCtx(tmpProject);
    await authLogoutCommand.execute(logoutCtx.ctx, { argv: [], flags: { registry: hubOrigin } });
    expect(await loadToken(hubOrigin)).toBeNull();
    expect(await new SessionManager().load(platformOrigin)).toMatchObject({ accessToken: 'keep-platform-a' });
  });

  // P0.5 distributed persistence failure (both text and --json modes)
  it('handles tokens.json write failure safely in both text and --json modes', async () => {
    await fs.mkdir(tokensFilePath(), { recursive: true });
    process.env.KB_REGISTRY_NEW_PASSWORD = 'AuthorPassword!1';

    // Text mode prints all 8 recovery codes once + re-login instructions
    const regCtx = makeCtx(tmpProject);
    const regRes = await authRegisterCommand.execute(regCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice' },
    });
    expect(regRes).toMatchObject({ ok: false });
    const regText = regCtx.output.join('\n');
    expect(regText).toContain('was created on');
    expect(regText).toContain('kb hub auth login');
    expect(regText).toContain('kb hub auth recover');
    for (const code of hub.issuedCodes.slice(0, 8)) {
      expect(regText).toContain(code);
    }
    expect(regText).not.toContain(hub.issuedSecrets[0]!);

    // JSON mode saves recovery codes to 0600 file and emits zero stderr/stdout code dump
    const codesFile = path.join(tmpProject, 'recovered-codes.txt');
    process.env.KB_REGISTRY_RECOVERY_CODE = hub.issuedCodes[0]!;
    process.env.KB_REGISTRY_NEW_PASSWORD = 'RecoveredPassword!2';
    const recCtx = makeCtx(tmpProject);
    const recRes = await authRecoverCommand.execute(recCtx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', json: true, 'recovery-codes-out': codesFile },
    });
    expect(recRes).toMatchObject({ ok: false });
    expect(recCtx.output).toHaveLength(0);
    expect(JSON.stringify(recRes)).not.toContain(hub.issuedCodes[8]!);
    expect(JSON.stringify(recRes)).not.toContain(hub.issuedSecrets[1]!);
    expect((await fs.readFile(codesFile, 'utf-8')).trim().split('\n')).toEqual(hub.issuedCodes.slice(8, 16));

    await fs.rm(tokensFilePath(), { recursive: true, force: true });
  });

  it('rejects malformed 2xx auth responses without overwriting an existing valid saved token', async () => {
    await saveToken({
      gatewayUrl: hubOrigin,
      token: 'existing-good-secret',
      handle: 'alice',
      scopes: ['registry:publish'],
      createdAt: Date.now(),
    });
    hub.setMode('malformed-auth-json');
    process.env.KB_REGISTRY_NEW_PASSWORD = 'AuthorPassword!1';

    const ctx = makeCtx(tmpProject);
    const res = await authLoginCommand.execute(ctx.ctx, {
      argv: [],
      flags: { registry: hubOrigin, handle: 'alice', json: true },
    });
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_MARKETPLACE_TRANSPORT_FAILED' },
    });
    // Existing saved token remained untouched
    expect(await loadToken(hubOrigin)).toMatchObject({ token: 'existing-good-secret' });
  });

  it('distinguishes expired PAT, aligned Registry error codes, malformed JSON, and unreachable Registry', async () => {
    await saveToken({
      gatewayUrl: hubOrigin,
      token: 'expired-secret',
      handle: 'alice',
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() - 1_000,
    });
    await expect(
      registryPost('/packages/check', {}, { registryUrl: hubOrigin, cwd: tmpProject }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: hubOrigin, reason: 'expired' } },
    });
    expect(hub.requests).toHaveLength(0);

    await saveToken({
      gatewayUrl: hubOrigin,
      token: 'active-secret',
      handle: 'alice',
      scopes: ['registry:publish'],
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    hub.setMode('official-forbidden');
    await expect(
      registryPost('/packages/publish', {}, { registryUrl: hubOrigin, handle: 'alice', cwd: tmpProject }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_FORBIDDEN', hint: expect.stringContaining('--mode standalone --author alice') },
    });

    // Even when server returns a generic hint, CLI keeps scaffold --author guidance
    hub.setMode('official-forbidden-generic-hint');
    await expect(
      registryPost('/packages/publish', {}, { registryUrl: hubOrigin, handle: 'alice', cwd: tmpProject }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_FORBIDDEN', hint: expect.stringContaining('--mode standalone --author alice') },
    });

    for (const mode of ['invalid-manifest', 'invalid-metadata', 'tarball-too-large', 'archive-invalid'] as const) {
      hub.setMode(mode);
      await expect(
        registryPost('/packages/publish', {}, { registryUrl: hubOrigin, cwd: tmpProject }),
      ).rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_PACKAGE_INVALID' } });
    }

    hub.setMode('publisher-permission-required');
    await expect(
      registryPost('/packages/publish', {}, { registryUrl: hubOrigin, cwd: tmpProject }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_FORBIDDEN', hint: expect.stringContaining('registry:publish') },
    });

    hub.setMode('version-exists');
    await expect(
      registryPost('/packages/publish', {}, { registryUrl: hubOrigin, cwd: tmpProject }),
    ).rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_VERSION_IMMUTABLE' } });

    hub.setMode('malformed');
    await expect(
      registryPost('/packages/check', {}, { registryUrl: hubOrigin, cwd: tmpProject }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_MARKETPLACE_TRANSPORT_FAILED', hint: expect.stringContaining('not a login failure') },
    });

    await saveToken({
      gatewayUrl: 'http://127.0.0.1:1',
      token: 'active-secret',
      createdAt: Date.now(),
    });
    await expect(
      registryPost('/packages/check', {}, { registryUrl: 'http://127.0.0.1:1', cwd: tmpProject }),
    ).rejects.toMatchObject({
      envelope: { code: 'KB_MARKETPLACE_TRANSPORT_FAILED', hint: expect.stringContaining('not an authentication failure') },
    });

    const conflict = classifyRegistryHttpError(409, hubOrigin, '/auth/signup', {
      error: { code: 'KB_MARKETPLACE_IDENTITY_RESERVED', message: 'Taken', hint: 'Try another.' },
    });
    expect(conflict.envelope.code).toBe('KB_MARKETPLACE_IDENTITY_RESERVED');
    expect(conflict.envelope.message).toBe('Taken');
    expect(conflict.envelope.hint).toBe('Try another.');

    const unavailable = classifyRegistryHttpError(503, hubOrigin, '/auth/signup', {
      error: { code: 'KB_SERVICE_UNAVAILABLE', message: 'Paused', hint: 'Retry later.' },
    });
    expect(unavailable.envelope.code).toBe('KB_SERVICE_UNAVAILABLE');
    expect(unavailable.envelope.message).toBe('Paused');
    expect(unavailable.envelope.hint).toBe('Retry later.');

    const quota = classifyRegistryHttpError(422, hubOrigin, '/packages/publish', {
      code: 'QUOTA_EXCEEDED',
      message: 'Author reached max packages (25).',
    });
    expect(quota.envelope.code).toBe('KB_MARKETPLACE_PACKAGE_INVALID');
    expect(quota.envelope.message).toContain('25');

    const capacity = classifyRegistryHttpError(507, hubOrigin, '/packages/publish', {
      code: 'REGISTRY_CAPACITY_EXCEEDED',
      message: 'Capacity exceeded.',
    });
    expect(capacity.envelope.code).toBe('KB_SERVICE_UNAVAILABLE');

    const suspended = classifyRegistryHttpError(503, hubOrigin, '/packages/publish', {
      code: 'REGISTRY_PUBLISH_SUSPENDED',
      message: 'Publishing suspended.',
    });
    expect(suspended.envelope.code).toBe('KB_SERVICE_UNAVAILABLE');

    const limited = classifyRegistryHttpError(429, hubOrigin, '/packages/publish', {
      code: 'RATE_LIMITED',
      message: 'Too many publishes.',
      retryAfter: 120,
    });
    expect(limited.envelope.code).toBe('KB_RUNTIME_RATE_LIMITED');
    expect(limited.envelope.details).toMatchObject({ retryAfter: '120' });

    const invalidChannel = classifyRegistryHttpError(422, hubOrigin, '/packages/publish', {
      code: 'INVALID_CHANNEL',
      message: "Invalid release channel 'beta'",
      hint: "Use one of: 'stable', 'canary', 'candidate'.",
    });
    expect(invalidChannel.envelope.code).toBe('KB_RUNTIME_INPUT_INVALID');
    expect(invalidChannel.envelope.hint).toContain('candidate');
  });

  it('fails fast in non-TTY mode and preserves strict positional recovery stdin lines', async () => {
    const res = await readSecretInput({
      label: 'Password',
      stdinHint: 'use --password-stdin',
      io: { isTTY: false },
    });
    expect(res.ok).toBe(false);

    const rec = await readRecoveryInputs({ io: { isTTY: false } });
    expect(rec.ok).toBe(false);

    // Blank line 1 must NOT shift line 2 into code position
    const blankFirst = await readRecoveryInputs({
      codeFromStdin: true,
      passwordFromStdin: true,
      io: { isTTY: false, stdin: Readable.from(['\nNewPassword!1\n']) },
    });
    expect(blankFirst.ok).toBe(false);

    // Unexpected 3rd line rejected
    const extraLine = await readRecoveryInputs({
      codeFromStdin: true,
      passwordFromStdin: true,
      io: { isTTY: false, stdin: Readable.from(['CODE-1\nNewPassword!1\nextra\n']) },
    });
    expect(extraLine.ok).toBe(false);

    // Exact 2 lines accepted
    const valid = await readRecoveryInputs({
      codeFromStdin: true,
      passwordFromStdin: true,
      io: { isTTY: false, stdin: Readable.from(['CODE-1\nNewPassword!1\n']) },
    });
    expect(valid).toEqual({ ok: true, code: 'CODE-1', newPassword: 'NewPassword!1' });
  });
});

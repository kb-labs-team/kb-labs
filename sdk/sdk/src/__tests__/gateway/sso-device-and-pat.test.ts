import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  assertLiteralLoopbackRedirectUri,
  AuthSessionOwner,
  gatewayApiFetch,
  SessionManager,
  TokensManager,
} from '../../gateway/index.js';

function isTcpPortClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      resolve(true);
    });
  });
}

describe('ADR-0063 SDK Gateway Auth (PAT, Custom Provider, RFC 8252 SSO, RFC 8628 Device, Recovery)', () => {
  let homeDir: string;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(tmpdir(), 'sdk-gateway-auth-'));
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('KB_HOME', path.join(homeDir, '.kb'));
    delete process.env.KB_API_TOKEN;
    delete process.env.KB_GATEWAY_URL;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  // case: S-398.5
  it('authenticates via KB_API_TOKEN without requiring a local session.json and skips it for machine kind', async () => {
    vi.stubEnv('KB_API_TOKEN', '  kbl_pat_env_token_secret_123  ');
    const owner = new AuthSessionOwner();

    const sessionAuth = await owner.load('either', { gatewayUrl: 'https://gateway.example.test' });
    expect(sessionAuth).not.toBeNull();
    expect(sessionAuth?.kind).toBe('session');
    expect(sessionAuth?.accessToken).toBe('kbl_pat_env_token_secret_123');
    expect(sessionAuth?.refreshable).toBe(false);

    const machineAuth = await owner.load('machine', { gatewayUrl: 'https://gateway.example.test' });
    expect(machineAuth).toBeNull();
  });

  // case: S-398.5
  it('loginApiToken validates kbl_pat_* prefix, probes /auth/me, writes 0600 tokens.json, and gatewayApiFetch uses it', async () => {
    const owner = new AuthSessionOwner();
    await expect(owner.loginApiToken('https://gateway.example.test', 'not_a_pat_token')).rejects.toMatchObject({
      envelope: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });

    const pat = 'kbl_pat_live_token_987654321';
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('Authorization');
      if (url === 'https://gateway.example.test/auth/me') {
        expect(auth).toBe(`Bearer ${pat}`);
        return new Response(JSON.stringify({
          ok: true,
          data: { userId: 'usr_pat_1', email: 'pat-owner@example.test', tenantId: 'acme' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://gateway.example.test/api/v1/projects') {
        expect(auth).toBe(`Bearer ${pat}`);
        return new Response(JSON.stringify({ ok: true, data: { projects: [] } }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const metadata = await owner.loginApiToken('https://gateway.example.test', `  ${pat}\n`);
    expect(metadata).toMatchObject({
      gatewayUrl: 'https://gateway.example.test',
      handle: 'pat-owner@example.test',
    });
    expect('token' in metadata).toBe(false);

    const tokensPath = new TokensManager().getFilePath();
    const st = await fs.stat(tokensPath);
    expect(st.mode & 0o777).toBe(0o600);

    // Saved PAT is used by gatewayApiFetch for its origin and isolated from foreign origins.
    const apiRes = await gatewayApiFetch('https://gateway.example.test/api/v1/projects');
    expect(apiRes.status).toBe(200);

    await expect(gatewayApiFetch('https://other-gateway.example.test/api/v1/projects')).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: 'https://other-gateway.example.test' } },
    });
  });

  // case: S-398.17
  it('loginWithProvider posts custom credentials (username, password, otp) and saves SessionCredentials', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://gateway.example.test/auth/login/cli') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body).toEqual({
          providerId: 'corp-ldap',
          credentials: { username: 'ivanov.i', password: 'LdapPassword!', otp: '654321', domain: 'CORP' },
        });
        return new Response(JSON.stringify({
          ok: true,
          data: {
            accessToken: 'ldap-jwt-access',
            refreshToken: 'ldap-jwt-refresh',
            expiresIn: 900,
            userId: 'usr_ldap_42',
            username: 'ivanov.i',
            tenantId: 'corp',
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://gateway.example.test/auth/me') {
        return new Response(JSON.stringify({
          ok: true,
          data: { userId: 'usr_ldap_42', username: 'ivanov.i', tenantId: 'corp' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const owner = new AuthSessionOwner();
    const result = await owner.loginWithProvider('https://gateway.example.test', 'corp-ldap', {
      username: 'ivanov.i',
      password: 'LdapPassword!',
      otp: '654321',
      domain: 'CORP',
    });

    expect(result.expiresIn).toBe(900);
    expect(result.credential).toMatchObject({
      gatewayUrl: 'https://gateway.example.test',
      accessToken: 'ldap-jwt-access',
      userId: 'usr_ldap_42',
      username: 'ivanov.i',
      providerId: 'corp-ldap',
      tenantId: 'corp',
    });

    const saved = await new SessionManager().load('https://gateway.example.test');
    expect(saved?.userId).toBe('usr_ldap_42');
    expect(saved?.username).toBe('ivanov.i');
  });

  // case: S-398.4
  it('completes RFC 8252 loopback SSO with PKCE S256 + independent cliState and closes the listener immediately', async () => {
    let capturedRedirectUri = '';
    let capturedChallenge = '';
    let capturedState = '';
    let boundPort = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }
      if (url === 'https://gateway.example.test/auth/cli/sso/start') {
        const body = JSON.parse(String(init?.body)) as {
          providerId: string;
          redirectUri: string;
          codeChallenge: string;
          codeChallengeMethod: string;
          cliState: string;
        };
        expect(body.providerId).toBe('corp-sso');
        expect(body.codeChallengeMethod).toBe('S256');
        expect(body.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        capturedRedirectUri = body.redirectUri;
        capturedChallenge = body.codeChallenge;
        capturedState = body.cliState;
        boundPort = Number(new URL(body.redirectUri).port);

        return new Response(JSON.stringify({
          ok: true,
          data: {
            authorizeUrl: 'https://idp.example.test/authorize?tx=tx_sso_1',
            txId: 'tx_sso_1',
            expiresIn: 120,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://gateway.example.test/auth/cli/sso/exchange') {
        // Port MUST already be closed before or upon exchange completion!
        expect(await isTcpPortClosed(boundPort)).toBe(true);
        const body = JSON.parse(String(init?.body)) as {
          txId: string;
          code: string;
          codeVerifier: string;
          redirectUri: string;
          cliState: string;
        };
        expect(body.txId).toBe('tx_sso_1');
        expect(body.code).toBe('one_time_exchange_code_xyz');
        expect(body.redirectUri).toBe(capturedRedirectUri);
        expect(body.cliState).toBe(capturedState);
        const recomputedChallenge = createHash('sha256').update(body.codeVerifier, 'utf8').digest('base64url');
        expect(recomputedChallenge).toBe(capturedChallenge);

        return new Response(JSON.stringify({
          ok: true,
          data: {
            accessToken: 'sso-cli-access',
            refreshToken: 'sso-cli-refresh',
            expiresIn: 900,
            userId: 'usr_sso_1',
            email: 'sso.user@example.test',
            tenantId: 'acme',
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://gateway.example.test/auth/me') {
        return new Response(JSON.stringify({
          ok: true,
          data: { userId: 'usr_sso_1', email: 'sso.user@example.test', tenantId: 'acme' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const owner = new AuthSessionOwner();
    const seenUrls: string[] = [];
    const result = await owner.loginSsoLoopback('https://gateway.example.test', {
      providerId: 'corp-sso',
      onAuthorizeUrl: (u) => seenUrls.push(u),
      openBrowser: async () => {
        // Simulate browser favicon probe + approved callback redirect
        const origin = new URL(capturedRedirectUri).origin;
        const fav = await originalFetch(`${origin}/favicon.ico`);
        expect(fav.status).toBe(404);
        const cb = await originalFetch(
          `${capturedRedirectUri}?code=one_time_exchange_code_xyz&state=${encodeURIComponent(capturedState)}`,
        );
        expect(cb.status).toBe(200);
        expect(cb.headers.get('cache-control')).toBe('no-store');
      },
    });

    expect(seenUrls).toEqual(['https://idp.example.test/authorize?tx=tx_sso_1']);
    expect(result.credential.accessToken).toBe('sso-cli-access');
    expect(result.credential.email).toBe('sso.user@example.test');
    expect(await isTcpPortClosed(boundPort)).toBe(true);
  });

  // case: S-398.11
  it('enforces RFC 8252 negative cases (non-loopback host, consent denied, state mismatch, token query leak) and always closes port', async () => {
    expect(() => assertLiteralLoopbackRedirectUri('http://localhost:12345/callback')).toThrow();
    expect(() => assertLiteralLoopbackRedirectUri('https://127.0.0.1:12345/callback')).toThrow();
    expect(() => assertLiteralLoopbackRedirectUri('http://evil.example.test:12345/callback')).toThrow();

    const owner = new AuthSessionOwner();

    // 1. Non-loopback redirectUri override rejected before /start
    await expect(owner.loginSsoLoopback('https://gateway.example.test', {
      providerId: 'corp-sso',
      redirectUriOverride: 'http://evil.example.test:8080/callback',
    })).rejects.toMatchObject({ envelope: { code: 'KB_RUNTIME_INPUT_INVALID' } });

    // Helper for callback negative tests verifying listener closes immediately
    const runNegativeCallback = async (buildQuery: (cliState: string) => string) => {
      let redirectUri = '';
      let cliState = '';
      let port = 0;
      const exchangeSpy = vi.fn();

      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('http://127.0.0.1:')) {
          return originalFetch(input, init);
        }
        if (url.endsWith('/auth/cli/sso/start')) {
          const body = JSON.parse(String(init?.body)) as { redirectUri: string; cliState: string };
          redirectUri = body.redirectUri;
          cliState = body.cliState;
          port = Number(new URL(redirectUri).port);
          return new Response(JSON.stringify({
            ok: true,
            data: { authorizeUrl: 'https://idp.example.test/auth', txId: 'tx_neg', expiresIn: 60 },
          }), { status: 200 });
        }
        if (url.endsWith('/auth/cli/sso/exchange')) {
          exchangeSpy();
        }
        throw new Error(`Unexpected URL: ${url}`);
      }));

      let caught: unknown;
      try {
        await owner.loginSsoLoopback('https://gateway.example.test', {
          providerId: 'corp-sso',
          openBrowser: async () => {
            await originalFetch(`${redirectUri}?${buildQuery(cliState)}`);
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      expect(exchangeSpy).not.toHaveBeenCalled();
      expect(port).toBeGreaterThan(0);
      expect(await isTcpPortClosed(port)).toBe(true);
      return caught;
    };

    // 2. User clicks Deny on consent screen
    const denied = await runNegativeCallback((state) => `error=access_denied&state=${encodeURIComponent(state)}`);
    expect(denied).toMatchObject({ envelope: { code: 'KB_AUTH_FORBIDDEN' } });

    // 3. Mismatched CLI state
    const badState = await runNegativeCallback(() => 'code=valid_code&state=forged_state');
    expect(badState).toMatchObject({ envelope: { code: 'KB_AUTH_REQUIRED' } });

    // 4. Raw token in callback query string rejected
    const tokenLeak = await runNegativeCallback((state) => `code=valid_code&state=${encodeURIComponent(state)}&access_token=leaked`);
    expect(tokenLeak).toMatchObject({ envelope: { code: 'KB_RUNTIME_INPUT_INVALID' } });

    expect(await new SessionManager().load('https://gateway.example.test')).toBeNull();
  });

  // case: S-398.12
  it('handles RFC 8628 device flow authorization_pending, slow_down backoff, approval, and access_denied', async () => {
    const owner = new AuthSessionOwner();
    const sleepIntervals: number[] = [];
    let pollAttempt = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://gateway.example.test/auth/device/start') {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            deviceCode: 'dev_code_secret_123',
            userCode: 'WDJB-MJHT',
            verificationUri: 'https://gateway.example.test/auth/device',
            intervalSec: 5,
            expiresIn: 300,
          },
        }), { status: 200 });
      }
      if (url === 'https://gateway.example.test/auth/device/poll') {
        pollAttempt += 1;
        if (pollAttempt === 1) {
          return new Response(JSON.stringify({
            ok: true,
            data: { status: 'authorization_pending', intervalSec: 5 },
          }), { status: 200 });
        }
        if (pollAttempt === 2) {
          return new Response(JSON.stringify({
            ok: true,
            data: { status: 'slow_down' },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ok: true,
          data: {
            status: 'approved',
            accessToken: 'device-cli-access',
            refreshToken: 'device-cli-refresh',
            expiresIn: 900,
            userId: 'usr_dev_1',
            email: 'device@example.test',
          },
        }), { status: 200 });
      }
      if (url === 'https://gateway.example.test/auth/me') {
        return new Response(JSON.stringify({
          ok: true,
          data: { userId: 'usr_dev_1', email: 'device@example.test', tenantId: 'acme' },
        }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const prompts: Array<{ userCode: string; verificationUri: string }> = [];
    const approved = await owner.loginDeviceFlow('https://gateway.example.test', {
      providerId: 'corp-sso',
      onPrompt: (p) => { prompts.push({ userCode: p.userCode, verificationUri: p.verificationUri }); },
      sleep: async (ms) => { sleepIntervals.push(ms); },
    });

    expect(prompts).toEqual([{ userCode: 'WDJB-MJHT', verificationUri: 'https://gateway.example.test/auth/device' }]);
    // First two sleeps at 5000ms; after slow_down on poll #2, sleep #3 increases to 10000ms (+5s RFC 8628 penalty)!
    expect(sleepIntervals).toEqual([5000, 5000, 10000]);
    expect(approved.credential.accessToken).toBe('device-cli-access');

    // Denied device flow fails closed with KB_AUTH_FORBIDDEN
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/auth/device/start')) {
        return new Response(JSON.stringify({
          ok: true,
          data: { deviceCode: 'dev_denied', userCode: 'XXXX-YYYY', verificationUri: 'https://gateway.example.test/auth/device', intervalSec: 5, expiresIn: 120 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'access_denied' }), { status: 400 });
    }));

    await expect(owner.loginDeviceFlow('https://gateway.example.test', {
      sleep: async () => {},
    })).rejects.toMatchObject({ envelope: { code: 'KB_AUTH_FORBIDDEN' } });
  });

  // case: S-400.17, S-209.3
  it('exchanges break-glass recovery code in POST body without URL leak and supports Owner session step-up', async () => {
    const owner = new AuthSessionOwner();
    const secretRecoveryCode = 'rec_256bit_secret_never_leak_999';

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      expect(url).not.toContain(secretRecoveryCode);

      if (url === 'https://gateway.example.test/auth/recover') {
        expect(JSON.parse(String(init?.body))).toEqual({ code: secretRecoveryCode });
        return new Response(JSON.stringify({
          ok: true,
          data: {
            accessToken: 'owner-recovery-jwt',
            refreshToken: 'owner-recovery-refresh',
            expiresIn: 900,
            userId: 'usr_owner_1',
            tenantId: 'default',
          },
        }), { status: 200 });
      }
      if (url === 'https://gateway.example.test/auth/me') {
        return new Response(JSON.stringify({
          ok: true,
          data: { userId: 'usr_owner_1', tenantId: 'default' },
        }), { status: 200 });
      }
      if (url === 'https://gateway.example.test/auth/reauthenticate') {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer owner-recovery-jwt');
        expect(JSON.parse(String(init?.body))).toEqual({
          providerId: 'corp-ldap',
          credentials: { password: 'StepUpPassword!', otp: '112233' },
          password: 'StepUpPassword!',
        });
        return new Response(JSON.stringify({
          ok: true,
          data: {
            accessToken: 'owner-stepped-up-jwt',
            refreshToken: 'owner-stepped-up-refresh',
            expiresIn: 600,
            userId: 'usr_owner_1',
            tenantId: 'default',
          },
        }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const recovered = await owner.recoverOwnerSession('https://gateway.example.test', `  ${secretRecoveryCode}\n`);
    expect(recovered.credential.accessToken).toBe('owner-recovery-jwt');
    expect(recovered.credential.userId).toBe('usr_owner_1');

    const steppedUp = await owner.reauthenticateSession(
      'https://gateway.example.test',
      { password: 'StepUpPassword!', otp: '112233' },
      'corp-ldap',
    );
    expect(steppedUp.credential.accessToken).toBe('owner-stepped-up-jwt');

    // Rejected recovery code never echoes raw secret in decoded error
    const invalidEnvelope = createErrorEnvelope('KB_AUTH_RECOVERY_INVALID');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: invalidEnvelope }), { status: 401 }),
    ));

    let failureJson = '';
    try {
      await owner.recoverOwnerSession('https://gateway.example.test', secretRecoveryCode);
    } catch (err) {
      failureJson = JSON.stringify(err);
    }
    expect(failureJson).toContain('KB_AUTH_RECOVERY_INVALID');
    expect(failureJson).not.toContain(secretRecoveryCode);
  });

  // case: S-398.12 (M1)
  it('decodes device terminal status from error.details.deviceStatus through the canonical Gateway envelope', async () => {
    const owner = new AuthSessionOwner();

    const makeDeviceFetch = (errorCode: 'KB_AUTH_FORBIDDEN' | 'KB_AUTH_TOKEN_EXPIRED', deviceStatus: string) =>
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === 'https://gateway.example.test/auth/device/start') {
          return new Response(JSON.stringify({
            ok: true,
            data: {
              deviceCode: 'dev-code-m1',
              userCode: 'ABCD-EFGH',
              verificationUri: 'https://gateway.example.test/device',
              expiresIn: 600,
              intervalSec: 1,
            },
          }), { status: 200 });
        }
        if (url === 'https://gateway.example.test/auth/device/poll') {
          return new Response(JSON.stringify({
            ok: false,
            error: createErrorEnvelope(errorCode, {
              details: { deviceStatus, ...(errorCode === 'KB_AUTH_TOKEN_EXPIRED' ? { gatewayUrl: 'https://gateway.example.test' } : {}) },
              message: `Device authorization failed: ${deviceStatus}`,
            }),
          }), { status: 400 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

    vi.stubGlobal('fetch', makeDeviceFetch('KB_AUTH_FORBIDDEN', 'access_denied'));
    await expect(owner.loginDeviceFlow('https://gateway.example.test')).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_FORBIDDEN' },
    });

    vi.stubGlobal('fetch', makeDeviceFetch('KB_AUTH_TOKEN_EXPIRED', 'expired_token'));
    await expect(owner.loginDeviceFlow('https://gateway.example.test')).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_TOKEN_EXPIRED' },
    });
  });
});

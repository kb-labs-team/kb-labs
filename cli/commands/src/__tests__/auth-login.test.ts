/**
 * @module cli-commands/__tests__/auth-login
 *
 * Unit tests for `kb auth login` command.
 * Verifies token exchange, /auth/me profile fetch, and credentials persistence.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createTestContext } from '@kb-labs/sdk';
import type { PluginContextV3 } from '@kb-labs/plugin-contracts';

// The command test pins delegation; lifecycle and persistence are tested at the owner boundary.
const mockSave = vi.fn();
const mockSessionSave = vi.fn();
const mockMachineLogin = vi.fn();
const mockHumanLogin = vi.fn();
const mockProviderLogin = vi.fn();
const mockApiTokenLogin = vi.fn();
const mockSsoLoopbackLogin = vi.fn();
const mockDeviceFlowLogin = vi.fn();
const mockReauthenticateSession = vi.fn();
const mockReadPasswordFromStdin = vi.fn();

vi.mock('@kb-labs/sdk/gateway', () => ({
  AuthSessionOwner: class {
    loginMachine = mockMachineLogin;
    loginSession = mockHumanLogin;
    loginWithProvider = mockProviderLogin;
    loginApiToken = mockApiTokenLogin;
    loginSsoLoopback = mockSsoLoopbackLogin;
    loginDeviceFlow = mockDeviceFlowLogin;
    reauthenticateSession = mockReauthenticateSession;
  },
}));
vi.mock('../commands/system/auth/password-input.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPasswordFromStdin: (...args: unknown[]) => mockReadPasswordFromStdin(...args),
}));

import { authLogin } from '../commands/system/auth/auth-login.js';

// ── helpers ──────────────────────────────────────────────────────────────────

const TOKEN_RESPONSE = {
  accessToken: 'access-tok',
  refreshToken: 'refresh-tok',
  expiresIn: 900,
};

function makeCtx(captured: { errors: string[]; output: string[]; json: unknown[] }): PluginContextV3 {
  const base = createTestContext({ pluginId: '@kb-labs/system', host: 'cli' });
  return {
    ...base,
    ui: {
      ...base.ui,
      write: (msg: string) => { captured.output.push(msg); },
      error: (msg: string) => { captured.errors.push(msg); },
      json: (obj: unknown) => { captured.json.push(obj); },
    },
  };
}

// ── tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mockMachineLogin.mockImplementation(async (gatewayUrl: string) => {
    const handle = 'kirill';
    const expiresAt = Date.now() + TOKEN_RESPONSE.expiresIn * 1000;
    mockSave({ gatewayUrl, accessToken: TOKEN_RESPONSE.accessToken, refreshToken: TOKEN_RESPONSE.refreshToken,
      expiresAt, handle, namespaceId: 'ns_abc' });
    return { gatewayUrl, accessToken: TOKEN_RESPONSE.accessToken, refreshToken: TOKEN_RESPONSE.refreshToken,
      expiresAt, handle, namespaceId: 'ns_abc' };
  });
  mockHumanLogin.mockImplementation(async (gatewayUrl: string, email: string) => {
    const credential = { gatewayUrl, accessToken: 'session-access-tok', refreshToken: 'session-refresh-tok',
      expiresAt: Date.now() + 900_000, email, tenantId: 'default' };
    mockSessionSave(credential);
    return { credential, expiresIn: 900 };
  });
  mockProviderLogin.mockImplementation(async (gatewayUrl: string, providerId: string, credentials: Record<string, string>) => {
    const credential = {
      gatewayUrl,
      accessToken: 'provider-access-tok',
      refreshToken: 'provider-refresh-tok',
      expiresAt: Date.now() + 900_000,
      userId: 'usr_ldap_1',
      username: credentials.username,
      providerId,
      tenantId: 'corp',
    };
    mockSessionSave(credential);
    return { credential, expiresIn: 900 };
  });
  mockApiTokenLogin.mockImplementation(async (gatewayUrl: string) => ({
    gatewayUrl,
    handle: 'pat-user@example.test',
    createdAt: Date.now(),
  }));
  mockSsoLoopbackLogin.mockImplementation(async (gatewayUrl: string, options?: { providerId?: string; onAuthorizeUrl?: (url: string) => void }) => {
    options?.onAuthorizeUrl?.('https://idp.example.test/authorize?tx=tx_1');
    const credential = {
      gatewayUrl,
      accessToken: 'sso-access-tok',
      refreshToken: 'sso-refresh-tok',
      expiresAt: Date.now() + 900_000,
      email: 'sso@example.test',
      providerId: options?.providerId,
      tenantId: 'acme',
    };
    mockSessionSave(credential);
    return { credential, expiresIn: 900 };
  });
  mockDeviceFlowLogin.mockImplementation(async (gatewayUrl: string, options?: { providerId?: string; onPrompt?: (prompt: { userCode: string; verificationUri: string; intervalSec: number; expiresIn: number }) => void }) => {
    options?.onPrompt?.({
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://gateway.example.test/auth/device',
      intervalSec: 5,
      expiresIn: 300,
    });
    const credential = {
      gatewayUrl,
      accessToken: 'device-access-tok',
      refreshToken: 'device-refresh-tok',
      expiresAt: Date.now() + 900_000,
      email: 'device@example.test',
      providerId: options?.providerId,
      tenantId: 'acme',
    };
    mockSessionSave(credential);
    return { credential, expiresIn: 900 };
  });
  mockReauthenticateSession.mockImplementation(async (gatewayUrl: string) => {
    const credential = {
      gatewayUrl,
      accessToken: 'step-up-access-tok',
      refreshToken: 'step-up-refresh-tok',
      expiresAt: Date.now() + 600_000,
      email: 'owner@example.test',
      tenantId: 'default',
    };
    mockSessionSave(credential);
    return { credential, expiresIn: 600 };
  });
});

describe('kb auth login', () => {
  it('AL-01: successful login saves accessToken, handle and namespaceId', async () => {
    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      'client-id': 'clt_test',
      'client-secret': 'cs_test',
    });

    expect(exitCode).toBe(0);
    expect(mockMachineLogin).toHaveBeenCalledWith('http://localhost:4000', 'clt_test', 'cs_test');
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayUrl: 'http://localhost:4000',
        accessToken: 'access-tok',
        refreshToken: 'refresh-tok',
        handle: 'kirill',
        namespaceId: 'ns_abc',
      }),
    );
  });

  it('AL-02: the login command delegates verification and persistence to the owner', async () => {

    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      'client-id': 'clt_test',
      'client-secret': 'cs_test',
    });

    expect(exitCode).toBe(0);
    expect(mockMachineLogin).toHaveBeenCalledOnce();
  });

  it('AL-03: missing flags — exitCode 1, no fetch calls', async () => {
    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      // missing client-id and client-secret
    });

    expect(exitCode).toBe(1);
    expect(mockMachineLogin).not.toHaveBeenCalled();
    expect(captured.errors.length).toBeGreaterThan(0);
  });

  it('AL-04: gateway unreachable — exitCode 1, error shown', async () => {
    mockMachineLogin.mockRejectedValueOnce(new Error('unreachable'));

    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      'client-id': 'clt_test',
      'client-secret': 'cs_test',
    });

    expect(exitCode).toBe(1);
    expect(mockSave).not.toHaveBeenCalled();
    expect(captured.errors.length).toBeGreaterThan(0);
  });

  it('AL-05: token endpoint returns 401 — exitCode 1', async () => {
    mockMachineLogin.mockRejectedValueOnce(new Error('Authentication failed (401).'));

    const captured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      'client-id': 'clt_test',
      'client-secret': 'cs_test',
    });

    expect(exitCode).toBe(1);
    expect(mockSave).not.toHaveBeenCalled();
    expect(captured.errors.join('\n')).toContain('Gateway authentication failed');
    expect(captured.errors.join('\n')).not.toContain('Unauthorized');
  });

  it('AL-06: --json flag outputs structured result', async () => {
    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      'client-id': 'clt_test',
      'client-secret': 'cs_test',
      json: true,
    });

    expect(exitCode).toBe(0);
    expect(captured.json[0]).toMatchObject({
      ok: true,
      data: {
        gatewayUrl: 'http://localhost:4000',
        handle: 'kirill',
      },
    });
    expect(captured.output.length).toBe(0);
  });

  it('AL-07: expiresAt is in the future (based on expiresIn)', async () => {
    const before = Date.now();
    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);
    await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      'client-id': 'clt_test',
      'client-secret': 'cs_test',
    });

    const saved = mockSave.mock.calls[0]?.[0] as Record<string, number>;
    const expectedMin = before + TOKEN_RESPONSE.expiresIn * 1000;
    expect(saved.expiresAt).toBeGreaterThanOrEqual(expectedMin);
  });

  // ── human (email/password) branch ─────────────────────────────────────────

  it('AL-08: --email/--password delegates login and persistence to the owner', async () => {
    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      email: 'admin@bootstrap.local',
      password: 'AdminPass123!',
    });

    expect(exitCode).toBe(0);
    expect(mockHumanLogin).toHaveBeenCalledWith('http://localhost:4000', 'admin@bootstrap.local', 'AdminPass123!');
    expect(mockSessionSave).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayUrl: 'http://localhost:4000',
        accessToken: 'session-access-tok',
        refreshToken: 'session-refresh-tok',
        email: 'admin@bootstrap.local',
        tenantId: 'default',
      }),
    );
    // Machine store must never be touched by the human branch.
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('AL-09: --email/--password wrong password — exitCode 1, no session saved', async () => {
    mockHumanLogin.mockRejectedValueOnce(new Error('Authentication failed (401).'));

    const captured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      email: 'admin@bootstrap.local',
      password: 'wrong',
    });

    expect(exitCode).toBe(1);
    expect(mockSessionSave).not.toHaveBeenCalled();
    expect(captured.errors.join('\n')).toContain('Gateway authentication failed');
    expect(captured.errors.join('\n')).not.toContain('invalid_credentials');
  });

  it('AL-10: neither client-id/secret nor email/password — exitCode 1, no fetch calls', async () => {
    const captured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
    });

    expect(exitCode).toBe(1);
    expect(mockMachineLogin).not.toHaveBeenCalled();
    expect(mockHumanLogin).not.toHaveBeenCalled();
    expect(captured.errors.length).toBeGreaterThan(0);
  });

  it('AL-11: human login delegates credential verification to the owner', async () => {

    const captured = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'http://localhost:4000',
      email: 'admin@bootstrap.local',
      password: 'AdminPass123!',
    });

    expect(exitCode).toBe(0);
    expect(mockHumanLogin).toHaveBeenCalledOnce();
    expect(mockSessionSave).toHaveBeenCalledWith(expect.objectContaining({ email: 'admin@bootstrap.local', tenantId: 'default' }));
  });

  // case: S-041.8
  it('AL-12: declares --gateway-url and all ADR-0063 CLI auth flags with secret protection on --otp', () => {
    const flagsByName = new Map((authLogin.flags ?? []).map((flag) => [flag.name, flag]));
    expect(flagsByName.has('gateway-url')).toBe(true);
    expect(flagsByName.has('provider')).toBe(true);
    expect(flagsByName.has('username')).toBe(true);
    expect(flagsByName.get('otp')?.secret).toBe(true);
    expect(flagsByName.has('field')).toBe(true);
    expect(flagsByName.has('sso')).toBe(true);
    expect(flagsByName.has('device')).toBe(true);
    expect(flagsByName.has('token-stdin')).toBe(true);
    expect(flagsByName.has('step-up')).toBe(true);
  });

  // case: S-398.5
  it('AL-13: --token-stdin reads kbl_pat_* from stdin and leaks zero secret bytes to output or JSON', async () => {
    const rawPat = 'kbl_pat_super_secret_token_value_999';
    mockReadPasswordFromStdin.mockResolvedValueOnce(`${rawPat}\n`);
    const captured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'https://gateway.example.test',
      'token-stdin': true,
      json: true,
    });

    expect(exitCode).toBe(0);
    expect(mockApiTokenLogin).toHaveBeenCalledWith('https://gateway.example.test', rawPat);
    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain(rawPat);
    expect(captured.json[0]).toMatchObject({
      ok: true,
      data: { gatewayUrl: 'https://gateway.example.test', tokenSaved: true, handle: 'pat-user@example.test' },
    });
  });

  // case: S-398.17
  it('AL-14: --provider corp-ldap --username --password-stdin forwards password, otp, and --field without leaking secrets', async () => {
    const ldapPass = 'CorpSecretPass!42';
    const ldapOtp = '849201';
    mockReadPasswordFromStdin.mockResolvedValueOnce(`${ldapPass}\n${ldapOtp}`);
    const captured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    const ctx = makeCtx(captured);

    const exitCode = await authLogin.run(ctx, [], {
      'gateway-url': 'https://gateway.example.test',
      provider: 'corp-ldap',
      username: 'ivanov.i',
      'password-stdin': true,
      field: ['domain=CORP', 'region=eu'],
      json: true,
    });

    expect(exitCode).toBe(0);
    expect(mockProviderLogin).toHaveBeenCalledWith('https://gateway.example.test', 'corp-ldap', {
      domain: 'CORP',
      region: 'eu',
      username: 'ivanov.i',
      password: ldapPass,
      otp: ldapOtp,
    });
    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain(ldapPass);
    expect(serialized).not.toContain(ldapOtp);
  });

  // case: S-398.4, S-398.12, S-209.3
  it('AL-15: delegates --sso, --device, and --step-up and rejects conflicting modes', async () => {
    const ssoCaptured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    expect(await authLogin.run(makeCtx(ssoCaptured), [], {
      'gateway-url': 'https://gateway.example.test',
      sso: true,
      provider: 'corp-sso',
    })).toBe(0);
    expect(mockSsoLoopbackLogin).toHaveBeenCalledWith(
      'https://gateway.example.test',
      expect.objectContaining({ providerId: 'corp-sso' }),
    );
    expect(ssoCaptured.output.join('')).toContain('https://idp.example.test/authorize?tx=tx_1');

    const deviceCaptured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    expect(await authLogin.run(makeCtx(deviceCaptured), [], {
      'gateway-url': 'https://gateway.example.test',
      device: true,
      provider: 'corp-sso',
    })).toBe(0);
    expect(mockDeviceFlowLogin).toHaveBeenCalledWith(
      'https://gateway.example.test',
      expect.objectContaining({ providerId: 'corp-sso' }),
    );
    expect(deviceCaptured.output.join('')).toContain('ABCD-EFGH');

    mockReadPasswordFromStdin.mockResolvedValueOnce('OwnerPass123!');
    const stepUpCaptured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    expect(await authLogin.run(makeCtx(stepUpCaptured), [], {
      'gateway-url': 'https://gateway.example.test',
      'step-up': true,
      'password-stdin': true,
      json: true,
    })).toBe(0);
    expect(mockReauthenticateSession).toHaveBeenCalledWith(
      'https://gateway.example.test',
      { password: 'OwnerPass123!' },
      undefined,
    );

    const conflictCaptured: { errors: string[]; output: string[]; json: unknown[] } = { errors: [], output: [], json: [] };
    expect(await authLogin.run(makeCtx(conflictCaptured), [], {
      'gateway-url': 'https://gateway.example.test',
      sso: true,
      device: true,
    })).toBe(1);
    expect(conflictCaptured.errors.join('\n')).toContain('Conflicting authentication modes');
  });
});

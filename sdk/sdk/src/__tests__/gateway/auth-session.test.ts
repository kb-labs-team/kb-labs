import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope } from '@kb-labs/core-platform';

const stores = vi.hoisted(() => ({
  session: null as null | { gatewayUrl: string; accessToken: string; refreshToken: string; expiresAt: number; email?: string },
  extraSessions: [] as Array<{ gatewayUrl: string; accessToken: string; refreshToken: string; expiresAt: number; email?: string }>,
  machine: null as null | { gatewayUrl: string; accessToken: string; refreshToken: string; expiresAt: number },
  extraMachines: [] as Array<{ gatewayUrl: string; accessToken: string; refreshToken: string; expiresAt: number }>,
  tokens: [] as Array<{ gatewayUrl: string; name?: string; handle?: string; createdAt: number; expiresAt?: number }>,
  sessionError: null as unknown,
  machineError: null as unknown,
  saveSession: vi.fn(), saveMachine: vi.fn(), deleteToken: vi.fn(), clearAllTokens: vi.fn(),
}));

vi.mock('../../gateway/session.js', () => ({ SessionManager: class {
  async load(gatewayUrl?: string) { if (stores.sessionError) { throw stores.sessionError; }
    const entries = [...(stores.session ? [stores.session] : []), ...stores.extraSessions];
    const matching = entries.filter((entry) => !gatewayUrl || new URL(entry.gatewayUrl).origin === new URL(gatewayUrl).origin);
    return matching.length === 1 ? matching[0] : null; }
  async list() { if (stores.sessionError) { throw stores.sessionError; } return [...(stores.session ? [stores.session] : []), ...stores.extraSessions]; }
  async save(value: typeof stores.session) { stores.saveSession(value); stores.session = value; }
  async clear(gatewayUrl?: string) { if (!gatewayUrl) { stores.session = null; stores.extraSessions = []; return; }
    if (stores.session && new URL(stores.session.gatewayUrl).origin === new URL(gatewayUrl).origin) { stores.session = null; }
    stores.extraSessions = stores.extraSessions.filter((entry) => new URL(entry.gatewayUrl).origin !== new URL(gatewayUrl).origin); }
  getFilePath() { return '/tmp/home/.kb/session.json'; }
} }));
vi.mock('../../gateway/credentials.js', () => ({ CredentialsManager: class {
  async load(gatewayUrl?: string) {
    if (stores.machineError) { throw stores.machineError; }
    const entries = [...(stores.machine ? [stores.machine] : []), ...stores.extraMachines];
    const matching = entries.filter((entry) => !gatewayUrl || new URL(entry.gatewayUrl).origin === new URL(gatewayUrl).origin);
    return matching.length === 1 ? matching[0] : null;
  }
  async list() {
    if (stores.machineError) { throw stores.machineError; }
    return [...(stores.machine ? [stores.machine] : []), ...stores.extraMachines];
  }
  async save(value: typeof stores.machine) { stores.saveMachine(value); stores.machine = value; }
  async clear(gatewayUrl?: string) {
    if (!gatewayUrl) { stores.machine = null; stores.extraMachines = []; return; }
    if (stores.machine && new URL(stores.machine.gatewayUrl).origin === new URL(gatewayUrl).origin) { stores.machine = null; }
    stores.extraMachines = stores.extraMachines.filter((entry) => new URL(entry.gatewayUrl).origin !== new URL(gatewayUrl).origin);
  }
  getFilePath() { return '/tmp/home/.kb/credentials.json'; }
} }));
vi.mock('../../gateway/tokens.js', () => ({ TokensManager: class {
  async list() { return stores.tokens; }
  async delete(gatewayUrl: string) {
    stores.deleteToken(gatewayUrl);
    const before = stores.tokens.length;
    stores.tokens = stores.tokens.filter((entry) => new URL(entry.gatewayUrl).origin !== new URL(gatewayUrl).origin);
    return stores.tokens.length < before;
  }
  async clearAll() {
    stores.clearAllTokens();
    const had = stores.tokens.length > 0;
    stores.tokens = [];
    return had;
  }
  getFilePath() { return '/tmp/home/.kb/tokens.json'; }
} }));

import { AuthSessionOwner } from '../../gateway/auth-session.js';
import { SavedAuthFileError } from '../../gateway/saved-auth-file.js';

describe('AuthSessionOwner', () => {
  beforeEach(() => {
    stores.session = null; stores.extraSessions = []; stores.machine = null; stores.extraMachines = []; stores.tokens = [];
    stores.sessionError = null; stores.machineError = null;
    stores.saveSession.mockReset(); stores.saveMachine.mockReset(); stores.deleteToken.mockReset(); stores.clearAllTokens.mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  // case: S-203.23
  it('isolates both credential kinds to their issuing Gateway origin', async () => {
    const owner = new AuthSessionOwner();
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    for (const kind of ['session', 'machine'] as const) {
      stores.session = null; stores.machine = null;
      const credential = { gatewayUrl: 'https://gateway-a.test', accessToken: 'access', refreshToken: 'refresh', expiresAt: 0 };
      if (kind === 'session') { stores.session = credential; } else { stores.machine = credential; }
      await expect(owner.load(kind, { gatewayUrl: 'https://gateway-b.test' })).rejects.toMatchObject({
        envelope: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: 'https://gateway-b.test' } },
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('prefers a human session when both credential kinds exist', async () => {
    stores.session = { gatewayUrl: 'https://gateway.test', accessToken: 'user', refreshToken: 'u-refresh', expiresAt: Date.now() + 600_000 };
    stores.machine = { gatewayUrl: 'https://gateway.test', accessToken: 'machine', refreshToken: 'm-refresh', expiresAt: Date.now() + 600_000 };
    const auth = await new AuthSessionOwner().load('either');
    expect(auth?.kind).toBe('session');
    expect(auth?.accessToken).toBe('user');
  });

  // case: S-216.3
  it('selects the session for the explicitly targeted Gateway without substituting identity', async () => {
    stores.session = { gatewayUrl: 'http://localhost:4000', accessToken: 'local-user', refreshToken: 'local-refresh', expiresAt: Date.now() + 600_000 };
    stores.extraSessions = [{ gatewayUrl: 'https://hub.example.test', accessToken: 'hub-user', refreshToken: 'hub-refresh', expiresAt: Date.now() + 600_000 }];
    const owner = new AuthSessionOwner();

    const auth = await owner.load('session', { gatewayUrl: 'https://hub.example.test' });

    expect(auth?.gatewayUrl).toBe('https://hub.example.test');
    expect(auth?.accessToken).toBe('hub-user');
    await expect(owner.load('session', { gatewayUrl: 'https://other.example.test' })).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: 'https://other.example.test' } },
    });
  });

  // case: S-216.4
  it('revokes and removes only the explicitly targeted Gateway session', async () => {
    stores.session = { gatewayUrl: 'http://localhost:4000', accessToken: 'local-user', refreshToken: 'local-refresh', expiresAt: Date.now() + 600_000 };
    stores.extraSessions = [{ gatewayUrl: 'https://hub.example.test', accessToken: 'hub-user', refreshToken: 'hub-refresh', expiresAt: Date.now() + 600_000 }];
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    expect(await new AuthSessionOwner().logout('https://hub.example.test')).toBe(true);

    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('https://hub.example.test/auth/logout/cli', expect.objectContaining({
      body: JSON.stringify({ refreshToken: 'hub-refresh' }),
    }));
    expect(stores.session?.gatewayUrl).toBe('http://localhost:4000');
    expect(stores.extraSessions).toEqual([]);
  });

  // case: S-216.6, S-216.7
  it('isolates machine credentials per origin and deletes only the targeted API token on logout', async () => {
    stores.machine = { gatewayUrl: 'http://platform-a.test:4000', accessToken: 'm-a', refreshToken: 'mr-a', expiresAt: Date.now() + 600_000 };
    stores.extraMachines = [{ gatewayUrl: 'https://registry-b.test', accessToken: 'm-b', refreshToken: 'mr-b', expiresAt: Date.now() + 600_000 }];
    stores.tokens = [
      { gatewayUrl: 'http://platform-a.test:4000', name: 'A token', createdAt: 1 },
      { gatewayUrl: 'https://registry-b.test', name: 'B token', createdAt: 2 },
    ];
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);

    const owner = new AuthSessionOwner();
    const authB = await owner.load('machine', { gatewayUrl: 'https://registry-b.test' });
    expect(authB?.accessToken).toBe('m-b');

    expect(await owner.logout('https://registry-b.test')).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('https://registry-b.test/auth/logout/cli', expect.objectContaining({
      body: JSON.stringify({ refreshToken: 'mr-b' }),
    }));
    expect(stores.machine?.gatewayUrl).toBe('http://platform-a.test:4000');
    expect(stores.extraMachines).toEqual([]);
    expect(stores.tokens).toEqual([{ gatewayUrl: 'http://platform-a.test:4000', name: 'A token', createdAt: 1 }]);
  });

  it('refreshes and saves expired sessions at the CLI session endpoint', async () => {
    stores.session = { gatewayUrl: 'https://gateway.test', accessToken: 'old', refreshToken: 'refresh', expiresAt: 0, email: 'member@test' };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {
      accessToken: 'fresh', refreshToken: 'rotated', expiresIn: 900,
    } }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    const auth = await new AuthSessionOwner().load('session');
    expect(fetch).toHaveBeenCalledWith('https://gateway.test/auth/refresh/cli', expect.objectContaining({ method: 'POST' }));
    expect(auth?.accessToken).toBe('fresh');
    expect(stores.saveSession).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'fresh', email: 'member@test' }));
  });

  it('refreshes machine credentials at their machine endpoint', async () => {
    stores.machine = { gatewayUrl: 'https://gateway.test', accessToken: 'old', refreshToken: 'refresh', expiresAt: 0 };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {
      accessToken: 'fresh', refreshToken: 'rotated', expiresIn: 900,
    } }), { headers: { 'Content-Type': 'application/json' } })));
    const auth = await new AuthSessionOwner().load('machine');
    expect(auth?.kind).toBe('machine');
    expect(auth?.accessToken).toBe('fresh');
    expect(stores.saveMachine).toHaveBeenCalledOnce();
  });

  it('preserves invalid saved-file diagnostics and safely decodes invalid refresh responses', async () => {
    stores.sessionError = new SavedAuthFileError('.kb/session.json', 'invalid');
    await expect(new AuthSessionOwner().load()).rejects.toBeInstanceOf(SavedAuthFileError);
    stores.sessionError = null;
    stores.machineError = new SavedAuthFileError('.kb/credentials.json', 'unreadable');
    await expect(new AuthSessionOwner().load('machine')).rejects.toMatchObject({
      envelope: { code: 'KB_CONFIG_INVALID', details: { path: '.kb/credentials.json' } },
    });
    stores.machineError = null;
    stores.session = { gatewayUrl: 'https://gateway.test', accessToken: 'old', refreshToken: 'refresh', expiresAt: 0 };
    const failure = createErrorEnvelope('KB_AUTH_SESSION_REVOKED', { details: { gatewayUrl: 'https://gateway.test' } });
    const required = createErrorEnvelope('KB_AUTH_REQUIRED', { details: { gatewayUrl: 'https://gateway.test' } });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: failure }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: required }), { status: 401 })));
    await expect(new AuthSessionOwner().load('session')).rejects.toMatchObject({ envelope: { code: 'KB_AUTH_SESSION_REVOKED' } });
    stores.session = null;
    stores.machine = { gatewayUrl: 'https://gateway.test', accessToken: 'old', refreshToken: 'refresh', expiresAt: 0 };
    await expect(new AuthSessionOwner().load('machine')).rejects.toMatchObject({
      envelope: { code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: 'https://gateway.test' } },
    });
  });

  it('uses the protocol envelope for a non-canonical login response', async () => {
    const envelope = createErrorEnvelope('KB_AUTH_INVALID_CREDENTIALS', {
      message: 'The credentials are invalid.',
    });
    const rawBody = JSON.stringify({ ok: false, error: envelope, debugPassword: 'never-render-this' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(rawBody, { status: 401 })));

    await expect(new AuthSessionOwner().loginSession('https://gateway.test', 'member@test', 'password'))
      .rejects.toMatchObject({
        envelope: {
          code: 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE',
          details: { httpStatus: '401', requestStage: 'Authentication', gatewayUrl: 'https://gateway.test' },
        },
      });
  });
});

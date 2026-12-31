import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { execSyncMock } = vi.hoisted(() => ({ execSyncMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execSync: execSyncMock };
});

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const ENV_KEYS = [
  'GITHUB_API_URL',
  'GITHUB_WORKFLOW_TOKEN',
  'GITHUB_RELEASE_BOT_TOKEN',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_INSTALLATION_ID',
] as const;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Regression test for the recurring GITHUB_WORKFLOW_TOKEN-goes-silently-empty
// incident: when a daemon is restarted from a shell that never exported the
// token, every GitHub step used to 401 with no actionable signal. This
// verifies the fallback to `gh auth token` actually kicks in.
describe('resolveGithubToken', () => {
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    vi.resetModules();
    execSyncMock.mockReset();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {delete process.env[key];}
      else {process.env[key] = value;}
    }
  });

  it('prefers an explicit token argument over everything else', async () => {
    process.env.GITHUB_WORKFLOW_TOKEN = 'env-token';
    const { resolveGithubToken } = await import('../../src/lib/token.js');
    expect(resolveGithubToken('explicit-token')).toBe('explicit-token');
    expect(execSyncMock).not.toHaveBeenCalled();
  });

  it('uses GITHUB_WORKFLOW_TOKEN when set', async () => {
    process.env.GITHUB_WORKFLOW_TOKEN = 'env-token';
    const { resolveGithubToken } = await import('../../src/lib/token.js');
    expect(resolveGithubToken()).toBe('env-token');
    expect(execSyncMock).not.toHaveBeenCalled();
  });

  it('falls back to `gh auth token` when the env var is empty', async () => {
    execSyncMock.mockReturnValue('gh-cli-token\n');
    const { resolveGithubToken } = await import('../../src/lib/token.js');
    expect(resolveGithubToken()).toBe('gh-cli-token');
    expect(execSyncMock).toHaveBeenCalledWith('gh auth token', expect.anything());
  });

  it('returns undefined (not throw) when gh is unavailable or unauthenticated', async () => {
    execSyncMock.mockImplementation(() => {
      throw new Error('gh: command not found');
    });
    const { resolveGithubToken } = await import('../../src/lib/token.js');
    expect(resolveGithubToken()).toBeUndefined();
  });

  it('caches the gh CLI fallback across calls within the same process', async () => {
    execSyncMock.mockReturnValue('gh-cli-token\n');
    const { resolveGithubToken } = await import('../../src/lib/token.js');
    resolveGithubToken();
    resolveGithubToken();
    expect(execSyncMock).toHaveBeenCalledTimes(1);
  });

  it('resolveGithubTokenAsync follows full precedence order', async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse(201, {
      token: 'app-install-token',
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    }));

    process.env.GITHUB_WORKFLOW_TOKEN = 'workflow-token';
    process.env.GITHUB_RELEASE_BOT_TOKEN = 'release-bot-token';
    process.env.GITHUB_APP_ID = '12345';
    process.env.GITHUB_APP_PRIVATE_KEY = TEST_PRIVATE_KEY;
    process.env.GITHUB_APP_INSTALLATION_ID = '67890';

    const { resolveGithubTokenAsync } = await import('../../src/lib/token.js');

    // 1. Explicit token wins over everything
    expect(await resolveGithubTokenAsync({ token: 'explicit', fetch: fetchMock })).toBe('explicit');
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. GITHUB_RELEASE_BOT_TOKEN wins over GitHub App and workflow token
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('release-bot-token');
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. GitHub App token wins over workflow token when release bot token is unset
    delete process.env.GITHUB_RELEASE_BOT_TOKEN;
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('app-install-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. useReleaseBot: false skips release bot and GitHub App credentials
    process.env.GITHUB_RELEASE_BOT_TOKEN = 'release-bot-token';
    expect(await resolveGithubTokenAsync({ useReleaseBot: false, fetch: fetchMock })).toBe('workflow-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('createGitHubAppJwt produces a verifiable RS256 JWT with expected claims', async () => {
    const { createGitHubAppJwt } = await import('../../src/lib/token.js');
    const now = 1_700_000_000;
    const escapedKey = TEST_PRIVATE_KEY.replace(/\n/g, '\\n');
    const jwt = createGitHubAppJwt('424242', escapedKey, now);

    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toEqual({ iat: now - 60, exp: now + 540, iss: '424242' });

    const isValid = verify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`),
      TEST_PUBLIC_KEY,
      Buffer.from(sigB64, 'base64url'),
    );
    expect(isValid).toBe(true);
  });

  it('caches GitHub App installation token and refreshes before expiry buffer', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-24T12:00:00.000Z');
    vi.setSystemTime(baseTime);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeJsonResponse(201, {
        token: 'install-token-1',
        expires_at: new Date(baseTime.getTime() + 10 * 60_000).toISOString(),
      }))
      .mockResolvedValueOnce(makeJsonResponse(201, {
        token: 'install-token-2',
        expires_at: new Date(baseTime.getTime() + 70 * 60_000).toISOString(),
      }));

    process.env.GITHUB_APP_ID = '999';
    process.env.GITHUB_APP_PRIVATE_KEY = TEST_PRIVATE_KEY.replace(/\n/g, '\\n');
    process.env.GITHUB_APP_INSTALLATION_ID = '111';

    const { resolveGithubTokenAsync } = await import('../../src/lib/token.js');

    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('install-token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/app/installations/111/access_tokens',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2026-03-10',
          Authorization: expect.stringMatching(/^Bearer eyJ/),
        }),
      }),
    );

    // Still outside 60s expiry buffer -> cached
    vi.setSystemTime(new Date(baseTime.getTime() + 8 * 60_000));
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('install-token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Inside 60s expiry buffer -> refreshes
    vi.setSystemTime(new Date(baseTime.getTime() + 9 * 60_000 + 5_000));
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('install-token-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('scopes cached GitHub App installation tokens by GITHUB_API_URL origin', async () => {
    const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeJsonResponse(201, {
        token: 'token-for-origin-a',
        expires_at: expiresAt,
      }))
      .mockResolvedValueOnce(makeJsonResponse(201, {
        token: 'token-for-origin-b',
        expires_at: expiresAt,
      }));

    process.env.GITHUB_APP_ID = '999';
    process.env.GITHUB_APP_PRIVATE_KEY = TEST_PRIVATE_KEY;
    process.env.GITHUB_APP_INSTALLATION_ID = '111';

    const { resolveGithubTokenAsync } = await import('../../src/lib/token.js');

    process.env.GITHUB_API_URL = 'https://github-a.example.test///';
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('token-for-origin-a');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://github-a.example.test/app/installations/111/access_tokens',
      expect.objectContaining({ method: 'POST' }),
    );

    // Same normalized origin reuses cached token.
    process.env.GITHUB_API_URL = 'https://github-a.example.test';
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('token-for-origin-a');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Different origin must not share cached token for the same (appId, installationId).
    process.env.GITHUB_API_URL = 'https://github-b.example.test';
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('token-for-origin-b');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://github-b.example.test/app/installations/111/access_tokens',
      expect.objectContaining({ method: 'POST' }),
    );

    // Original origin still has its own cached entry.
    process.env.GITHUB_API_URL = 'https://github-a.example.test';
    expect(await resolveGithubTokenAsync({ fetch: fetchMock })).toBe('token-for-origin-a');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not leak private key or JWT on signing or exchange errors', async () => {
    const { resolveGithubTokenAsync, createGitHubAppJwt } = await import('../../src/lib/token.js');

    const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const pemFooter = ['-----END', 'PRIVATE KEY-----'].join(' ');
    const bogusKey = `${pemHeader}\nSECRET_KEY_MATERIAL_DO_NOT_LEAK\n${pemFooter}`;
    expect(() => createGitHubAppJwt('123', bogusKey)).toThrow(/Failed to sign GitHub App JWT/);
    try {
      createGitHubAppJwt('123', bogusKey);
    } catch (err) {
      expect(String(err)).not.toContain('SECRET_KEY_MATERIAL_DO_NOT_LEAK');
    }

    process.env.GITHUB_APP_ID = '123';
    process.env.GITHUB_APP_PRIVATE_KEY = TEST_PRIVATE_KEY;
    process.env.GITHUB_APP_INSTALLATION_ID = '456';

    let sentJwt = '';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      sentJwt = auth.replace(/^Bearer\s+/, '');
      return makeJsonResponse(401, { message: `Bad credentials for ${sentJwt}` });
    });

    let caught: Error | undefined;
    try {
      await resolveGithubTokenAsync({ fetch: fetchMock });
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeDefined();
    expect(caught!.message).toContain('401');
    expect(sentJwt.length).toBeGreaterThan(20);
    expect(caught!.message).not.toContain(sentJwt);
    expect(caught!.message).not.toContain('BEGIN PRIVATE KEY');
    expect(caught!.message).toContain('[REDACTED]');
  });

  it('buildGithubHeaders includes Content-Type when json is true and Bearer token', async () => {
    process.env.GITHUB_RELEASE_BOT_TOKEN = 'bot-tok';
    const { buildGithubHeaders } = await import('../../src/lib/token.js');
    const hdrs = await buildGithubHeaders({ json: true });
    expect(hdrs).toEqual({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      'Content-Type': 'application/json',
      Authorization: 'Bearer bot-tok',
    });
  });

  // case: S-460.2
  it('S-460.2: resolveGithubToken and resolveGithubTokenAsync fail closed when allowCliFallback is false', async () => {
    execSyncMock.mockReturnValue('gh-should-not-be-used\n');
    const { resolveGithubToken, resolveGithubTokenAsync, buildGithubHeaders } = await import('../../src/lib/token.js');

    expect(() => resolveGithubToken({ allowCliFallback: false })).toThrow(/CLI fallback disabled/i);
    await expect(resolveGithubTokenAsync({ allowCliFallback: false })).rejects.toThrow(/CLI fallback disabled/i);
    await expect(buildGithubHeaders({ allowCliFallback: false })).rejects.toThrow(/CLI fallback disabled/i);
    expect(execSyncMock).not.toHaveBeenCalled();

    process.env.GITHUB_WORKFLOW_TOKEN = 'env-wf-token';
    expect(resolveGithubToken({ allowCliFallback: false })).toBe('env-wf-token');
    expect(await resolveGithubTokenAsync({ allowCliFallback: false })).toBe('env-wf-token');
    expect(execSyncMock).not.toHaveBeenCalled();

    const headers = await buildGithubHeaders({ allowCliFallback: false });
    expect(headers['X-GitHub-Api-Version']).toBe('2026-03-10');
    expect(headers.Authorization).toBe('Bearer env-wf-token');
  });

  // case: S-460.3
  it('S-460.3: redactFailureSummary strips secrets and bounds length to 240 chars', async () => {
    const { redactFailureSummary } = await import('../../src/lib/token.js');
    const raw = [
      'Auth failed',
      'ghp_1234567890abcdef',
      'gho_abcdef123456',
      'ghu_9876543210',
      'ghs_serversecret99',
      'npm_registrySecret42',
      'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'Basic dXNlcjpwYXNz',
      'x'.repeat(300),
    ].join(' ');

    const redacted = redactFailureSummary(raw);
    expect(redacted.length).toBeLessThanOrEqual(240);
    expect(redacted).not.toContain('ghp_1234567890abcdef');
    expect(redacted).not.toContain('gho_abcdef123456');
    expect(redacted).not.toContain('ghu_9876543210');
    expect(redacted).not.toContain('ghs_serversecret99');
    expect(redacted).not.toContain('npm_registrySecret42');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('dXNlcjpwYXNz');
    expect(redacted).toContain('[REDACTED]');
  });
});

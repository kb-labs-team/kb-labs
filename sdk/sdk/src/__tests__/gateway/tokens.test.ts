import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deleteToken, listTokens, loadToken, saveToken, tokensFilePath } from '../../gateway/tokens.js';

let tmpDir: string;
let filePath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-tokens-test-'));
  filePath = path.join(tmpDir, 'tokens.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('TokensManager (~/.kb/tokens.json)', () => {
  it('resolves tokens.json under KB_HOME or ~/.kb', () => {
    expect(tokensFilePath()).toBe(path.join(process.env.KB_HOME ?? path.join(os.homedir(), '.kb'), 'tokens.json'));
  });

  // case: S-216.6
  it('saves tokens keyed by normalized origin with mode 0o600 and zero cross-origin fallback', async () => {
    await saveToken({
      gatewayUrl: 'http://localhost:4000/api/v1/registry',
      token: 'secret-token-a',
      name: 'Platform A',
      handle: 'alice',
      createdAt: 1000,
    }, filePath);
    await saveToken({
      gatewayUrl: 'https://hub.example.test/',
      token: 'secret-token-b',
      name: 'Registry B',
      handle: 'bob',
      createdAt: 2000,
      expiresAt: 9000,
    }, filePath);

    const stat = await fs.stat(filePath);
    expect(stat.mode & 0o777).toBe(0o600);

    expect(await loadToken('http://localhost:4000', filePath)).toMatchObject({
      gatewayUrl: 'http://localhost:4000',
      token: 'secret-token-a',
      handle: 'alice',
    });
    expect(await loadToken('https://hub.example.test/api/v1/registry', filePath)).toMatchObject({
      gatewayUrl: 'https://hub.example.test',
      token: 'secret-token-b',
      handle: 'bob',
    });
    expect(await loadToken('https://other.example.test', filePath)).toBeNull();
  });

  // case: S-216.6
  it('listTokens returns metadata only and never exposes raw token values', async () => {
    await saveToken({
      gatewayUrl: 'https://hub.example.test',
      token: 'super-secret-value-never-print',
      name: 'CI Publish',
      handle: 'kirill',
      createdAt: 1234,
    }, filePath);

    const listed = await listTokens(filePath);
    expect(listed).toEqual([
      {
        gatewayUrl: 'https://hub.example.test',
        name: 'CI Publish',
        handle: 'kirill',
        createdAt: 1234,
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain('super-secret-value-never-print');
  });

  // case: S-216.6
  it('deleteToken removes only the targeted origin and deletes file when empty', async () => {
    await saveToken({ gatewayUrl: 'http://a.test', token: 'tok-a', createdAt: 1 }, filePath);
    await saveToken({ gatewayUrl: 'https://b.test', token: 'tok-b', createdAt: 2 }, filePath);

    expect(await deleteToken('https://missing.test', filePath)).toBe(false);
    expect(await deleteToken('https://b.test', filePath)).toBe(true);
    expect(await loadToken('https://b.test', filePath)).toBeNull();
    expect(await loadToken('http://a.test', filePath)).toMatchObject({ token: 'tok-a' });

    expect(await deleteToken('http://a.test', filePath)).toBe(true);
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies malformed tokens.json as SavedAuthFileError', async () => {
    await fs.writeFile(filePath, '{bad json');
    await expect(loadToken('https://hub.example.test', filePath)).rejects.toMatchObject({
      name: 'SavedAuthFileError',
      reason: 'invalid',
      filePath: '.kb/tokens.json',
    });
  });
});

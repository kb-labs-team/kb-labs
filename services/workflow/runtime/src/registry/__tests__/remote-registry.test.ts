/**
 * Tests for RemoteWorkflowRegistry — focused on shell injection safety (H8)
 * and SSRF / git-option hardening.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockResolvedValue(''),
  rm: vi.fn().mockResolvedValue(undefined),
  access: vi.fn().mockRejectedValue(new Error('not found')),
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

vi.mock('fast-glob', () => ({ default: vi.fn().mockResolvedValue([]) }));

vi.mock('execa', () => ({
  execa: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
}));

import * as fsp from 'node:fs/promises';
import * as execaModule from 'execa';
import {
  RemoteWorkflowRegistry,
  validateRemoteName,
  validateRemoteRef,
  validateRemoteUrl,
} from '../remote-registry.js';

const mockExeca = vi.mocked(execaModule.execa);
const mockAccess = vi.mocked(fsp.access);

function makeRegistry(overrides?: { ref?: string; url?: string }) {
  return new RemoteWorkflowRegistry({
    workspaceRoot: '/workspace',
    remotes: [
      {
        name: 'my-remote',
        url: overrides?.url ?? 'https://github.com/org/workflows.git',
        ref: overrides?.ref,
      },
    ],
    cacheDir: '/tmp/kb-cache',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAccess.mockRejectedValue(new Error('not found'));
  mockExeca.mockResolvedValue({ stdout: '', stderr: '' } as unknown as Awaited<ReturnType<typeof execaModule.execa>>);
});

// ─── Shell injection safety ────────────────────────────────────────────────────

describe('RemoteWorkflowRegistry — shell injection safety (H8)', () => {
  it('passes git clone args as hardened array with --end-of-options and sanitized env', async () => {
    const registry = makeRegistry({ ref: 'main' });
    await registry.list();

    expect(mockExeca).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining([
        '-c', 'core.hooksPath=/dev/null',
        '-c', 'http.followRedirects=false',
        '-c', 'protocol.allow=never',
        '-c', 'protocol.https.allow=always',
        '-c', 'protocol.ext.allow=never',
        '-c', 'protocol.file.allow=never',
        'clone', '--depth', '1', '--branch', 'main', '--end-of-options',
      ]),
      expect.objectContaining({ env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }) }),
    );

    const [cmd, args, opts] = mockExeca.mock.calls[0] as unknown as [string, string[], Record<string, unknown>?];
    expect(typeof cmd).toBe('string');
    expect(Array.isArray(args)).toBe(true);
    expect(opts?.shell).toBeFalsy();
  });

  it('rejects ref with shell metacharacters before invoking git', async () => {
    const registry = makeRegistry({ ref: 'main; rm -rf /' });
    await registry.list();
    expect(mockExeca).not.toHaveBeenCalled();
  });

  it('rejects url with whitespace or shell metacharacters before invoking git', async () => {
    const registry = makeRegistry({ url: 'https://example.com/repo.git && id' });
    await registry.list();
    expect(mockExeca).not.toHaveBeenCalled();
  });

  it('uses "main" as default ref when not specified', async () => {
    const registry = makeRegistry({ ref: undefined });
    await registry.list();

    const [, args] = mockExeca.mock.calls[0]!;
    expect(args).toContain('main');
  });

  it('passes update commands as hardened arg arrays when repo already cloned', async () => {
    mockAccess.mockResolvedValue(undefined);

    const registry = makeRegistry({ ref: 'v1.2.3' });
    await registry.list();

    const calls = mockExeca.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);

    const fetchCall = calls.find(([, a]) => Array.isArray(a) && (a as string[]).includes('fetch'));
    expect(fetchCall).toBeTruthy();
    expect(fetchCall![1]).toEqual(expect.arrayContaining(['fetch', 'origin', '--end-of-options', 'v1.2.3']));

    const checkoutCall = calls.find(([, a]) => Array.isArray(a) && (a as string[]).includes('checkout'));
    expect(checkoutCall).toBeTruthy();
    expect(checkoutCall![1]).toEqual(expect.arrayContaining(['checkout', '--end-of-options', 'v1.2.3']));
  });
});

// ─── Input & SSRF validation ───────────────────────────────────────────────────

describe('RemoteWorkflowRegistry input & SSRF validation', () => {
  it('accepts valid single-segment names and safe refs', () => {
    expect(() => validateRemoteName('my-team.workflows_1')).not.toThrow();
    expect(() => validateRemoteRef('main')).not.toThrow();
    expect(() => validateRemoteRef('release/v1.2.3')).not.toThrow();
  });

  it('rejects traversal and invalid remote names', () => {
    expect(() => validateRemoteName('../escape')).toThrow();
    expect(() => validateRemoteName('a/b')).toThrow();
    expect(() => validateRemoteName('..')).toThrow();
    expect(() => validateRemoteName('.')).toThrow();
    expect(() => validateRemoteName('')).toThrow();
  });

  it('rejects option-injection and traversal refs', () => {
    expect(() => validateRemoteRef('--upload-pack=/bin/sh')).toThrow();
    expect(() => validateRemoteRef('-b')).toThrow();
    expect(() => validateRemoteRef('main..HEAD')).toThrow();
    expect(() => validateRemoteRef('/abs')).toThrow();
    expect(() => validateRemoteRef('ref;id')).toThrow();
  });

  it('rejects disallowed protocols, credentials, and private/loopback/metadata literals', async () => {
    for (const url of [
      'ext::sh -c id',
      'file:///etc/passwd',
      'ssh://git@github.com/org/repo.git',
      'git://github.com/org/repo.git',
      'http://github.com/org/repo.git',
      'https://user:pass@github.com/org/repo.git',
      'https://127.0.0.1/org/repo.git',
      'https://localhost/org/repo.git',
      'https://[::1]/org/repo.git',
      'https://10.0.0.1/org/repo.git',
      'https://172.16.0.5/org/repo.git',
      'https://192.168.1.10/org/repo.git',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://[::ffff:7f00:1]/r.git',
      'https://[::ffff:a9fe:a9fe]/r.git',
      'https://[64:ff9b::7f00:1]/r.git',
      'https://[::127.0.0.1]/r.git',
      'https://224.0.0.1/r.git',
      'https://[ff02::1]/r.git',
      '--upload-pack=evil',
    ]) {
      await expect(validateRemoteUrl(url), url).rejects.toThrow();
    }
  });

  it('allows public HTTPS IP literal', async () => {
    await expect(validateRemoteUrl('https://93.184.216.34/org/repo.git')).resolves.toBeUndefined();
  });
});

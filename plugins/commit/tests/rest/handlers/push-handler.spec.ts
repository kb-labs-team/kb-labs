import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { simpleGit } from 'simple-git';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  createPushHandler,
  sanitizeGitErrorForAnalytics,
  sanitizeRemoteForAnalytics,
} from '../../../src/rest/handlers/push-handler.js';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue({}),
  };
});

describe('push-handler analytics sanitization and vault delegation', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  let repoDir: string;
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'kb-commit-push-handler-'));
    const git = simpleGit(repoDir);
    await git.init();
    await git.addConfig('user.name', 'Test User');
    await git.addConfig('user.email', 'test@example.com');
    await writeFile(join(repoDir, 'README.md'), 'hello\n', 'utf8');
    await git.add('README.md');
    await git.commit('feat: initial commit');
    delete process.env.KB_GIT_VAULT_PUSH_URL;
    delete process.env.KB_GIT_VAULT_PUSH_TOKEN;
    delete process.env.KB_EXECUTION_HOST_TYPE;
    delete process.env.KB_DISTRIBUTED_EXECUTION;
    delete process.env.KB_ALLOW_LOCAL_GIT_PUSH;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
    await rm(repoDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeContext() {
    const track = vi.fn().mockResolvedValue(undefined);
    const { ctx, cleanup } = createTestContext({
      cwd: repoDir,
      host: 'rest',
      platform: {
        analytics: {
          track,
          identify: vi.fn().mockResolvedValue(undefined),
          flush: vi.fn().mockResolvedValue(undefined),
        },
      },
    });
    cleanups.push(cleanup);
    return { ctx: ctx as PluginContextV3, track };
  }

  // case: S-422.1
  it('strips URLs, SCP remotes, and secret tokens from git error messages for analytics', () => {
    const raw =
      'fatal: unable to access https://x-access-token:ghp_SuperSecretToken123@github.com/org/repo.git?token=abc: failed via git@github.com:org/private.git with glpat-abcd_1234 and github_pat_11ABCDEF';
    const sanitized = sanitizeGitErrorForAnalytics(raw);

    expect(sanitized).toBeDefined();
    expect(sanitized).not.toContain('ghp_SuperSecretToken123');
    expect(sanitized).not.toContain('github_pat_11ABCDEF');
    expect(sanitized).not.toContain('glpat-abcd_1234');
    expect(sanitized).not.toContain('https://');
    expect(sanitized).not.toContain('git@github.com:org/private.git');
    expect(sanitized).toContain('[REDACTED_URL]');
    expect(sanitized).toContain('[REDACTED_REMOTE]');
    expect(sanitized).toContain('[REDACTED_TOKEN]');
    expect(sanitizeGitErrorForAnalytics(undefined)).toBeUndefined();
    expect(sanitizeRemoteForAnalytics('origin')).toBe('origin');
  });

  it('rejects option-like remotes before invoking the push delegate', async () => {
    const { ctx } = makeContext();
    const vaultPush = vi.fn();
    await expect(createPushHandler({ vaultPush }).execute(ctx, {
      body: { scope: 'root', remote: '--mirror', force: false },
    })).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_GIT_REMOTE' });
    expect(vaultPush).not.toHaveBeenCalled();
  });

  // case: S-422.1
  it('fails closed on cloud execution nodes when no vault push delegate or URL is configured', async () => {
    process.env.KB_EXECUTION_HOST_TYPE = 'cloud';
    const { ctx, track } = makeContext();
    const handler = createPushHandler();

    const response = await handler.execute(ctx, {
      body: {
        scope: 'root',
        remote: 'https://x-access-token:ghp_LeakMe999@github.com/org/repo.git',
        force: false,
      },
    });

    expect(response.result.success).toBe(false);
    expect(response.result.error).toMatch(/refusing unauthenticated local git push/i);
    expect(track).toHaveBeenCalledWith(
      'commit.push.failed',
      expect.objectContaining({
        remote: 'github.com',
        error: expect.stringMatching(/refusing unauthenticated local git push/i),
      }),
    );
  });

  // case: S-422.1
  it('delegates pushes via KB_GIT_VAULT_PUSH_URL with bearer token and sanitizes remote/error', async () => {
    process.env.KB_GIT_VAULT_PUSH_URL = 'https://vault.kb.test/git/push';
    process.env.KB_GIT_VAULT_PUSH_TOKEN = 'vault-bearer-123';
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          remote: 'origin',
          branch: 'main',
          commitsPushed: 0,
          error: 'push rejected for https://user:ghp_Secret456@github.com/org/repo.git',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    globalThis.fetch = fetchSpy;

    const { ctx, track } = makeContext();
    const handler = createPushHandler();

    const response = await handler.execute(ctx, {
      body: {
        scope: 'root',
        remote: 'https://x-access-token:ghp_RemoteToken789@github.com/org/repo.git',
        force: false,
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://vault.kb.test/git/push');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'content-type': 'application/json',
      authorization: 'Bearer vault-bearer-123',
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      remote: 'github.com',
      force: false,
      commitsToPush: 1,
    });
    expect(response.result.success).toBe(false);
    expect(track).toHaveBeenCalledWith(
      'commit.push.failed',
      expect.objectContaining({
        remote: 'github.com',
        error: expect.not.stringContaining('ghp_Secret456'),
      }),
    );
  });

  // case: S-422.1
  it('fails closed before local git fetch/push when ctx.mode is secured without a vault delegate', async () => {
    const bareDir = await mkdtemp(join(tmpdir(), 'kb-commit-bare-remote-'));
    try {
      const bareGit = simpleGit(bareDir);
      await bareGit.init(['--bare']);
      const repoGit = simpleGit(repoDir);
      await repoGit.addRemote('origin', bareDir);

      const { ctx, track } = makeContext();
      const securedCtx = Object.assign(ctx, { mode: 'secured' as const });
      const handler = createPushHandler();

      const response = await handler.execute(securedCtx, {
        body: {
          scope: 'root',
          remote: 'origin',
          force: false,
        },
      });

      expect(response.result.success).toBe(false);
      expect(response.result.error).toMatch(/refusing unauthenticated local git push/i);
      const refs = await bareGit.raw(['for-each-ref']);
      expect(refs.trim()).toBe('');
      expect(track).toHaveBeenCalledWith(
        'commit.push.failed',
        expect.objectContaining({
          remote: 'origin',
          error: expect.stringMatching(/refusing unauthenticated local git push/i),
        }),
      );
    } finally {
      await rm(bareDir, { recursive: true, force: true });
    }
  });
});

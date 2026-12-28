import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import type { PluginCommandContextV3, PluginContextV3, RestInput } from '@kb-labs/sdk';
import { createTestContext } from '@kb-labs/sdk/testing';
import type { CommitPlan, PushRequest } from '@kb-labs/commit/contracts';
import { savePlan, loadPlan } from '@kb-labs/commit/core/storage';
import { pushCommits, shouldRequireVaultPush } from '../src/core/applier/push.js';
import type { VaultPushRequest } from '../src/core/types.js';
import { createPushHandler } from '../src/rest/handlers/push-handler.js';
import cliPushCommand from '../src/cli/commands/push.js';
import cliRunCommand from '../src/cli/commands/run.js';

const loaderFailSpy = vi.fn();

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue({ llm: { enabled: true } }),
    useLLM: vi.fn().mockReturnValue({
      complete: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          commits: [
            {
              id: 'c1',
              type: 'docs',
              scope: 'notes',
              message: 'add cloud push test notes',
              files: ['notes.md'],
              releaseHint: 'none',
              breaking: false,
            },
          ],
        }),
        usage: { promptTokens: 10, completionTokens: 20 },
      }),
    }),
    useLoader: vi.fn(() => ({
      start: vi.fn(),
      update: vi.fn(),
      succeed: vi.fn(),
      fail: loaderFailSpy,
      stop: vi.fn(),
    })),
  };
});

async function initRepoWithCommit(dir: string, branch = 'feature/vault-push'): Promise<void> {
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await git.checkoutLocalBranch(branch);
  writeFileSync(join(dir, 'README.md'), '# hello\n', 'utf-8');
  await git.add('README.md');
  await git.commit('feat: initial commit');
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('S-423.2 independent @kb-labs/commit with vault push delegate', () => {
  let repoDir: string;
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    repoDir = mkdtempSync(join(tmpdir(), 'kb-commit-vault-'));
    mkdirSync(repoDir, { recursive: true });
    await initRepoWithCommit(repoDir, 'feature/vault-push');
  });

  afterEach(() => {
    for (const fn of cleanups.splice(0)) {
      fn();
    }
    rmSync(repoDir, { recursive: true, force: true });
  });

  // case: S-423.2
  it('delegates push to vaultPush without writing credentials to repo or .netrc', async () => {
    const calls: VaultPushRequest[] = [];
    const result = await pushCommits(repoDir, {
      remote: 'origin',
      force: false,
      vaultPush: async (req) => {
        calls.push(req);
        return {
          success: true,
          remote: req.remote,
          branch: req.branch,
          commitsPushed: req.commitsToPush,
        };
      },
    });

    expect(result).toEqual({
      success: true,
      remote: 'origin',
      branch: 'feature/vault-push',
      commitsPushed: 1,
    });
    expect(calls).toEqual([
      {
        cwd: repoDir,
        remote: 'origin',
        branch: 'feature/vault-push',
        force: false,
        commitsToPush: 1,
      },
    ]);

    const gitConfig = readFileSync(join(repoDir, '.git', 'config'), 'utf-8');
    expect(gitConfig).not.toMatch(/ghp_|github_pat_|glpat-|x-access-token|password|token=/i);
    expect(existsSync(join(repoDir, '.netrc'))).toBe(false);
    expect(existsSync(join(repoDir, '.git-credentials'))).toBe(false);
  });

  // case: S-423.2
  it('still rejects force push to protected branches before invoking vaultPush', async () => {
    const git = simpleGit(repoDir);
    await git.checkoutLocalBranch('main');
    const vaultPush = vi.fn();

    const result = await pushCommits(repoDir, {
      remote: 'origin',
      force: true,
      vaultPush,
    });

    expect(result.success).toBe(false);
    expect(result.branch).toBe('main');
    expect(result.commitsPushed).toBe(0);
    expect(result.error).toMatch(/protected branch 'main'/i);
    expect(vaultPush).not.toHaveBeenCalled();
  });

  // case: S-423.2
  it('rejects remote and branch names that could be parsed as Git options', async () => {
    const remoteResult = await pushCommits(repoDir, { remote: '-c', force: false });
    expect(remoteResult.success).toBe(false);
    expect(remoteResult.commitsPushed).toBe(0);
    expect(remoteResult.error).toMatch(/remote and branch names cannot start with '-'/i);

    const git = simpleGit(repoDir);
    await git.raw(['update-ref', 'refs/heads/-option-like-branch', 'HEAD']);
    await git.raw(['symbolic-ref', 'HEAD', 'refs/heads/-option-like-branch']);
    const branchResult = await pushCommits(repoDir, { remote: 'origin', force: false });
    expect(branchResult.success).toBe(false);
    expect(branchResult.branch).toBe('-option-like-branch');
    expect(branchResult.commitsPushed).toBe(0);
    expect(branchResult.error).toMatch(/remote and branch names cannot start with '-'/i);
  });

  // case: S-423.2
  it('redacts tokens from vaultPush errors and thrown errors', async () => {
    const leakedToken = ['ghp', '1234567890abcdefghijklmnop'].join('_');

    const thrown = await pushCommits(repoDir, {
      vaultPush: async () => {
        throw new Error(`push failed for https://bot:${leakedToken}@github.com/org/repo.git`);
      },
    });
    expect(thrown.success).toBe(false);
    expect(thrown.error).not.toContain(leakedToken);
    expect(thrown.error).toContain('[REDACTED]');

    const returned = await pushCommits(repoDir, {
      vaultPush: async (req) => ({
        success: false,
        remote: req.remote,
        branch: req.branch,
        commitsPushed: 0,
        error: `Authorization: Bearer ${leakedToken} rejected`,
      }),
    });
    expect(returned.success).toBe(false);
    expect(returned.error).not.toContain(leakedToken);
    expect(returned.error).toContain('[REDACTED]');
  });

  // case: S-423.2
  it('supports injecting vaultPush via createPushHandler and clears plan on success', async () => {
    const plan: CommitPlan = {
      schemaVersion: '1.0',
      createdAt: new Date().toISOString(),
      repoRoot: repoDir,
      gitStatus: { staged: [], unstaged: ['README.md'], untracked: [] },
      commits: [
        {
          id: 'c1',
          type: 'feat',
          message: 'initial commit',
          files: ['README.md'],
          releaseHint: 'minor',
          breaking: false,
        },
      ],
      metadata: {
        totalFiles: 1,
        totalCommits: 1,
        llmUsed: false,
        tokensUsed: 0,
        escalated: false,
      },
    };
    await savePlan(repoDir, plan, 'root');

    const vaultPush = vi.fn(async (req: VaultPushRequest) => ({
      success: true,
      remote: req.remote,
      branch: req.branch,
      commitsPushed: req.commitsToPush,
    }));

    const handler = createPushHandler({ vaultPush });
    const { ctx, cleanup } = createTestContext({ cwd: repoDir, host: 'rest' });
    cleanups.push(cleanup);

    const input: RestInput<unknown, PushRequest> = {
      body: { scope: 'root', remote: 'origin', force: false },
    };
    const response = await handler.execute(ctx as PluginContextV3, input);

    expect(response.result.success).toBe(true);
    expect(response.result.commitsPushed).toBe(1);
    expect(vaultPush).toHaveBeenCalledTimes(1);
    expect(await loadPlan(repoDir, 'root')).toBeNull();
  });

  // case: S-423.2
  it('redacts raw remote URLs and credentials before emitting analytics events', async () => {
    const leakedToken = ['ghp', 'superSecretToken987654321'].join('_');
    const leakedQuery = 'access_token=querySecret123';
    const vaultPush = vi.fn(async (req: VaultPushRequest) => ({
      success: true,
      remote: req.remote,
      branch: req.branch,
      commitsPushed: req.commitsToPush,
    }));

    const handler = createPushHandler({ vaultPush });
    const { ctx, cleanup } = createTestContext({ cwd: repoDir, host: 'rest' });
    cleanups.push(cleanup);

    const track = vi.fn().mockResolvedValue(undefined);
    const analyticsCtx = {
      ...ctx,
      platform: {
        ...ctx.platform,
        analytics: {
          ...ctx.platform.analytics,
          track,
        },
      },
    } as PluginContextV3;

    // 1. HTTPS URL with userinfo, password/token, path, query, fragment
    await handler.execute(analyticsCtx, {
      body: {
        scope: 'root',
        remote: `https://x-access-token:${leakedToken}@github.com/acme/private-repo.git?${leakedQuery}#frag`,
        force: false,
      },
    });

    expect(track).toHaveBeenCalledTimes(1);
    const [eventName, payload] = track.mock.calls[0] as [string, Record<string, unknown>];
    expect(eventName).toBe('commit.push.success');
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(leakedToken);
    expect(serialized).not.toContain('x-access-token');
    expect(serialized).not.toContain(leakedQuery);
    expect(serialized).not.toContain('private-repo');
    expect(payload.remote).toBe('github.com');

    // 2. SCP-style URL with credentials/path on failed push
    track.mockClear();
    const failHandler = createPushHandler({
      vaultPush: async (req) => ({
        success: false,
        remote: req.remote,
        branch: req.branch,
        commitsPushed: 0,
        error: 'remote rejected',
      }),
    });
    await failHandler.execute(analyticsCtx, {
      body: {
        scope: 'root',
        remote: `${leakedToken}@gitlab.example.com:acme/secret.git`,
        force: false,
      },
    });

    expect(track).toHaveBeenCalledTimes(1);
    const [failEvent, failPayload] = track.mock.calls[0] as [string, Record<string, unknown>];
    expect(failEvent).toBe('commit.push.failed');
    expect(JSON.stringify(failPayload)).not.toContain(leakedToken);
    expect(JSON.stringify(failPayload)).not.toContain('secret.git');
    expect(failPayload.remote).toBe('gitlab.example.com');

    // 3. Plain alias remains intact
    track.mockClear();
    await handler.execute(analyticsCtx, {
      body: {
        scope: 'root',
        remote: 'origin',
        force: false,
      },
    });
    expect(track).toHaveBeenCalledWith(
      'commit.push.success',
      expect.objectContaining({ remote: 'origin' }),
    );
  });

  // case: S-423.2
  it('fails closed in REST push, CLI push, and CLI run when trusted ctx marks secured or cloud with empty env', async () => {
    const savedEnv = { ...process.env };
    const clearPolicyEnv = () => {
      delete process.env.KB_EXECUTION_HOST_TYPE;
      delete process.env.KB_DISTRIBUTED_EXECUTION;
      delete process.env.KB_SECURED_MODE;
      delete process.env.KB_ALLOW_LOCAL_GIT_PUSH;
      delete process.env.KB_GIT_VAULT_PUSH_URL;
      delete process.env.KB_GIT_VAULT_PUSH_TOKEN;
    };

    try {
      clearPolicyEnv();

      // Policy helper truth table (empty env)
      expect(shouldRequireVaultPush(undefined)).toBe(false);
      expect(shouldRequireVaultPush({ runtimeMode: 'local', executionHostType: 'local' })).toBe(false);
      expect(shouldRequireVaultPush({ runtimeMode: 'secured' })).toBe(true);
      expect(shouldRequireVaultPush({ executionHostType: 'cloud' })).toBe(true);

      // KB_ALLOW_LOCAL_GIT_PUSH=true may relax secured-mode local node, NEVER cloud host
      process.env.KB_ALLOW_LOCAL_GIT_PUSH = 'true';
      expect(shouldRequireVaultPush({ runtimeMode: 'secured', executionHostType: 'local' })).toBe(false);
      expect(shouldRequireVaultPush({ runtimeMode: 'local', executionHostType: 'cloud' })).toBe(true);
      expect(shouldRequireVaultPush({ runtimeMode: 'secured', executionHostType: 'cloud' })).toBe(true);
      clearPolicyEnv();

      // 1. REST push fails closed for runtimeMode='secured' and executionHostType='cloud'
      const restHandler = createPushHandler();
      for (const ctxOverrides of [
        { runtimeMode: 'secured' as const, executionHostType: 'local' as const },
        { runtimeMode: 'local' as const, executionHostType: 'cloud' as const },
      ]) {
        const { ctx, cleanup } = createTestContext({ cwd: repoDir, host: 'rest' });
        cleanups.push(cleanup);
        const trustedCtx: PluginContextV3 = { ...ctx, ...ctxOverrides };
        const res = await restHandler.execute(trustedCtx, {
          body: { scope: 'root', remote: 'origin', force: false },
        });
        expect(res.result.success).toBe(false);
        expect(res.result.error).toMatch(/vault push delegate/i);
      }

      // 2. CLI push fails closed for runtimeMode='secured' and executionHostType='cloud'
      for (const ctxOverrides of [
        { runtimeMode: 'secured' as const, executionHostType: 'local' as const },
        { runtimeMode: 'local' as const, executionHostType: 'cloud' as const },
      ]) {
        const { ctx, cleanup } = createTestContext({ cwd: repoDir, host: 'cli' });
        cleanups.push(cleanup);
        const trustedCliCtx: PluginCommandContextV3 = {
          ...(ctx as PluginCommandContextV3),
          ...ctxOverrides,
        };
        const res = await cliPushCommand.execute(trustedCliCtx, { json: true });
        expect(res).toMatchObject({ success: false, commits: 0 });
      }

      // 3. CLI run --with-push fails closed for executionHostType='cloud' even with KB_ALLOW_LOCAL_GIT_PUSH=true
      loaderFailSpy.mockClear();
      process.env.KB_ALLOW_LOCAL_GIT_PUSH = 'true';
      writeFileSync(join(repoDir, 'notes.md'), 'cloud push test\n', 'utf-8');
      const { ctx, cleanup } = createTestContext({ cwd: repoDir, host: 'cli' });
      cleanups.push(cleanup);
      const cloudRunCtx: PluginCommandContextV3 = {
        ...(ctx as PluginCommandContextV3),
        runtimeMode: 'secured',
        executionHostType: 'cloud',
        platform: {
          ...ctx.platform,
          config: {
            ...ctx.platform.config,
            getRawConfig: vi.fn().mockResolvedValue({
              platform: { adapters: { llm: 'mock-llm' } },
            }),
          },
        },
      };
      const runRes = await cliRunCommand.execute(cloudRunCtx, {
        argv: [],
        flags: {
          scope: '',
          'dry-run': false,
          'allow-secrets': false,
          'with-push': true,
          yes: true,
          json: true,
        },
      });
      expect(runRes).toMatchObject({ applied: true, pushed: false });
      expect(loaderFailSpy).toHaveBeenCalledWith(
        expect.stringMatching(/vault push delegate/i),
      );
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) {
          delete process.env[key];
        }
      }
      Object.assign(process.env, savedEnv);
    }
  });

  // case: S-423.2
  it('keeps @kb-labs/commit free of @kb-labs/agents imports and isCloud branches', () => {
    const srcRoot = join(import.meta.dirname, '..', 'src');
    const files = collectSourceFiles(srcRoot);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      expect(content, `forbidden @kb-labs/agents import in ${file}`).not.toContain('@kb-labs/agents');
      expect(content, `forbidden isCloud branch in ${file}`).not.toMatch(/\bisCloud\b/);
    }
  });
});

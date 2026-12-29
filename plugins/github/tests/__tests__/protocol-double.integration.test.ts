import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  resolveLiveContractTarget,
  startTestServicesPool,
  type InstanceInfo,
  type TestServicesPool,
} from '@kb-labs/testing-doubles';
import createBranch from '../../src/handlers/create-branch.js';
import dispatchWorkflow from '../../src/handlers/dispatch-workflow.js';
import fetchIssue from '../../src/handlers/fetch-issue.js';
import getWorkflowRun from '../../src/handlers/get-workflow-run.js';
import postComment from '../../src/handlers/post-comment.js';
import publishRelease from '../../src/handlers/publish-release.js';
import rerunFailedJobs from '../../src/handlers/rerun-failed-jobs.js';
import { clearGithubTokenCache, resolveGithubTokenAsync } from '../../src/lib/token.js';

const ENV_KEYS = ['GITHUB_API_URL', 'GITHUB_WORKFLOW_TOKEN', 'GITHUB_RELEASE_BOT_TOKEN'] as const;

type HandlerCtx = Parameters<typeof publishRelease.execute>[0];

function makeRealContext(): { ctx: HandlerCtx; cleanup: () => void } {
  const { ctx, cleanup } = createTestContext();
  const realCtx: HandlerCtx = {
    ...ctx,
    runtime: {
      ...ctx.runtime,
      fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
      env: (key: string) => process.env[key],
    },
  };
  return { ctx: realCtx, cleanup };
}

const liveTarget = resolveLiveContractTarget('github', [
  'KB_LIVE_GITHUB_TOKEN',
  'KB_LIVE_GITHUB_OWNER',
  'KB_LIVE_GITHUB_REPO',
] as const);
const isLive = liveTarget.mode === 'live';

describe.skipIf(liveTarget.mode === 'skip')('GitHub plugin protocol-double integration', () => {
  let pool: TestServicesPool | undefined;
  let instance: InstanceInfo | undefined;
  let apiUrl: string;
  let token: string;
  let owner: string;
  let repo: string;
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  const cleanups: Array<() => void> = [];

  beforeAll(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    if (liveTarget.mode === 'live') {
      apiUrl = (process.env.KB_LIVE_GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, '');
      token = liveTarget.env.KB_LIVE_GITHUB_TOKEN;
      owner = liveTarget.env.KB_LIVE_GITHUB_OWNER;
      repo = liveTarget.env.KB_LIVE_GITHUB_REPO;
    } else {
      pool = await startTestServicesPool();
      instance = await pool.client.acquire({
        kind: 'github',
        name: 'github-plugin-test',
        config: { owner: 'kb-labs', repo: 'test-repo' },
      });
      apiUrl = instance.env.GITHUB_API_URL!;
      token = instance.env.GITHUB_TOKEN!;
      owner = 'kb-labs';
      repo = 'test-repo';
    }
    process.env.GITHUB_API_URL = apiUrl;
    process.env.GITHUB_WORKFLOW_TOKEN = token;
    delete process.env.GITHUB_RELEASE_BOT_TOKEN;
    clearGithubTokenCache();
  });

  afterAll(async () => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    clearGithubTokenCache();
    if (pool && instance) {
      await pool.client.release(instance.id).catch(() => undefined);
      await pool.stop();
    }
  });

  beforeEach(async () => {
    if (pool && instance) {
      await pool.client.setFaults(instance.id, []);
      await pool.client.clearEvents(instance.id);
    }
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('resolves GITHUB_WORKFLOW_TOKEN without CLI fallback', async () => {
    const resolved = await resolveGithubTokenAsync({ allowCliFallback: false });
    expect(resolved === token).toBe(true);
  });

  it.skipIf(isLive)('creates a release (201), rejects duplicate (422), and updates when updateIfExists=true', async () => {
    const { ctx, cleanup } = makeRealContext();
    cleanups.push(cleanup);

    const created = await publishRelease.execute(ctx, {
      owner,
      repo,
      tagName: 'v1.0.0',
      name: 'v1.0.0',
      body: 'Initial release',
      draft: false,
      prerelease: false,
      generateReleaseNotes: false,
      updateIfExists: false,
    });
    expect(created.tagName).toBe('v1.0.0');
    expect(created.updated).toBe(false);
    expect(created.releaseId).toBeGreaterThan(0);

    await expect(
      publishRelease.execute(ctx, {
        owner,
        repo,
        tagName: 'v1.0.0',
        name: 'v1.0.0',
        draft: false,
        prerelease: false,
        generateReleaseNotes: false,
        updateIfExists: false,
      }),
    ).rejects.toThrow(/422/);

    const updated = await publishRelease.execute(ctx, {
      owner,
      repo,
      tagName: 'v1.0.0',
      name: 'v1.0.0 updated',
      body: 'Updated notes',
      draft: false,
      prerelease: true,
      generateReleaseNotes: false,
      updateIfExists: true,
    });
    expect(updated.releaseId).toBe(created.releaseId);
    expect(updated.updated).toBe(true);

    const events = await pool!.client.events(instance!.id);
    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const ev of events) {
      expect(ev.headers?.authorization).toBe('[REDACTED]');
    }
  });

  it('handles 401 for an invalid token and 404 for missing issue', async () => {
    const { ctx, cleanup } = makeRealContext();
    cleanups.push(cleanup);

    await expect(
      fetchIssue.execute(ctx, {
        owner,
        repo,
        issueNumber: 1,
        token: 'invalid-github-token',
      }),
    ).rejects.toThrow(/401/);

    await expect(
      fetchIssue.execute(ctx, {
        owner,
        repo,
        issueNumber: 999999999,
      }),
    ).rejects.toThrow(/404/);
  });

  it('creates an issue, posts a comment, verifies persistence, and closes in live mode', async () => {
    const { ctx, cleanup } = makeRealContext();
    cleanups.push(cleanup);

    const issueRes = await fetch(`${apiUrl}/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        title: `Contract test issue ${Date.now()}`,
        body: 'Created for comment persistence verification',
      }),
    });
    expect(issueRes.status).toBe(201);
    const createdIssue = (await issueRes.json()) as { number: number; comments?: number };
    expect(createdIssue.number).toBeGreaterThan(0);
    const initialComments = createdIssue.comments ?? 0;

    let testErr: unknown;
    let cleanupErr: Error | undefined;
    try {
      const comment = await postComment.execute(ctx, {
        owner,
        repo,
        issueNumber: createdIssue.number,
        body: 'hello from contract test',
      });
      expect(comment.commentId).toBeGreaterThan(0);
      expect(comment.url).toBeTruthy();

      const issueAfterRes = await fetch(
        `${apiUrl}/repos/${owner}/${repo}/issues/${createdIssue.number}`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
          },
        },
      );
      expect(issueAfterRes.status).toBe(200);
      const issueAfter = (await issueAfterRes.json()) as { comments?: number };
      expect(issueAfter.comments).toBe(initialComments + 1);
    } catch (err) {
      testErr = err;
    } finally {
      if (isLive) {
        try {
          const closeRes = await fetch(`${apiUrl}/repos/${owner}/${repo}/issues/${createdIssue.number}`, {
            method: 'PATCH',
            headers: {
              Accept: 'application/vnd.github+json',
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ state: 'closed' }),
          });
          if (!closeRes.ok) {
            cleanupErr = new Error(
              `Failed to close live sandbox issue #${createdIssue.number}: HTTP ${closeRes.status}`,
            );
          }
        } catch {
          cleanupErr = new Error(
            `Failed to close live sandbox issue #${createdIssue.number}: network error`,
          );
        }
      }
    }
    if (testErr !== undefined) {
      throw testErr;
    }
    if (cleanupErr) {
      throw cleanupErr;
    }
  });

  it.skipIf(isLive)('creates branches, posts comments, dispatches workflow, reads run, and reruns failed jobs', async () => {
    const { ctx, cleanup } = makeRealContext();
    cleanups.push(cleanup);

    const branch = await createBranch.execute(ctx, {
      owner,
      repo,
      branchName: 'feat/protocol-double',
      fromBranch: 'main',
    });
    expect(branch.branchName).toBe('feat/protocol-double');
    expect(branch.sha).toBeTruthy();

    await expect(
      createBranch.execute(ctx, {
        owner,
        repo,
        branchName: 'feat/missing-base',
        fromBranch: 'nonexistent-base-branch',
      }),
    ).rejects.toThrow(/404/);

    await expect(
      postComment.execute(ctx, {
        owner,
        repo,
        issueNumber: 42,
        body: 'should fail on missing issue',
      }),
    ).rejects.toThrow(/404/);

    const dispatched = await dispatchWorkflow.execute(ctx, {
      owner,
      repo,
      workflow: 'ci.yml',
      ref: 'main',
      waitForRunId: true,
      pollTimeoutMs: 5_000,
      pollIntervalMs: 100,
      allowCliFallback: false,
    });
    expect(dispatched.dispatched).toBe(true);
    expect(dispatched.workflow).toBe('ci.yml');
    expect(dispatched.runId).toBeGreaterThan(0);

    const run = await getWorkflowRun.execute(ctx, {
      owner,
      repo,
      runId: dispatched.runId!,
      allowCliFallback: false,
    });
    expect(run.runId).toBe(dispatched.runId);
    expect(run.attempt).toBe(1);
    expect(run.jobs.length).toBeGreaterThan(0);

    const rerun = await rerunFailedJobs.execute(ctx, {
      owner,
      repo,
      runId: dispatched.runId!,
      allowCliFallback: false,
    });
    expect(rerun.rerun).toBe(true);
    expect(rerun.runId).toBe(dispatched.runId);

    const updatedRun = await getWorkflowRun.execute(ctx, {
      owner,
      repo,
      runId: dispatched.runId!,
      allowCliFallback: false,
    });
    expect(updatedRun.attempt).toBe(2);

    const allEvents = await pool!.client.events(instance!.id);
    expect(allEvents.length).toBeGreaterThanOrEqual(7);
    for (const ev of allEvents) {
      expect(ev.headers?.authorization).toBe('[REDACTED]');
    }
  });

  it.skipIf(isLive)('exchanges a 3-part Bearer JWT for an installation token and redacts it from events', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: '123', iat: 1_700_000_000, exp: 1_700_000_600 })).toString('base64url');
    const signature = Buffer.from('test-signature').toString('base64url');
    const jwt = `${header}.${payload}.${signature}`;

    const res = await fetch(`${apiUrl}/app/installations/123/access_tokens`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token?: string };
    expect(typeof body.token).toBe('string');
    expect(body.token).toMatch(/^ghs_/);

    const events = await pool!.client.events(instance!.id);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(body.token!);
    expect(serialized).not.toContain(jwt);
  });
});

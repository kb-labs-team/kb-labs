import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { execSyncMock } = vi.hoisted(() => ({ execSyncMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execSync: execSyncMock };
});

import dispatchWorkflowHandler from '../../src/handlers/dispatch-workflow.js';
import getWorkflowRunHandler from '../../src/handlers/get-workflow-run.js';
import listWorkflowRunsHandler from '../../src/handlers/list-workflow-runs.js';
import rerunFailedJobsHandler from '../../src/handlers/rerun-failed-jobs.js';
import {
  resolveGithubToken,
  resolveGithubTokenAsync,
  buildGithubHeaders,
  redactFailureSummary,
  clearGithubTokenCache,
} from '../../src/lib/token.js';

type DispatchCtx = Parameters<typeof dispatchWorkflowHandler.execute>[0];
type GetRunCtx = Parameters<typeof getWorkflowRunHandler.execute>[0];
type ListRunsCtx = Parameters<typeof listWorkflowRunsHandler.execute>[0];
type RerunCtx = Parameters<typeof rerunFailedJobsHandler.execute>[0];

function makeResponse(status: number, body?: unknown): Response {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCtx<T>(fetch: ReturnType<typeof vi.fn>): T {
  return { runtime: { fetch } } as unknown as T;
}

const ENV_KEYS = [
  'GITHUB_WORKFLOW_TOKEN',
  'GITHUB_RELEASE_BOT_TOKEN',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_INSTALLATION_ID',
] as const;

describe('workflow run primitives (S-460)', () => {
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    clearGithubTokenCache();
    execSyncMock.mockReset();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // case: S-460.1
  it('S-460.1: dispatch-workflow sends 2026-03-10 header and return_run_details and parses 200 OK receipt', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(200, {
      workflow_run_id: 987654321,
      run_url: 'https://api.github.com/repos/acme/myrepo/actions/runs/987654321',
      html_url: 'https://github.com/acme/myrepo/actions/runs/987654321',
    }));

    const result = await dispatchWorkflowHandler.execute(makeCtx<DispatchCtx>(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      workflow: 'release.yml',
      ref: 'master',
      inputs: { version: '2.123.0' },
      waitForRunId: true,
      pollTimeoutMs: 30_000,
      pollIntervalMs: 2_000,
      token: 'tok-123',
      allowCliFallback: false,
    });

    expect(result).toEqual({
      dispatched: true,
      workflow: 'release.yml',
      ref: 'master',
      runId: 987654321,
      runUrl: 'https://api.github.com/repos/acme/myrepo/actions/runs/987654321',
      htmlUrl: 'https://github.com/acme/myrepo/actions/runs/987654321',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/acme/myrepo/actions/workflows/release.yml/dispatches');
    expect(init.method).toBe('POST');
    expect(init.headers['X-GitHub-Api-Version']).toBe('2026-03-10');
    expect(JSON.parse(String(init.body))).toEqual({
      ref: 'master',
      inputs: { version: '2.123.0' },
      return_run_details: true,
    });
  });

  // case: S-460.1
  it('S-460.1: dispatch-workflow handles 204 No Content fallback cleanly', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(204));

    const result = await dispatchWorkflowHandler.execute(makeCtx<DispatchCtx>(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      workflow: 'release.yml',
      ref: 'master',
      waitForRunId: false,
      pollTimeoutMs: 30_000,
      pollIntervalMs: 2_000,
      token: 'tok-123',
    });

    expect(result).toEqual({
      dispatched: true,
      workflow: 'release.yml',
      ref: 'master',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({
      ref: 'master',
      return_run_details: true,
    });
  });

  // case: S-460.2
  it('S-460.2: resolveGithubToken and resolveGithubTokenAsync fail closed when allowCliFallback is false', async () => {
    execSyncMock.mockReturnValue('gh-should-not-be-used\n');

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

  // case: S-460.2
  it('S-460.2: dispatch-workflow fails closed before fetch when allowCliFallback is false and no token is set', async () => {
    const fetch = vi.fn();
    await expect(
      dispatchWorkflowHandler.execute(makeCtx<DispatchCtx>(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        workflow: 'release.yml',
        ref: 'master',
        waitForRunId: false,
        pollTimeoutMs: 30_000,
        pollIntervalMs: 2_000,
        allowCliFallback: false,
      }),
    ).rejects.toThrow(/CLI fallback disabled/i);
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  // case: S-460.3
  it('S-460.3: redactFailureSummary strips secrets and bounds length to 240 chars', () => {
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

  // case: S-460.3
  it('S-460.3: get-workflow-run returns run metadata, attempt-specific jobs, timings, and redacted failureSummary', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, {
        id: 555,
        name: 'Release Publish',
        workflow_id: 77,
        path: '.github/workflows/release.yml',
        head_branch: 'master',
        head_sha: 'abc123def456',
        run_number: 42,
        run_attempt: 2,
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://github.com/acme/myrepo/actions/runs/555',
        created_at: '2026-12-27T10:00:00.000Z',
        run_started_at: '2026-12-27T10:00:15.000Z',
        updated_at: '2026-12-27T10:02:15.000Z',
      }))
      .mockResolvedValueOnce(makeResponse(200, {
        total_count: 2,
        jobs: [
          {
            id: 1001,
            name: 'build',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-27T10:00:16.000Z',
            completed_at: '2026-12-27T10:01:00.000Z',
            steps: [{ name: 'Checkout', conclusion: 'success' }, { name: 'Build', conclusion: 'success' }],
          },
          {
            id: 1002,
            name: 'publish-npm',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2026-12-27T10:01:01.000Z',
            completed_at: '2026-12-27T10:02:15.000Z',
            steps: [
              { name: 'Setup', conclusion: 'success' },
              { name: `Publish with npm_secretToken999 and ghp_abc123456 ${'detail '.repeat(60)}`, conclusion: 'failure' },
            ],
          },
        ],
      }));

    const result = await getWorkflowRunHandler.execute(makeCtx<GetRunCtx>(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      runId: 555,
      token: 'tok-123',
      allowCliFallback: false,
    });

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/acme/myrepo/actions/runs/555',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-GitHub-Api-Version': '2026-03-10' }),
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/acme/myrepo/actions/runs/555/attempts/2/jobs?per_page=100',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-GitHub-Api-Version': '2026-03-10' }),
      }),
    );

    expect(result.runId).toBe(555);
    expect(result.name).toBe('Release Publish');
    expect(result.workflowId).toBe(77);
    expect(result.path).toBe('.github/workflows/release.yml');
    expect(result.branch).toBe('master');
    expect(result.headSha).toBe('abc123def456');
    expect(result.runNumber).toBe(42);
    expect(result.attempt).toBe(2);
    expect(result.status).toBe('completed');
    expect(result.conclusion).toBe('failure');
    expect(result.htmlUrl).toBe('https://github.com/acme/myrepo/actions/runs/555');
    expect(result.queueMs).toBe(15_000);
    expect(result.durationMs).toBe(120_000);
    expect(result.jobs).toHaveLength(2);
    expect(result.jobs[0]).toEqual({
      id: 1001,
      name: 'build',
      status: 'completed',
      conclusion: 'success',
      startedAt: '2026-12-27T10:00:16.000Z',
      completedAt: '2026-12-27T10:01:00.000Z',
      stepsCount: 2,
    });
    expect(result.jobs[1]?.id).toBe(1002);
    expect(result.jobs[1]?.name).toBe('publish-npm');
    expect(result.jobs[1]?.stepsCount).toBe(2);
    expect(result.jobs[1]?.failedStepName).toBeDefined();
    expect(result.jobs[1]?.failedStepName).not.toContain('npm_secretToken999');
    expect(result.jobs[1]?.failedStepName).not.toContain('ghp_abc123456');
    expect(result.failureSummary).toBeDefined();
    expect(result.failureSummary!.length).toBeLessThanOrEqual(240);
    expect(result.failureSummary).not.toContain('npm_secretToken999');
    expect(result.failureSummary).not.toContain('ghp_abc123456');
    expect(result.failureSummary).toContain('publish-npm');
  });

  // case: S-460.3
  it('S-460.3: get-workflow-run honors explicit attempt parameter and redacts HTTP error bodies', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, {
        id: 555,
        name: 'Release',
        workflow_id: 77,
        path: '.github/workflows/release.yml',
        head_branch: 'master',
        head_sha: 'abc123',
        run_number: 42,
        run_attempt: 3,
        status: 'completed',
        conclusion: 'success',
        html_url: 'https://github.com/acme/myrepo/actions/runs/555',
        created_at: '2026-12-27T10:00:00.000Z',
        run_started_at: '2026-12-27T10:00:05.000Z',
        updated_at: '2026-12-27T10:00:35.000Z',
      }))
      .mockResolvedValueOnce(makeResponse(200, { total_count: 0, jobs: [] }));

    const result = await getWorkflowRunHandler.execute(makeCtx<GetRunCtx>(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      runId: 555,
      attempt: 1,
      token: 'tok-123',
    });

    expect(result.attempt).toBe(1);
    expect(result.failureSummary).toBeUndefined();
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/acme/myrepo/actions/runs/555/attempts/1/jobs?per_page=100',
      expect.anything(),
    );

    const errFetch = vi.fn().mockResolvedValueOnce(
      makeResponse(401, { message: 'Bad credentials Bearer secret-token-xyz ghp_supersecret' }),
    );
    await expect(
      getWorkflowRunHandler.execute(makeCtx<GetRunCtx>(errFetch), {
        owner: 'acme',
        repo: 'myrepo',
        runId: 555,
        token: 'tok-123',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = String(err);
      return msg.includes('401') && !msg.includes('secret-token-xyz') && !msg.includes('ghp_supersecret');
    });
  });

  // case: S-460.4
  it('S-460.4: list-workflow-runs queries workflow-scoped or repo-wide runs with filters', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(200, {
      total_count: 25,
      workflow_runs: [
        {
          id: 901,
          name: 'CI',
          workflow_id: 12,
          path: '.github/workflows/ci.yml',
          head_branch: 'master',
          head_sha: 'deadbeef',
          run_number: 100,
          run_attempt: 2,
          event: 'workflow_dispatch',
          status: 'completed',
          conclusion: 'success',
          html_url: 'https://github.com/acme/myrepo/actions/runs/901',
          created_at: '2026-12-27T09:00:00.000Z',
          run_started_at: '2026-12-27T09:00:10.000Z',
          updated_at: '2026-12-27T09:01:10.000Z',
        },
      ],
    }));

    const result = await listWorkflowRunsHandler.execute(makeCtx<ListRunsCtx>(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      workflow: 'ci.yml',
      branch: 'master',
      status: 'completed',
      event: 'workflow_dispatch',
      created: '>=2026-12-01',
      perPage: 20,
      page: 2,
      token: 'tok-123',
    });

    const calledUrl = new URL(String(fetch.mock.calls[0]![0]));
    expect(calledUrl.pathname).toBe('/repos/acme/myrepo/actions/workflows/ci.yml/runs');
    expect(calledUrl.searchParams.get('branch')).toBe('master');
    expect(calledUrl.searchParams.get('status')).toBe('completed');
    expect(calledUrl.searchParams.get('event')).toBe('workflow_dispatch');
    expect(calledUrl.searchParams.get('created')).toBe('>=2026-12-01');
    expect(calledUrl.searchParams.get('per_page')).toBe('20');
    expect(calledUrl.searchParams.get('page')).toBe('2');

    expect(result).toEqual({
      totalCount: 25,
      runs: [
        {
          runId: 901,
          name: 'CI',
          workflowId: 12,
          path: '.github/workflows/ci.yml',
          branch: 'master',
          headSha: 'deadbeef',
          runNumber: 100,
          attempt: 2,
          event: 'workflow_dispatch',
          status: 'completed',
          conclusion: 'success',
          htmlUrl: 'https://github.com/acme/myrepo/actions/runs/901',
          createdAt: '2026-12-27T09:00:00.000Z',
          runStartedAt: '2026-12-27T09:00:10.000Z',
          updatedAt: '2026-12-27T09:01:10.000Z',
          queueMs: 10_000,
          durationMs: 60_000,
        },
      ],
    });
  });

  // case: S-460.5
  it('S-460.5: rerun-failed-jobs allows rerun when all failing jobs match exact or trailing-* patterns', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, { id: 700, run_attempt: 1 }))
      .mockResolvedValueOnce(makeResponse(200, {
        total_count: 3,
        jobs: [
          { id: 1, name: 'build', conclusion: 'success' },
          { id: 2, name: 'verify-linux', conclusion: 'failure' },
          { id: 3, name: 'smoke-macos-arm64', conclusion: 'timed_out' },
        ],
      }))
      .mockResolvedValueOnce(makeResponse(201, {}));

    const result = await rerunFailedJobsHandler.execute(makeCtx<RerunCtx>(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      runId: 700,
      eligibleJobs: ['verify-linux', 'smoke-*'],
      token: 'tok-123',
      allowCliFallback: false,
    });

    expect(result).toEqual({
      rerun: true,
      runId: 700,
      attempt: 1,
      failedJobs: ['verify-linux', 'smoke-macos-arm64'],
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      'https://api.github.com/repos/acme/myrepo/actions/runs/700/rerun-failed-jobs',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-GitHub-Api-Version': '2026-03-10' }),
      }),
    );
  });

  // case: S-460.5
  it('S-460.5: rerun-failed-jobs rejects ineligible failures without sending POST mutation', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, { id: 701, run_attempt: 2 }))
      .mockResolvedValueOnce(makeResponse(200, {
        total_count: 2,
        jobs: [
          { id: 1, name: 'smoke-linux', conclusion: 'failure' },
          { id: 2, name: 'publish-prod', conclusion: 'cancelled' },
        ],
      }));

    await expect(
      rerunFailedJobsHandler.execute(makeCtx<RerunCtx>(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        runId: 701,
        eligibleJobs: ['smoke-*'],
        token: 'tok-123',
      }),
    ).rejects.toThrow(/publish-prod/);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every((call) => call[1]?.method !== 'POST')).toBe(true);
  });

  // case: S-460.5
  it('S-460.5: rerun-failed-jobs rejects when eligibleJobs is set and no jobs failed', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, { id: 702, run_attempt: 1 }))
      .mockResolvedValueOnce(makeResponse(200, {
        total_count: 1,
        jobs: [{ id: 1, name: 'smoke-linux', conclusion: 'success' }],
      }));

    await expect(
      rerunFailedJobsHandler.execute(makeCtx<RerunCtx>(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        runId: 702,
        eligibleJobs: ['smoke-*'],
        token: 'tok-123',
      }),
    ).rejects.toThrow(/no failed jobs/i);

    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

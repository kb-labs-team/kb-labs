import { describe, it, expect, vi } from 'vitest';
import getWorkflowRunHandler from '../../src/handlers/get-workflow-run.js';

type GetRunCtx = Parameters<typeof getWorkflowRunHandler.execute>[0];

function makeResponse(status: number, body?: unknown): Response {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCtx(fetch: ReturnType<typeof vi.fn>): GetRunCtx {
  return { runtime: { fetch } } as unknown as GetRunCtx;
}

describe('get-workflow-run handler (S-460.3)', () => {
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

    const result = await getWorkflowRunHandler.execute(makeCtx(fetch), {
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

    const result = await getWorkflowRunHandler.execute(makeCtx(fetch), {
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
      getWorkflowRunHandler.execute(makeCtx(errFetch), {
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
});

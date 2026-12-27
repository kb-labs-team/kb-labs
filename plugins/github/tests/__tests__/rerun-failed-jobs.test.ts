import { describe, it, expect, vi } from 'vitest';
import rerunFailedJobsHandler from '../../src/handlers/rerun-failed-jobs.js';

type RerunCtx = Parameters<typeof rerunFailedJobsHandler.execute>[0];

function makeResponse(status: number, body?: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCtx(fetch: ReturnType<typeof vi.fn>): RerunCtx {
  return { runtime: { fetch } } as unknown as RerunCtx;
}

describe('rerun-failed-jobs handler (S-460.5)', () => {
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

    const result = await rerunFailedJobsHandler.execute(makeCtx(fetch), {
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
      rerunFailedJobsHandler.execute(makeCtx(fetch), {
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
      rerunFailedJobsHandler.execute(makeCtx(fetch), {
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

import { describe, it, expect, vi } from 'vitest';
import listWorkflowRunsHandler from '../../src/handlers/list-workflow-runs.js';

type ListRunsCtx = Parameters<typeof listWorkflowRunsHandler.execute>[0];

function makeResponse(status: number, body?: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCtx(fetch: ReturnType<typeof vi.fn>): ListRunsCtx {
  return { runtime: { fetch } } as unknown as ListRunsCtx;
}

describe('list-workflow-runs handler (S-460.4)', () => {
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

    const result = await listWorkflowRunsHandler.execute(makeCtx(fetch), {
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

  // case: S-460.4
  it('S-460.4: list-workflow-runs queries repo-wide endpoint when workflow is omitted', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(200, {
      total_count: 0,
      workflow_runs: [],
    }));

    const result = await listWorkflowRunsHandler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      token: 'tok-123',
    });

    const calledUrl = new URL(String(fetch.mock.calls[0]![0]));
    expect(calledUrl.pathname).toBe('/repos/acme/myrepo/actions/runs');
    expect(calledUrl.search).toBe('');
    expect(result).toEqual({ totalCount: 0, runs: [] });
  });
});

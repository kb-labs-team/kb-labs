import { describe, it, expect, vi } from 'vitest';
import handler from '../../src/handlers/dispatch-workflow.js';

type HandlerCtx = Parameters<typeof handler.execute>[0];

function makeResponse(status: number, body?: unknown): Response {
  if (status === 204) {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCtx(fetch: ReturnType<typeof vi.fn>): HandlerCtx {
  return { runtime: { fetch } } as unknown as HandlerCtx;
}

describe('dispatch-workflow handler', () => {
  it('dispatches workflow without polling when waitForRunId is false', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(204));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      workflow: 'release.yml',
      ref: 'master',
      inputs: { version: '2.122.0' },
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
    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/acme/myrepo/actions/workflows/release.yml/dispatches',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ref: 'master', return_run_details: true, inputs: { version: '2.122.0' } }),
      }),
    );
  });

  it('polls until matching workflow_dispatch run appears when waitForRunId is true', async () => {
    const oldCreatedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const freshCreatedAt = new Date(Date.now() + 1_000).toISOString();

    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(204))
      .mockResolvedValueOnce(makeResponse(200, {
        workflow_runs: [
          { id: 100, html_url: 'https://github.com/acme/myrepo/actions/runs/100', created_at: oldCreatedAt },
        ],
      }))
      .mockResolvedValueOnce(makeResponse(200, {
        workflow_runs: [
          { id: 202, html_url: 'https://github.com/acme/myrepo/actions/runs/202', created_at: freshCreatedAt },
          { id: 100, html_url: 'https://github.com/acme/myrepo/actions/runs/100', created_at: oldCreatedAt },
        ],
      }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      workflow: 'release.yml',
      ref: 'master',
      waitForRunId: true,
      pollTimeoutMs: 5_000,
      pollIntervalMs: 10,
      token: 'tok-123',
    });

    expect(result).toEqual({
      dispatched: true,
      workflow: 'release.yml',
      ref: 'master',
      runId: 202,
      runUrl: 'https://github.com/acme/myrepo/actions/runs/202',
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('returns dispatched: true without runId when polling times out', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(204))
      .mockImplementation(async () => makeResponse(200, { workflow_runs: [] }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      workflow: 'release.yml',
      ref: 'master',
      waitForRunId: true,
      pollTimeoutMs: 25,
      pollIntervalMs: 10,
      token: 'tok-123',
    });

    expect(result).toEqual({
      dispatched: true,
      workflow: 'release.yml',
      ref: 'master',
    });
  });

  it('throws when dispatch call fails', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(404, { message: 'Not Found' }));

    await expect(
      handler.execute(makeCtx(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        workflow: 'missing.yml',
        ref: 'master',
        waitForRunId: false,
        pollTimeoutMs: 30_000,
        pollIntervalMs: 2_000,
        token: 'tok-123',
      }),
    ).rejects.toThrow(/404/);
  });
});

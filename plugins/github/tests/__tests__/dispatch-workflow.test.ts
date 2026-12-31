import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { execSyncMock } = vi.hoisted(() => ({ execSyncMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execSync: execSyncMock };
});

import handler from '../../src/handlers/dispatch-workflow.js';
import { clearGithubTokenCache } from '../../src/lib/token.js';

const ENV_KEYS = [
  'GITHUB_WORKFLOW_TOKEN',
  'GITHUB_RELEASE_BOT_TOKEN',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_INSTALLATION_ID',
] as const;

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
      if (value === undefined) {delete process.env[key];}
      else {process.env[key] = value;}
    }
  });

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

  // case: S-460.1
  it('S-460.1: dispatch-workflow sends 2026-03-10 header and return_run_details and parses 200 OK receipt', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(200, {
      workflow_run_id: 987654321,
      run_url: 'https://api.github.com/repos/acme/myrepo/actions/runs/987654321',
      html_url: 'https://github.com/acme/myrepo/actions/runs/987654321',
    }));

    const result = await handler.execute(makeCtx(fetch), {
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

    const result = await handler.execute(makeCtx(fetch), {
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
  it('S-460.2: dispatch-workflow fails closed before fetch when allowCliFallback is false and no token is set', async () => {
    const fetch = vi.fn();
    await expect(
      handler.execute(makeCtx(fetch), {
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
});

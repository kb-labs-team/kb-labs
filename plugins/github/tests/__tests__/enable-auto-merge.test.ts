import { describe, it, expect, vi } from 'vitest';
import handler from '../../src/handlers/enable-auto-merge.js';

type HandlerCtx = Parameters<typeof handler.execute>[0];

function makeResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCtx(fetch: ReturnType<typeof vi.fn>): HandlerCtx {
  return { runtime: { fetch } } as unknown as HandlerCtx;
}

describe('enable-auto-merge handler', () => {
  it('fetches PR node_id via REST and enables auto-merge via GraphQL', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, { node_id: 'PR_kwDOABC123' }))
      .mockResolvedValueOnce(makeResponse(200, {
        data: {
          enablePullRequestAutoMerge: {
            pullRequest: {
              number: 42,
              autoMergeRequest: { mergeMethod: 'REBASE' },
            },
          },
        },
      }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      prNumber: 42,
      mergeMethod: 'REBASE',
      token: 'tok-123',
    });

    expect(result).toEqual({
      prNumber: 42,
      enabled: true,
      mergeMethod: 'REBASE',
      nodeId: 'PR_kwDOABC123',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/acme/myrepo/pulls/42',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tok-123' }),
      }),
    );

    const gqlCall = fetch.mock.calls[1]!;
    expect(gqlCall[0]).toBe('https://api.github.com/graphql');
    const gqlPayload = JSON.parse(String(gqlCall[1].body));
    expect(gqlPayload.query).toContain('enablePullRequestAutoMerge');
    expect(gqlPayload.variables).toEqual({
      pullRequestId: 'PR_kwDOABC123',
      mergeMethod: 'REBASE',
    });
  });

  it('defaults mergeMethod to SQUASH', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, { node_id: 'PR_default' }))
      .mockResolvedValueOnce(makeResponse(200, {
        data: {
          enablePullRequestAutoMerge: {
            pullRequest: {
              number: 7,
              autoMergeRequest: { mergeMethod: 'SQUASH' },
            },
          },
        },
      }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      prNumber: 7,
      token: 'tok-123',
    } as Parameters<typeof handler.execute>[1]);

    expect(result).toEqual({
      prNumber: 7,
      enabled: true,
      mergeMethod: 'SQUASH',
      nodeId: 'PR_default',
    });
  });

  it('throws when GraphQL returns errors even with HTTP 200', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(200, { node_id: 'PR_err' }))
      .mockResolvedValueOnce(makeResponse(200, {
        errors: [{ message: 'Pull request auto merge is not allowed for this repository' }],
      }));

    await expect(
      handler.execute(makeCtx(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        prNumber: 9,
        mergeMethod: 'SQUASH',
        token: 'tok-123',
      }),
    ).rejects.toThrow(/auto merge is not allowed/);
  });

  it('throws when PR response lacks node_id', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(200, {}));

    await expect(
      handler.execute(makeCtx(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        prNumber: 11,
        mergeMethod: 'SQUASH',
        token: 'tok-123',
      }),
    ).rejects.toThrow(/node_id/);
  });
});

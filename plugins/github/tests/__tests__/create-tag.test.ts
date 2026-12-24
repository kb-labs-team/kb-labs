import { describe, it, expect, vi } from 'vitest';
import handler from '../../src/handlers/create-tag.js';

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

const COMMIT_SHA = '1111111111111111111111111111111111111111';
const TAG_OBJ_SHA = '2222222222222222222222222222222222222222';

describe('create-tag handler', () => {
  it('creates an annotated tag when message is provided', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(201, { sha: TAG_OBJ_SHA }))
      .mockResolvedValueOnce(makeResponse(201, { ref: 'refs/tags/v2.0.0', object: { sha: TAG_OBJ_SHA } }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      tagName: 'v2.0.0',
      sha: COMMIT_SHA,
      message: 'Release v2.0.0',
      token: 'tok-123',
    });

    expect(result).toEqual({
      tagName: 'v2.0.0',
      sha: TAG_OBJ_SHA,
      ref: 'refs/tags/v2.0.0',
      annotated: true,
      url: 'https://github.com/acme/myrepo/releases/tag/v2.0.0',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/acme/myrepo/git/tags',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          tag: 'v2.0.0',
          message: 'Release v2.0.0',
          object: COMMIT_SHA,
          type: 'commit',
        }),
      }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/acme/myrepo/git/refs',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ref: 'refs/tags/v2.0.0', sha: TAG_OBJ_SHA }),
      }),
    );
  });

  it('creates a lightweight tag when no message is provided', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(201, { ref: 'refs/tags/v2.0.1', object: { sha: COMMIT_SHA } }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      tagName: 'v2.0.1',
      sha: COMMIT_SHA,
      token: 'tok-123',
    });

    expect(result).toEqual({
      tagName: 'v2.0.1',
      sha: COMMIT_SHA,
      ref: 'refs/tags/v2.0.1',
      annotated: false,
      url: 'https://github.com/acme/myrepo/releases/tag/v2.0.1',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/acme/myrepo/git/refs',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ref: 'refs/tags/v2.0.1', sha: COMMIT_SHA }),
      }),
    );
  });

  it('throws on GitHub API failure', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(422, { message: 'Reference already exists' }));

    await expect(
      handler.execute(makeCtx(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        tagName: 'v2.0.1',
        sha: COMMIT_SHA,
        token: 'tok-123',
      }),
    ).rejects.toThrow(/422/);
  });
});

import { describe, it, expect, vi } from 'vitest';
import handler from '../../src/handlers/publish-release.js';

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

describe('publish-release handler', () => {
  it('creates a new GitHub release', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(201, {
      id: 501,
      tag_name: 'v2.122.0',
      url: 'https://api.github.com/repos/acme/myrepo/releases/501',
      html_url: 'https://github.com/acme/myrepo/releases/tag/v2.122.0',
    }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      tagName: 'v2.122.0',
      name: 'Release 2.122.0',
      body: 'Changelog...',
      draft: false,
      prerelease: false,
      targetCommitish: 'master',
      generateReleaseNotes: true,
      updateIfExists: false,
      token: 'tok-123',
    });

    expect(result).toEqual({
      releaseId: 501,
      tagName: 'v2.122.0',
      url: 'https://api.github.com/repos/acme/myrepo/releases/501',
      htmlUrl: 'https://github.com/acme/myrepo/releases/tag/v2.122.0',
      updated: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/acme/myrepo/releases',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          tag_name: 'v2.122.0',
          draft: false,
          prerelease: false,
          name: 'Release 2.122.0',
          body: 'Changelog...',
          target_commitish: 'master',
          generate_release_notes: true,
        }),
      }),
    );
  });

  it('updates existing release when POST returns 422 and updateIfExists is true', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(makeResponse(422, { message: 'already_exists' }))
      .mockResolvedValueOnce(makeResponse(200, {
        id: 501,
        tag_name: 'v2.122.0',
        url: 'https://api.github.com/repos/acme/myrepo/releases/501',
        html_url: 'https://github.com/acme/myrepo/releases/tag/v2.122.0',
      }))
      .mockResolvedValueOnce(makeResponse(200, {
        id: 501,
        tag_name: 'v2.122.0',
        url: 'https://api.github.com/repos/acme/myrepo/releases/501',
        html_url: 'https://github.com/acme/myrepo/releases/tag/v2.122.0',
      }));

    const result = await handler.execute(makeCtx(fetch), {
      owner: 'acme',
      repo: 'myrepo',
      tagName: 'v2.122.0',
      name: 'Release 2.122.0 (updated)',
      body: 'Updated notes',
      draft: false,
      prerelease: true,
      generateReleaseNotes: false,
      updateIfExists: true,
      token: 'tok-123',
    });

    expect(result).toEqual({
      releaseId: 501,
      tagName: 'v2.122.0',
      url: 'https://api.github.com/repos/acme/myrepo/releases/501',
      htmlUrl: 'https://github.com/acme/myrepo/releases/tag/v2.122.0',
      updated: true,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/acme/myrepo/releases/tags/v2.122.0',
      expect.anything(),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      'https://api.github.com/repos/acme/myrepo/releases/501',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          tag_name: 'v2.122.0',
          draft: false,
          prerelease: true,
          name: 'Release 2.122.0 (updated)',
          body: 'Updated notes',
        }),
      }),
    );
  });

  it('throws on 422 when updateIfExists is false', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(422, { message: 'already_exists' }));

    await expect(
      handler.execute(makeCtx(fetch), {
        owner: 'acme',
        repo: 'myrepo',
        tagName: 'v2.122.0',
        draft: false,
        prerelease: false,
        generateReleaseNotes: false,
        updateIfExists: false,
        token: 'tok-123',
      }),
    ).rejects.toThrow(/422/);
  });
});

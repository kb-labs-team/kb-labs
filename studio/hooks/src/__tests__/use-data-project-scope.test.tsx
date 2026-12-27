import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { PageContextProvider, type PageContext } from '../page-context';
import { ProjectScopeProvider } from '../project-scope-context';
import { useData, useMutateData, fetchStudioPluginData, studioFetch, StudioApiError } from '../use-data';
import { useInfiniteData } from '../use-infinite-data';
import { useSSE } from '../use-sse';

function createWrapper(projectId: string | null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pageContext: PageContext = {
    pageId: 'commit.overview',
    pluginId: '@kb-labs/commit',
    config: {},
    permissions: [],
  };
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <ProjectScopeProvider projectId={projectId}>
        <PageContextProvider value={pageContext}>{children}</PageContextProvider>
      </ProjectScopeProvider>
    </QueryClientProvider>
  );
}

describe('Studio plugin REST project scope', () => {
  it('does not fire GET /api when endpoint is empty or whitespace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 404 }));
    try {
      const empty = renderHook(() => useData(''), { wrapper: createWrapper('project-a') });
      const blank = renderHook(() => useData('   ', { enabled: true }), { wrapper: createWrapper('project-a') });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(empty.result.current.isLoading).toBe(false);
      expect(empty.result.current.isFetching).toBe(false);
      expect(blank.result.current.isLoading).toBe(false);
      expect(blank.result.current.isFetching).toBe(false);
      empty.unmount();
      blank.unmount();
    } finally {
      fetchMock.mockRestore();
    }
  });

  // case: S-121.8
  it('shows an opted-out read failure without retrying', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: {
        code: 'KB_ANALYTICS_STATS_UNSUPPORTED', message: 'Statistics unavailable', hint: 'Configure analytics',
      } }), { status: 501 }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: 2, retryDelay: 1 } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    try {
      const { result } = renderHook(() => useData('/v1/plugins/analytics/overview', { retry: false }), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error?.message).toContain('KB_ANALYTICS_STATS_UNSUPPORTED');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      client.clear();
    }
  });
  it('surfaces public mutation errors and falls back without exposing arbitrary response bodies', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Message rejected by host' } }), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ secret: 'private diagnostic' }), { status: 500, statusText: 'Server Error' }));
    try {
      const { result } = renderHook(() => useMutateData<{ message: string }, unknown>('/v1/plugins/commit/generate'), { wrapper: createWrapper('project-a') });
      await expect(result.current.mutateAsync({ message: 'hello' })).rejects.toThrow('Message rejected by host');
      await expect(result.current.mutateAsync({ message: 'hello' })).rejects.toThrow('failed: 500 Server Error');
    } finally {
      fetchMock.mockRestore();
    }
  });
  // case: S-121.8
  it('surfaces public catalog guidance for failed reads and hides arbitrary response bodies', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: {
        code: 'KB_ANALYTICS_STATS_UNSUPPORTED', message: 'Statistics unavailable', hint: 'Configure analytics',
      } }), { status: 501 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ secret: 'private diagnostic' }), { status: 500 }));
    try {
      const first = renderHook(() => useData('/v1/plugins/analytics/overview'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(first.result.current.error?.message).toContain('KB_ANALYTICS_STATS_UNSUPPORTED'));
      expect(first.result.current.error?.message).toContain('Configure analytics');
      const second = renderHook(() => useData('/v1/plugins/analytics/overview'), { wrapper: createWrapper('project-b') });
      await waitFor(() => expect(second.result.current.isError).toBe(true));
      expect(second.result.current.error?.message).not.toContain('private diagnostic');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('routes plugin reads through the active project and keeps global reads unscoped', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ options: [] }), { status: 200 }));
    try {
      const { result } = renderHook(() => useData('/v1/plugins/commit/scopes'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(result.current.data).toEqual({ options: [] }));
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/v1/projects/project-a/rest/plugins/commit/scopes',
        expect.objectContaining({
          method: 'GET',
          credentials: 'include',
          signal: expect.any(AbortSignal),
        }),
      );

      const globalRead = renderHook(() => useData('/v1/projects'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(globalRead.result.current.data).toEqual({ options: [] }));
      expect(fetchMock).toHaveBeenLastCalledWith(
        '/api/v1/projects',
        expect.objectContaining({
          method: 'GET',
          credentials: 'include',
          signal: expect.any(AbortSignal),
        }),
      );
      globalRead.unmount();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('routes plugin mutations through the active project', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    try {
      const { result } = renderHook(() => useMutateData<{ scope: string }, { ok: boolean }>('/v1/plugins/commit/generate'), {
        wrapper: createWrapper('project-b'),
      });
      await result.current.mutateAsync({ scope: 'root' });
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-b/rest/plugins/commit/generate', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ scope: 'root' }),
      }));
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('fetches a fresh project-specific result after the active project changes', async () => {
    let activeProjectId = 'project-a';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const projectId = url.match(/projects\/([^/]+)\/rest/)?.[1] ?? 'global';
      return new Response(JSON.stringify({ projectId }), { status: 200 });
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <ProjectScopeProvider projectId={activeProjectId}>
          <PageContextProvider value={{ pageId: 'commit.overview', pluginId: '@kb-labs/commit', config: {}, permissions: [] }}>
            {children}
          </PageContextProvider>
        </ProjectScopeProvider>
      </QueryClientProvider>
    );
    try {
      const { result, rerender } = renderHook(() => useData<{ projectId: string }>('/v1/plugins/commit/scopes'), { wrapper });
      await waitFor(() => expect(result.current.data?.projectId).toBe('project-a'));
      activeProjectId = 'project-b';
      rerender();
      await waitFor(() => expect(result.current.data?.projectId).toBe('project-b'));
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/v1/projects/project-b/rest/plugins/commit/scopes',
        expect.objectContaining({
          method: 'GET',
          credentials: 'include',
          signal: expect.any(AbortSignal),
        }),
      );
    } finally {
      fetchMock.mockRestore();
      queryClient.clear();
    }
  });

  it('routes paginated plugin reads and event streams through the active project', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify([{ id: 'file-a' }]), { status: 200 }));
    const streamUrls: string[] = [];
    class EventSourceMock {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) { streamUrls.push(url); }
      addEventListener() {}
      close() {}
    }
    vi.stubGlobal('EventSource', EventSourceMock);
    try {
      const infinite = renderHook(() => useInfiniteData<Array<{ id: string }>>('/v1/plugins/commit/files', {
        getNextCursor: () => undefined,
      }), { wrapper: createWrapper('project-c') });
      await waitFor(() => expect(infinite.result.current.data).toEqual([{ id: 'file-a' }]));
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/v1/projects/project-c/rest/plugins/commit/files',
        expect.objectContaining({
          method: 'GET',
          credentials: 'include',
          signal: expect.any(AbortSignal),
        }),
      );

      const stream = renderHook(() => useSSE('/v1/plugins/commit/events'), { wrapper: createWrapper('project-c') });
      await waitFor(() => expect(streamUrls).toEqual(['/api/v1/projects/project-c/rest/plugins/commit/events']));
      stream.unmount();
      infinite.unmount();
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

// case: S-369.5
it('answers Activity requests in the selected project through the human gateway', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} })));
  try {
    document.cookie = 'kb_csrf=fixture-csrf; path=/';
    const { result } = renderHook(() => useMutateData('/v1/activity/activity.interaction.answer'), { wrapper: createWrapper('project-a') });
    await result.current.mutateAsync({ id: 'request', answer: 'decline' });
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-a/rest/activity/activity.interaction.answer', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ ['X-CSRF-Token']: 'fixture-csrf' }) }));
  } finally {
    document.cookie = 'kb_csrf=; Max-Age=0; path=/';
    fetchMock.mockRestore();
  }
});

describe('studioFetch', () => {
  it('attaches credentials and X-CSRF-Token on mutating methods and unwraps envelopes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, data: { saved: true } }), { status: 200 }),
    );
    try {
      document.cookie = 'kb_csrf=tok-primary; path=/';
      const readRes = await studioFetch<{ saved: boolean }>('/v1/projects/p1/triggers');
      expect(readRes).toEqual({ saved: true });
      const readHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(readHeaders['X-CSRF-Token']).toBeUndefined();
      expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe('include');

      await studioFetch('/v1/projects/p1/triggers', { method: 'POST', body: JSON.stringify({ a: 1 }) });
      const postHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
      expect(postHeaders['X-CSRF-Token']).toBe('tok-primary');
      expect(postHeaders['Content-Type']).toBe('application/json');

      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      document.cookie = 'csrf-token=tok-fallback; path=/';
      await studioFetch('/v1/projects/p1/triggers/t1', { method: 'DELETE' });
      const delHeaders = fetchMock.mock.calls[2]?.[1]?.headers as Record<string, string>;
      expect(delHeaders['X-CSRF-Token']).toBe('tok-fallback');
    } finally {
      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      document.cookie = 'csrf-token=; Max-Age=0; path=/';
      fetchMock.mockRestore();
    }
  });

  it('throws StudioApiError preserving status, code, and payload', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'Hash mismatch' } }),
        { status: 409 },
      ),
    );
    try {
      await expect(studioFetch('/v1/test', { method: 'PUT', rawEnvelope: true })).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 409,
        code: 'CONFLICT',
        message: 'Hash mismatch',
      });
      expect(StudioApiError).toBeDefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('rejects prefix-bypass, different-port, different-scheme, and protocol-relative origins before calling fetch', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const current = new URL(window.location.origin);
    const otherPort = current.port === '3061' ? '3062' : '3061';
    const otherProtocol = current.protocol === 'https:' ? 'http:' : 'https:';
    const untrustedUrls: Array<{ url: string; codes: string[] }> = [
      { url: `${window.location.origin}0/api/v1/steal`, codes: ['UNTRUSTED_ORIGIN'] },
      { url: `${window.location.origin}.attacker.example/api/v1/steal`, codes: ['UNTRUSTED_ORIGIN', 'INVALID_URL'] },
      {
        url: `${current.protocol}//${current.hostname}.attacker.example${current.port ? `:${current.port}` : ''}/api/v1/steal`,
        codes: ['UNTRUSTED_ORIGIN'],
      },
      { url: `${current.protocol}//${current.hostname}:${otherPort}/api/v1/steal`, codes: ['UNTRUSTED_ORIGIN'] },
      { url: `${otherProtocol}//${current.host}/api/v1/steal`, codes: ['UNTRUSTED_ORIGIN'] },
      { url: '//attacker.example/api/v1/steal', codes: ['UNTRUSTED_ORIGIN'] },
      { url: 'https://attacker.example/api/v1/steal', codes: ['UNTRUSTED_ORIGIN'] },
    ];
    try {
      document.cookie = 'kb_csrf=secret-csrf; path=/';
      for (const { url: badUrl, codes } of untrustedUrls) {
        let caught: unknown;
        try {
          await studioFetch(badUrl, { method: 'POST', body: JSON.stringify({ x: 1 }) });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(StudioApiError);
        expect(codes).toContain((caught as StudioApiError).code);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      fetchMock.mockRestore();
    }
  });

  it('attaches X-CSRF-Token on valid same-origin absolute URLs for mutating methods', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, data: { updated: true } }), { status: 200 }),
    );
    try {
      document.cookie = 'kb_csrf=same-origin-tok; path=/';
      const absoluteSameOrigin = `${window.location.origin}/api/v1/projects/p1/triggers`;
      const result = await studioFetch<{ updated: boolean }>(absoluteSameOrigin, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: true }),
      });
      expect(result).toEqual({ updated: true });
      const call = fetchMock.mock.calls[0];
      expect(call?.[0]).toBe(absoluteSameOrigin);
      expect(call?.[1]?.credentials).toBe('include');
      const headers = call?.[1]?.headers as Record<string, string>;
      expect(headers['X-CSRF-Token']).toBe('same-origin-tok');
    } finally {
      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      fetchMock.mockRestore();
    }
  });

  it('enforces redirect: error on outgoing fetch even when caller passes redirect: follow', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { ok: 1 } }), { status: 200 }),
    );
    try {
      document.cookie = 'kb_csrf=tok-no-redirect; path=/';
      await studioFetch('/v1/items', {
        method: 'POST',
        body: '{}',
        redirect: 'follow',
      });
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/v1/items',
        expect.objectContaining({ redirect: 'error' }),
      );
    } finally {
      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      fetchMock.mockRestore();
    }
  });

  it('rejects cross-origin redirects on responses and allows same-origin redirects', async () => {
    const crossOriginRedirect = new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    Object.defineProperty(crossOriginRedirect, 'redirected', { value: true });
    Object.defineProperty(crossOriginRedirect, 'url', { value: 'https://attacker.example/api/v1/steal' });

    const sameOriginRedirect = new Response(JSON.stringify({ ok: true, data: { ok: 1 } }), { status: 200 });
    Object.defineProperty(sameOriginRedirect, 'redirected', { value: true });
    Object.defineProperty(sameOriginRedirect, 'url', { value: `${window.location.origin}/api/v1/items/` });

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(crossOriginRedirect)
      .mockResolvedValueOnce(sameOriginRedirect);
    try {
      document.cookie = 'kb_csrf=tok-redirect; path=/';
      await expect(studioFetch('/v1/items', { method: 'POST', body: '{}' })).rejects.toMatchObject({
        name: 'StudioApiError',
        code: 'UNTRUSTED_REDIRECT',
      });
      await expect(studioFetch<{ ok: number }>('/v1/items')).resolves.toEqual({ ok: 1 });
    } finally {
      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      fetchMock.mockRestore();
    }
  });

  it('keeps relative requests same-origin with X-CSRF-Token when KB_API_BASE_URL is cross-origin, and omits X-CSRF-Token on explicit cross-origin requests', async () => {
    const configOwner = window as unknown as Record<string, unknown>;
    const previousConfig = configOwner['__KB_STUDIO_CONFIG__'];
    configOwner['__KB_STUDIO_CONFIG__'] = { KB_API_BASE_URL: 'https://api.studio.example' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, data: { done: true } }), { status: 200 }),
    );
    try {
      document.cookie = 'kb_csrf=host-only-csrf; path=/';
      await studioFetch('/v1/projects/p1/triggers', { method: 'POST', body: '{}' });
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        '/api/v1/projects/p1/triggers',
        expect.objectContaining({ credentials: 'include' }),
      );
      const sameOriginHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(sameOriginHeaders['X-CSRF-Token']).toBe('host-only-csrf');

      await studioFetch('/v1/projects/p1/triggers', {
        method: 'POST',
        body: '{}',
        baseUrl: 'https://api.studio.example',
      });
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        'https://api.studio.example/api/v1/projects/p1/triggers',
        expect.objectContaining({ credentials: 'include' }),
      );
      const crossOriginHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
      expect(crossOriginHeaders['X-CSRF-Token']).toBeUndefined();
    } finally {
      configOwner['__KB_STUDIO_CONFIG__'] = previousConfig;
      document.cookie = 'kb_csrf=; Max-Age=0; path=/';
      fetchMock.mockRestore();
    }
  });

  it('throws StudioApiError on malformed JSON or unexpected HTML on HTTP 200', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('{not-valid-json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      )
      .mockResolvedValueOnce(
        new Response('<html><body>SPA fallback</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      );
    try {
      await expect(studioFetch('/v1/broken-json')).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 200,
        code: 'INVALID_JSON',
      });
      await expect(studioFetch('/v1/html-fallback')).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 200,
        code: 'UNEXPECTED_CONTENT_TYPE',
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('propagates AbortError during response body reads instead of returning undefined', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    const abortedResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      redirected: false,
      url: `${window.location.origin}/api/v1/slow`,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: vi.fn().mockRejectedValue(abortError),
    } as unknown as Response;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(abortedResponse);
    try {
      await expect(studioFetch('/v1/slow')).rejects.toBe(abortError);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('returns undefined for bodyless success responses (204, 205, content-length: 0)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 205 }))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'Content-Length': '0' } }));
    try {
      await expect(studioFetch('/v1/no-content', { method: 'DELETE' })).resolves.toBeUndefined();
      await expect(studioFetch('/v1/reset-content', { method: 'POST' })).resolves.toBeUndefined();
      await expect(studioFetch('/v1/empty-200', { method: 'DELETE' })).resolves.toBeUndefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('throws EMPTY_RESPONSE on empty HTTP 200 by default and allows it when allowEmptyResponse is true', async () => {
    const makeEmpty200 = (body = '') =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeEmpty200(''))
      .mockResolvedValueOnce(makeEmpty200('   \n  '))
      .mockResolvedValueOnce(makeEmpty200(''));
    try {
      await expect(studioFetch('/v1/mutation', { method: 'POST', body: '{}' })).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 200,
        code: 'EMPTY_RESPONSE',
        message: 'Empty response body received from server',
      });
      await expect(studioFetch('/v1/mutation', { method: 'POST', body: '{}' })).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 200,
        code: 'EMPTY_RESPONSE',
      });
      await expect(
        studioFetch('/v1/mutation', { method: 'POST', body: '{}', allowEmptyResponse: true }),
      ).resolves.toBeUndefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('rejects { ok: false } on HTTP 200 with StudioApiError in studioFetch, useData, useInfiniteData, and fetchStudioPluginData', async () => {
    const makeFail200 = () =>
      new Response(
        JSON.stringify({ ok: false, error: { code: 'SOFT_FAIL', message: 'Request declined', hint: 'Retry later' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeFail200())
      .mockResolvedValueOnce(makeFail200())
      .mockResolvedValueOnce(makeFail200())
      .mockResolvedValueOnce(makeFail200());
    try {
      await expect(studioFetch('/v1/soft-fail')).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 200,
        code: 'SOFT_FAIL',
        message: 'Request declined',
        hint: 'Retry later',
      });

      const dataHook = renderHook(() => useData('/v1/soft-fail'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(dataHook.result.current.isError).toBe(true));
      expect(dataHook.result.current.error).toBeInstanceOf(StudioApiError);
      expect(dataHook.result.current.error).toMatchObject({
        status: 200,
        code: 'SOFT_FAIL',
        hint: 'Retry later',
      });

      const infHook = renderHook(
        () => useInfiniteData('/v1/soft-fail', { getNextCursor: () => undefined }),
        { wrapper: createWrapper('project-a') },
      );
      await waitFor(() => expect(infHook.result.current.isError).toBe(true));
      expect(infHook.result.current.error).toBeInstanceOf(StudioApiError);
      expect(infHook.result.current.error).toMatchObject({
        status: 200,
        code: 'SOFT_FAIL',
      });

      await expect(
        fetchStudioPluginData('project-a', '/v1/plugins/commit/status'),
      ).rejects.toMatchObject({
        name: 'StudioApiError',
        status: 200,
        code: 'SOFT_FAIL',
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('forwards TanStack Query AbortSignal in useData and useInfiniteData and explicit signal in fetchStudioPluginData', async () => {
    let seenDataSignal: AbortSignal | undefined;
    let seenInfSignal: AbortSignal | undefined;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/signal-data')) {
        seenDataSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      if (url.includes('/signal-inf')) {
        seenInfSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      return new Response(JSON.stringify({ ok: true, data: { ok: true } }), { status: 200 });
    });
    const controller = new AbortController();
    try {
      const dataHook = renderHook(() => useData('/v1/signal-data'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(seenDataSignal).toBeInstanceOf(AbortSignal));
      expect(seenDataSignal?.aborted).toBe(false);
      dataHook.unmount();
      expect(seenDataSignal?.aborted).toBe(true);

      const infHook = renderHook(
        () => useInfiniteData('/v1/signal-inf', { getNextCursor: () => undefined }),
        { wrapper: createWrapper('project-a') },
      );
      await waitFor(() => expect(seenInfSignal).toBeInstanceOf(AbortSignal));
      expect(seenInfSignal?.aborted).toBe(false);
      infHook.unmount();
      expect(seenInfSignal?.aborted).toBe(true);

      await fetchStudioPluginData('project-a', '/v1/plugins/commit/status', controller.signal);
      expect(fetchMock).toHaveBeenLastCalledWith(
        '/api/v1/projects/project-a/rest/plugins/commit/status',
        expect.objectContaining({ signal: controller.signal }),
      );
    } finally {
      fetchMock.mockRestore();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { PageContextProvider, type PageContext } from '../page-context';
import { ProjectScopeProvider } from '../project-scope-context';
import { useData, useMutateData } from '../use-data';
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
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-a/rest/plugins/commit/scopes', { credentials: 'include' });

      const globalRead = renderHook(() => useData('/v1/projects'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(globalRead.result.current.data).toEqual({ options: [] }));
      expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/projects', { credentials: 'include' });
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
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-b/rest/plugins/commit/scopes', { credentials: 'include' });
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
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-c/rest/plugins/commit/files');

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

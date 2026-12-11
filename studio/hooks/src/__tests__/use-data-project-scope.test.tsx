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
  it('routes plugin reads through the active project and keeps global reads unscoped', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ options: [] }), { status: 200 }));
    try {
      const { result } = renderHook(() => useData('/v1/plugins/commit/scopes'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(result.current.data).toEqual({ options: [] }));
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-a/rest/plugins/commit/scopes');

      const globalRead = renderHook(() => useData('/v1/projects'), { wrapper: createWrapper('project-a') });
      await waitFor(() => expect(globalRead.result.current.data).toEqual({ options: [] }));
      expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/projects');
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
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/project-b/rest/plugins/commit/scopes');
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

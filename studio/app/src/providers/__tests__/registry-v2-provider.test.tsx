/**
 * @vitest-environment jsdom
 *
 * Regression test for the Module Federation race in RegistryV2Provider.
 *
 * Bug: `initFederation()` ran in the provider's own `useEffect` (deps: [data]),
 * while `loading` flipped to `false` in the same render as soon as `data`
 * arrived. A child mounted in that same commit (e.g. PageContainer, gated on
 * `loading`) could call `loadRemote()` before `initFederation()` had a chance
 * to register the MF remotes/shared scope — React flushes passive effects
 * bottom-up (children before parents), so the child's mount effect can run
 * before the provider's effect in the very commit both are triggered by.
 * Symptom in the app: "TypeError: Cannot read properties of undefined
 * (reading 'useState')" when deep-linking into a plugin page.
 *
 * Fix: `loading` now also depends on a `federationReady` state flag that is
 * only set (via setState, forcing an additional commit) after
 * `initFederation()` has actually run — so any child gated on `loading`
 * mounts strictly after federation is initialized.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@kb-labs/studio-federation', () => ({
  initFederation: vi.fn(),
}));

import { initFederation } from '@kb-labs/studio-federation';
import { RegistryV2Provider, useRegistryV2 } from '../registry-v2-provider.js';

const REGISTRY_RESPONSE = {
  schema: 'kb.studio/2',
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  plugins: [
    { remoteName: 'workflowPlugin', remoteEntryUrl: '/plugins/@kb-labs/workflow/widgets/remoteEntry.js', pluginId: 'workflow', pages: [] },
  ],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Records, at the moment a child mounted in the same commit as `loading`
// flipping to false runs its own mount effect, how many times initFederation
// had already been called.
function renderWithChildGatedOnLoading() {
  const callCountsWhenChildEffectRuns: number[] = [];

  function Child() {
    React.useEffect(() => {
      callCountsWhenChildEffectRuns.push(vi.mocked(initFederation).mock.calls.length);
    }, []);
    return null;
  }

  function Consumer() {
    const { loading } = useRegistryV2();
    if (loading) { return null; }
    return <Child />;
  }

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  render(
    <QueryClientProvider client={queryClient}>
      <RegistryV2Provider apiBaseUrl="/api/v1" projectId="project-a">
        <Consumer />
      </RegistryV2Provider>
    </QueryClientProvider>,
  );

  return callCountsWhenChildEffectRuns;
}

describe('RegistryV2Provider — federation init race', () => {
  it('has already called initFederation() by the time a loading-gated child mounts', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: REGISTRY_RESPONSE }),
      }),
    ));

    const callCountsWhenChildEffectRuns = renderWithChildGatedOnLoading();

    await waitFor(() => expect(callCountsWhenChildEffectRuns.length).toBeGreaterThan(0));

    expect(vi.mocked(initFederation)).toHaveBeenCalledTimes(1);
    // The child's effect must observe initFederation() as already called —
    // not race ahead of it.
    expect(callCountsWhenChildEffectRuns[0]).toBe(1);
  });

  // case: S-120.16
  it('refetches the selected project registry when refresh is requested', async () => {
    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      json: async () => ({ data: REGISTRY_RESPONSE }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Consumer() {
      const { refreshRegistry } = useRegistryV2();
      return <button onClick={() => void refreshRegistry()}>Refresh</button>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <RegistryV2Provider apiBaseUrl="/api/v1" projectId="project-a">
          <Consumer />
        </RegistryV2Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/projects/project-a/rest/studio/registry',
      '/api/v1/projects/project-a/rest/studio/registry',
    ]);
  });

  // case: S-123.2
  it('switches the registry and cache together when the active project changes', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => ({ data: {
        ...REGISTRY_RESPONSE,
        plugins: url.includes('/project-a/') ? REGISTRY_RESPONSE.plugins : [],
      } }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Consumer() {
      const { registry, loading } = useRegistryV2();
      return <div>{loading ? 'Loading' : (registry.plugins[0]?.pluginId ?? 'No plugins')}</div>;
    }
    function Project({ id }: { id: string }) {
      return (
        <QueryClientProvider client={client}>
          <RegistryV2Provider apiBaseUrl="/api/v1" projectId={id}>
            <Consumer />
          </RegistryV2Provider>
        </QueryClientProvider>
      );
    }
    const view = render(<Project id="project-a" />);
    await screen.findByText('workflow');
    view.rerender(<Project id="project-b" />);
    expect(screen.queryByText('workflow')).toBeNull();
    await screen.findByText('No plugins');
    view.rerender(<Project id="project-a" />);
    await screen.findByText('workflow');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/projects/project-a/rest/studio/registry',
      '/api/v1/projects/project-b/rest/studio/registry',
    ]);
  });
});

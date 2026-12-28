/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UIMessage } from '@kb-labs/studio-ui-kit';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { MarketplaceUpdates } from '../components/marketplace-updates';

function renderUpdates() {
  localStorage.setItem('kb-studio-active-project', 'project-a');
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
  const sources = {
    projects: {
      listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]),
    },
    projectPlugins: {
      listPlugins: vi.fn().mockResolvedValue([]),
      installPlugin: vi.fn(),
      updatePlugin: vi.fn(),
    },
    marketplaceInventory: {
      listPlatformPlugins: vi.fn().mockResolvedValue([
        { id: '@kb-labs/agents', name: 'Agent System', version: '2.120.0', scope: 'platform' },
      ]),
      listPlatformAdapters: vi.fn().mockResolvedValue([]),
    },
    marketplaceRegistry: {
      listPackages: vi.fn().mockResolvedValue([
        {
          handle: 'kb-labs',
          name: 'Agent System',
          fullName: '@kb-labs/agents',
          identity: '@kb-labs/agents',
          primaryKind: 'plugin',
          version: '2.123.0',
        },
      ]),
      installPlugin: vi.fn(),
      installAdapter: vi.fn(),
    },
  } as unknown as DataSources;

  return {
    client,
    invalidateSpy,
    sources,
    ...render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <DataSourcesContext.Provider value={sources}>
            <AuthContext.Provider value={{
              status: 'authenticated',
              user: { userId: 'local-admin', email: 'local@kb-labs.local', tenantId: 'local' },
              permissions: new Set(['*']),
              login: vi.fn(),
              logout: vi.fn(),
            }}>
              <ProjectContextProvider>
                <MarketplaceUpdates returnTo="/marketplace?tab=updates" />
              </ProjectContextProvider>
            </AuthContext.Provider>
          </DataSourcesContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    ),
  };
}

describe('MarketplaceUpdates platform plugin feedback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // case: S-434.4
  it('shows immediate loading state, guards duplicate clicks, refreshes caches, and reports success', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(fetchPromise);
    const openSpy = vi.spyOn(UIMessage, 'open').mockImplementation(() => (() => {}) as ReturnType<typeof UIMessage.open>);

    const { invalidateSpy } = renderUpdates();

    const updateBtn = await screen.findByRole('button', { name: /Update to v2\.123\.0/i });
    fireEvent.click(updateBtn);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Updating…/i }).hasAttribute('disabled')).toBe(true);
    });
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
      key: 'marketplace:update:platform:@kb-labs/agents',
      type: 'loading',
      duration: 0,
    }));

    // Duplicate click while request is in flight must be ignored.
    fireEvent.click(screen.getByRole('button', { name: /Updating…/i }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
        key: 'marketplace:update:platform:@kb-labs/agents',
        type: 'success',
      }));
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['marketplace', 'registry', 'catalog', 'updates'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['studio-registry-v2'] });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Update to v2\.123\.0/i }).hasAttribute('disabled')).toBe(false);
    });
  });

  // case: S-434.4
  it('shows error toast and re-enables the button when platform plugin update fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
      JSON.stringify({ error: { message: 'Registry timeout' } }),
      { status: 502, headers: { 'content-type': 'application/json' } },
    ));
    const openSpy = vi.spyOn(UIMessage, 'open').mockImplementation(() => (() => {}) as ReturnType<typeof UIMessage.open>);

    renderUpdates();

    const updateBtn = await screen.findByRole('button', { name: /Update to v2\.123\.0/i });
    fireEvent.click(updateBtn);

    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
        key: 'marketplace:update:platform:@kb-labs/agents',
        type: 'error',
        content: 'Registry timeout',
      }));
    });
    expect(screen.getByRole('button', { name: /Update to v2\.123\.0/i }).hasAttribute('disabled')).toBe(false);
  });
});

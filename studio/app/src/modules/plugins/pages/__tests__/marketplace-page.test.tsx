/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { PluginsPage } from '../marketplace-page';
import { AvailablePluginsPage } from '../available-plugins-page';

describe('PluginsPage', () => {
  beforeEach(() => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  });

  // case: S-182.2
  it('shows the package ID alongside the display name in available plugins', async () => {
    const sources = {
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [{
            pluginId: '@kb-labs/commit',
            pluginRoot: '/plugins/commit',
            source: 'workspace',
            manifest: {
              id: '@kb-labs/commit',
              version: '0.1.0',
              display: { name: 'Commit Generator' },
            },
          }],
          apiBasePath: '/api/v1',
        }),
      },
    } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <DataSourcesContext.Provider value={sources}>
          <MemoryRouter initialEntries={['/marketplace/catalog']}>
            <Routes>
              <Route path="/marketplace/catalog" element={<AvailablePluginsPage />} />
            </Routes>
          </MemoryRouter>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Commit Generator')).toBeDefined();
    expect(await screen.findByText('@kb-labs/commit', { exact: true })).toBeDefined();
    expect(await screen.findByText('v0.1.0', { exact: true })).toBeDefined();
  });

  // case: S-182.8
  it('opens on installed plugins and sends package search to its separate route', async () => {
    const listPlugins = vi.fn().mockResolvedValue([]);
    const listPlatformAdapters = vi.fn().mockResolvedValue([{
      id: '@kb-labs/adapters-fs', version: '1.0.0', source: 'marketplace',
      primaryKind: 'adapter', provides: ['adapter'], enabled: true, scope: 'platform',
    }]);
    const sources = {
      projectPlugins: { listPlugins },
      marketplaceInventory: { listPlatformAdapters },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [], apiBasePath: '' }) },
    } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <DataSourcesContext.Provider value={sources}>
          <ProjectContextProvider>
            <MemoryRouter initialEntries={['/marketplace']}>
              <Routes>
                <Route path="/marketplace" element={<PluginsPage />} />
                <Route path="/marketplace/catalog" element={<AvailablePluginsPage />} />
              </Routes>
            </MemoryRouter>
          </ProjectContextProvider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole('heading', { name: 'Marketplace' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Plugins' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Adapters' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Browse available plugins' })).toBeDefined();
    expect(screen.queryByRole('tab')).toBeNull();
    await screen.findByText('No plugins installed');
    expect(await screen.findByText('@kb-labs/adapters-fs')).toBeDefined();
    expect(listPlatformAdapters).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Browse available plugins' }));
    expect(await screen.findByPlaceholderText('Search extensions...')).toBeDefined();
    expect(sources.plugins!.getPlugins).toHaveBeenCalledTimes(1);
  });
});

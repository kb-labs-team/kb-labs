/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { AuthContext } from '@/auth/auth-provider';
import { InstalledPackageDetailPage } from '../pages/installed-package-detail-page';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({ registry: { plugins: [] } }),
}));

describe('InstalledPackageDetailPage', () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  function stubMatchMedia() {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
  }

  // case: S-182.17
  it('opens a platform-scoped plugin detail page by merging project and platform inventories', async () => {
    stubMatchMedia();
    localStorage.setItem('kb-studio-active-project', 'project-a');
    const disablePlatformPackage = vi.fn().mockResolvedValue({ id: '@kb-labs/agents', enabled: false, scope: 'platform' });
    const uninstallPlatformPackage = vi.fn().mockResolvedValue(undefined);
    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([{
          id: '@kb-labs/agents',
          version: '1.3.0',
          source: 'marketplace',
          integrity: 'sha512-abcdef123456',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        }]),
        enablePlatformPackage: vi.fn(),
        disablePlatformPackage,
        uninstallPlatformPackage,
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [{
            pluginId: '@kb-labs/agents',
            pluginRoot: '/marketplace/agents',
            source: 'marketplace',
            manifest: {
              schema: 'kb.plugin/3',
              id: '@kb-labs/agents',
              version: '1.3.0',
              display: { name: 'Agent System', description: 'Autonomous agent workflows' },
            },
          }],
        }),
        getPluginReadme: vi.fn().mockResolvedValue('# Agent System\nReady.'),
        getPluginChangelog: vi.fn().mockResolvedValue(null),
        askAboutPlugin: vi.fn(),
      },
    } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{
          status: 'authenticated',
          user: { userId: 'owner', email: 'owner@example.com', tenantId: 'local' },
          permissions: new Set(['platform-settings:write']),
          login: async () => {},
          logout: async () => {},
        }}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace/installed/plugin/%40kb-labs%2Fagents']}>
                <Routes>
                  <Route path="/marketplace/installed/:kind/:packageId" element={<InstalledPackageDetailPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'Agent System' })).toBeDefined();
    expect(screen.queryByText('Package not found')).toBeNull();
    expect(screen.getByText('sha512-abcdef123456')).toBeDefined();

    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(disablePlatformPackage).toHaveBeenCalledWith('@kb-labs/agents'));

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Platform-wide removal')).toBeDefined();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm removal' }));
    await waitFor(() => expect(uninstallPlatformPackage).toHaveBeenCalledWith('@kb-labs/agents'));
  });

  // case: S-182.18
  it('renders rich adapter details, active slots, config metadata, and bound-slot removal warning', async () => {
    stubMatchMedia();
    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformPlugins: vi.fn().mockResolvedValue([]),
        listPlatformAdapters: vi.fn().mockResolvedValue([{
          id: 'openai-llm',
          version: '2.0.1',
          source: 'registry',
          primaryKind: 'adapter',
          provides: ['adapter'],
          enabled: true,
          scope: 'platform',
          displayName: 'OpenAI LLM',
          description: 'OpenAI chat and embeddings provider',
          author: 'KB Labs Team',
          license: 'KBPL-1.1',
          adapterMeta: {
            type: 'core',
            implements: ['ILLM', 'IEmbeddings'],
            capabilities: { streaming: true, batch: true },
            activeSlots: ['llm'],
            configHints: [
              { key: 'apiKey', env: 'OPENAI_API_KEY', required: true, secret: true, description: 'OpenAI API key' },
            ],
          },
        }]),
        enablePlatformPackage: vi.fn(),
        disablePlatformPackage: vi.fn(),
        uninstallPlatformPackage: vi.fn().mockResolvedValue(undefined),
      },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
    } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{
          status: 'authenticated',
          user: { userId: 'owner', email: 'owner@example.com', tenantId: 'local' },
          permissions: new Set(['platform-settings:write']),
          login: async () => {},
          logout: async () => {},
        }}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace/installed/adapter/openai-llm']}>
                <Routes>
                  <Route path="/marketplace/installed/:kind/:packageId" element={<InstalledPackageDetailPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'OpenAI LLM' })).toBeDefined();
    expect(screen.getAllByText('OpenAI chat and embeddings provider').length).toBeGreaterThan(0);
    expect(screen.getByText('ILLM')).toBeDefined();
    expect(screen.getByText('IEmbeddings')).toBeDefined();
    expect(screen.getByText('LLM')).toBeDefined();
    expect(screen.getByText('OPENAI_API_KEY')).toBeDefined();
    expect(screen.getByText('Secret')).toBeDefined();
    expect(screen.getByText('Required')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Bound to active platform slot')).toBeDefined();
    expect(within(dialog).getByText(/kb adapter unbind/)).toBeDefined();
  });
});

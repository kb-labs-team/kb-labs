/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { PluginsPage } from '../pages/marketplace-page';
import { MarketplaceInstalled } from '../components/marketplace-installed';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({ registry: { plugins: [] } }),
}));

function makeSources(overrides: Partial<DataSources> = {}): DataSources {
  return {
    projectPlugins: {
      listPlugins: vi.fn().mockResolvedValue([]),
      installPlugin: vi.fn(),
      updatePlugin: vi.fn(),
      enablePlugin: vi.fn(),
      disablePlugin: vi.fn(),
      uninstallPlugin: vi.fn(),
    },
    marketplaceInventory: {
      listPlatformAdapters: vi.fn().mockResolvedValue([]),
      listPlatformPlugins: vi.fn().mockResolvedValue([
        {
          id: '@kb-labs/agents',
          version: '2.121.0',
          source: 'marketplace',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        },
      ]),
    },
    plugins: {
      getPlugins: vi.fn().mockResolvedValue({
        manifests: [
          {
            pluginId: '@kb-labs/commit',
            manifest: {
              id: '@kb-labs/commit',
              version: '2.121.0',
              display: { name: 'Commit Generator', description: 'Generate commits' },
            },
          },
        ],
      }),
    },
    marketplaceRegistry: {
      getStatus: vi.fn().mockResolvedValue({ configured: false, trustedInstallAvailable: false }),
      listPackages: vi.fn().mockResolvedValue([]),
    },
    ...overrides,
  } as unknown as DataSources;
}

describe('Marketplace wildcard permissions and partial inventory errors', () => {
  // case: S-431.2
  it('enables Discover Install buttons and header Install action for wildcard (*) owners', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={makeSources()}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'local-admin', email: 'local@kb-labs.local', tenantId: 'local' },
            permissions: new Set(['*']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace?tab=discover']}>
                <PluginsPage />
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    const installBtn = await screen.findByRole('button', { name: 'Install Commit Generator' });
    expect(installBtn.hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: /Install by package spec|Install…/i })).toBeDefined();
  });

  // case: S-431.6
  it('surfaces an explicit partial-failure warning with Retry when project inventory fails while platform inventory succeeds', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const sources = makeSources({
      projectPlugins: {
        listPlugins: vi.fn().mockRejectedValue(new Error('project inventory boom')),
      } as unknown as DataSources['projectPlugins'],
    });

    render(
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
              <MemoryRouter>
                <MarketplaceInstalled query="" kind="plugin" returnTo="/marketplace" />
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/plugins unavailable|could not be loaded|failed to load/i)).toBeDefined();
    expect(screen.getByRole('button', { name: /Retry/i })).toBeDefined();
  });
});

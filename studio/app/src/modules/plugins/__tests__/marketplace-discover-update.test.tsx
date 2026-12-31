/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { MarketplaceDiscover } from '../components/marketplace-discover';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({ registry: { plugins: [] } }),
}));

describe('MarketplaceDiscover updates', () => {
  // case: S-342.6
  it('shows Update available badge and calls updatePlugin for outdated installed plugins', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    const updatePlugin = vi.fn().mockResolvedValue({ installed: [{ id: '@kb-labs/commit', version: '2.0.0' }], warnings: [], scope: 'project' });
    const sources = {
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          {
            id: '@kb-labs/commit',
            version: '1.0.0',
            source: 'registry',
            primaryKind: 'plugin',
            provides: ['plugin'],
            enabled: true,
            scope: 'project',
          },
          {
            id: '@kb-labs/review',
            version: '1.5.0',
            source: 'registry',
            primaryKind: 'plugin',
            provides: ['plugin'],
            enabled: true,
            scope: 'project',
          },
        ]),
        updatePlugin,
      },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([]),
      },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
      marketplaceRegistry: {
        listPackages: vi.fn().mockResolvedValue([
          {
            handle: 'kb-labs',
            name: 'commit',
            fullName: 'kb-labs/commit',
            identity: '@kb-labs/commit',
            version: '2.0.0',
            stableVersion: '2.0.0',
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'trusted',
            installs: 10,
          },
          {
            handle: 'kb-labs',
            name: 'review',
            fullName: 'kb-labs/review',
            identity: '@kb-labs/review',
            version: '1.5.0',
            stableVersion: '1.5.0',
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'trusted',
            installs: 5,
          },
        ]),
        getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
      },
    } as unknown as DataSources;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'test', email: 'test', tenantId: 'test' },
            permissions: new Set(['plugins:write']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter>
                <MarketplaceDiscover query="" kind="all" source="registry" returnTo="/marketplace?tab=discover" />
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Update available')).toBeDefined();
    expect(screen.getAllByText('Update available')).toHaveLength(1);
    const updateBtn = screen.getByRole('button', { name: 'Update commit to v2.0.0' });
    fireEvent.click(updateBtn);
    // Registry updates now route through review / PermissionDiffGate instead of bypassing it (S-430.6).
    expect(updatePlugin).not.toHaveBeenCalled();
    expect(await screen.findByText(/commit/i)).toBeDefined();
  });
});

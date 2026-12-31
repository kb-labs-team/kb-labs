/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources, PluginManifestEntry } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { MarketplaceDiscover } from '../components/marketplace-discover';
import { PackageDetailPage } from '../pages/package-detail-page';
import { evaluatePlatformCompatibility, satisfiesSemverRange } from '../model/marketplace-catalog';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({
    registry: {
      plugins: [
        {
          pluginId: '@kb-labs/agents',
          pages: [{ id: 'agents-home', title: 'Agents', route: '/p/agents' }],
          menus: [],
        },
      ],
    },
  }),
}));

describe('platform compatibility evaluation', () => {
  it('evaluates SemVer ranges silently when satisfied and flags mismatches', () => {
    expect(satisfiesSemverRange('2.124.0', '>=2.0.0')).toBe(true);
    expect(satisfiesSemverRange('2.124.0', '^2.100.0')).toBe(true);
    expect(satisfiesSemverRange('2.124.0', '~2.124.0')).toBe(true);
    expect(satisfiesSemverRange('2.124.0', '>=2.0.0 <3.0.0')).toBe(true);
    expect(satisfiesSemverRange('2.124.0', '>=1.0.0 || >=2.124.0')).toBe(true);
    expect(satisfiesSemverRange('2.124.0', '>=3.0.0')).toBe(false);
    expect(satisfiesSemverRange('2.124.0', '^1.0.0')).toBe(false);
    expect(satisfiesSemverRange('2.124.0', 'invalid-range')).toBeNull();
  });

  // case: S-432.3
  it('stays silent when compatibility is undeclared, unknown, or satisfied, and warns when incompatible', () => {
    expect(evaluatePlatformCompatibility(undefined, '2.124.0')).toBeNull();
    expect(evaluatePlatformCompatibility({ platformRange: '>=3.0.0' }, undefined)).toBeNull();
    expect(evaluatePlatformCompatibility({ platformRange: '>=2.0.0' }, '2.124.0')).toBeNull();
    expect(evaluatePlatformCompatibility({ platformRange: '>=3.0.0' }, '2.124.0')).toEqual({
      requiredRange: '>=3.0.0',
      currentVersion: '2.124.0',
    });
    expect(evaluatePlatformCompatibility({ compatible: false, reason: 'Breaking SDK change' }, '2.124.0')).toEqual({
      currentVersion: '2.124.0',
      reason: 'Breaking SDK change',
    });
  });
});

describe('MarketplaceDiscover card affordance and compatibility warnings', () => {
  // case: S-432.3
  it('removes redundant Manage buttons, keeps Open for Studio plugins, and warns only on incompatible packages', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');

    const manifests: PluginManifestEntry[] = [
      {
        pluginId: '@kb-labs/agents',
        manifest: {
          schema: 'kb.plugin/3',
          id: '@kb-labs/agents',
          version: '2.124.0',
          display: { name: 'Agent System', description: 'Autonomous agents' },
          studio: {
            version: 2,
            remoteName: 'agentsPlugin',
            pages: [{ id: 'agents-home', title: 'Agents', route: '/p/agents', entry: './AgentsPage' }],
          },
          cli: { commands: [{ path: 'agents:run', describe: 'Run agents', handler: './dist/cli.js' }] },
        },
        pluginRoot: '/plugins/agents',
        source: 'gateway',
      },
      {
        pluginId: '@kb-labs/commit',
        manifest: {
          schema: 'kb.plugin/3',
          id: '@kb-labs/commit',
          version: '1.0.0',
          display: { name: 'Commit Generator', description: 'CLI commit helper' },
          cli: { commands: [{ path: 'commit', describe: 'Generate commit', handler: './dist/cli.js' }] },
        },
        pluginRoot: '/plugins/commit',
        source: 'gateway',
      },
      {
        pluginId: '@kb-labs/compatible-pkg',
        manifest: {
          schema: 'kb.plugin/3',
          id: '@kb-labs/compatible-pkg',
          version: '1.0.0',
          display: { name: 'Compatible Tool', description: 'Works on current platform' },
          compatibility: { platformRange: '>=2.0.0' },
        },
        pluginRoot: '/plugins/compatible',
        source: 'gateway',
      },
      {
        pluginId: '@kb-labs/future-pkg',
        manifest: {
          schema: 'kb.plugin/3',
          id: '@kb-labs/future-pkg',
          version: '3.0.0',
          display: { name: 'Future Tool', description: 'Needs next platform major' },
          compatibility: { platformRange: '>=3.0.0' },
        },
        pluginRoot: '/plugins/future',
        source: 'gateway',
      },
    ];

    const sources = {
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests }) },
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          {
            id: '@kb-labs/agents',
            version: '2.124.0',
            source: 'gateway',
            primaryKind: 'plugin',
            enabled: true,
            scope: 'platform',
          },
          {
            id: '@kb-labs/commit',
            version: '1.0.0',
            source: 'gateway',
            primaryKind: 'plugin',
            enabled: true,
            scope: 'platform',
          },
        ]),
      },
      marketplaceInventory: {
        listPlatformPlugins: vi.fn().mockResolvedValue([
          {
            id: '@kb-labs/agents',
            version: '2.124.0',
            source: 'gateway',
            primaryKind: 'plugin',
            enabled: true,
            scope: 'platform',
          },
          {
            id: '@kb-labs/commit',
            version: '1.0.0',
            source: 'gateway',
            primaryKind: 'plugin',
            enabled: true,
            scope: 'platform',
          },
        ]),
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
      },
      marketplaceRegistry: {
        getStatus: vi.fn().mockResolvedValue({
          configured: false,
          trustedInstallAvailable: false,
          platformVersion: '2.124.0',
        }),
        listPackages: vi.fn().mockResolvedValue([]),
      },
    } as unknown as DataSources;

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local' },
            permissions: new Set(['plugins:write', 'platform-settings:write']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter>
                <MarketplaceDiscover query="" kind="plugin" source="all" returnTo="/marketplace?tab=discover&kind=plugin" />
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    const agentsLink = await screen.findByRole('link', { name: 'Agent System' });
    const agentsCard = agentsLink.closest('article')!;
    expect(within(agentsCard).getByRole('button', { name: 'Open' })).toBeDefined();
    expect(within(agentsCard).getByText('Studio · CLI')).toBeDefined();
    expect(within(agentsCard).queryByText(/Requires platform/i)).toBeNull();

    const commitLink = screen.getByRole('link', { name: 'Commit Generator' });
    const commitCard = commitLink.closest('article')!;
    expect(within(commitCard).queryByRole('button', { name: 'Manage' })).toBeNull();
    expect(within(commitCard).getByText('Installed · Platform')).toBeDefined();
    expect(within(commitCard).getByText('CLI')).toBeDefined();

    const compatLink = screen.getByRole('link', { name: 'Compatible Tool' });
    const compatCard = compatLink.closest('article')!;
    expect(within(compatCard).queryByText(/Requires platform/i)).toBeNull();
    expect(within(compatCard).getByRole('button', { name: 'Install Compatible Tool' }).hasAttribute('disabled')).toBe(false);

    const futureLink = screen.getByRole('link', { name: 'Future Tool' });
    const futureCard = futureLink.closest('article')!;
    expect(futureLink.getAttribute('href')).toContain('/marketplace/package/@kb-labs/future-pkg');
    expect(within(futureCard).getByText('Requires platform >=3.0.0')).toBeDefined();
    expect(within(futureCard).getByRole('button', { name: 'Install Future Tool' }).hasAttribute('disabled')).toBe(true);
  });

  // case: S-432.3
  it('enforces compatibility warnings and disables Install on the routed PackageDetailPage', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    const sources = {
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformPlugins: vi.fn().mockResolvedValue([]),
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
      },
      marketplaceRegistry: {
        getStatus: vi.fn().mockResolvedValue({
          configured: true,
          trustedInstallAvailable: true,
          platformVersion: '2.124.0',
        }),
        getPackage: vi.fn().mockResolvedValue({
          name: '@kb-labs/future-pkg',
          authorHandle: 'kb-labs',
          primaryKind: 'plugin',
          meta: {
            name: 'Future Tool',
            identity: '@kb-labs/future-pkg',
            version: '3.0.0',
            description: 'Needs next platform major',
            compatibility: {
              platformRange: '>=3.0.0',
              reason: 'Requires Platform 3.x API',
            },
          },
          versions: [{ version: '3.0.0', publishedAt: '2026-12-01T00:00:00Z', integrity: 'sha256-future' }],
        }),
      },
    } as unknown as DataSources;

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local' },
            permissions: new Set(['plugins:write', 'platform-settings:write']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace/registry/kb-labs/%40kb-labs%2Ffuture-pkg']}>
                <Routes>
                  <Route path="/marketplace/registry/:handle/:name" element={<PackageDetailPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Requires platform >=3.0.0')).toBeDefined();
    expect(screen.getByText('Requires Platform 3.x API')).toBeDefined();
    const installButton = screen.getByRole('button', { name: 'Install' });
    expect(installButton.hasAttribute('disabled')).toBe(true);
  });
});

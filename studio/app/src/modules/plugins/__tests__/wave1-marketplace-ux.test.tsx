/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { ShellBackProvider } from '@kb-labs/studio-hooks';
import { MarketplaceInstalled } from '../components/marketplace-installed';
import { MarketplaceDiscover } from '../components/marketplace-discover';
import { MarketplaceRemovalDialog } from '../components/marketplace-removal-dialog';
import { PackageDetailPage } from '../pages/package-detail-page';
import { packageDetailPath, resolvePackageIdentityFromParams } from '../model/marketplace-catalog';
import { permissionLabels } from '../model/marketplace-permissions';
import { resolveEffectivePluginSettingsMeta, resolvePluginSettingsTarget } from '../utils/plugin-settings-navigation';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({
    registry: {
      plugins: [
        {
          pluginId: '@kb-labs/agents',
          displayName: 'Agent System',
          pages: [{ id: 'agent', title: 'Agent', route: '/p/agent' }],
          menus: [],
        },
      ],
    },
  }),
}));

function makeSources(overrides: Partial<DataSources> = {}): DataSources {
  return {
    projects: {
      listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]),
    },
    projectPlugins: {
      listPlugins: vi.fn().mockResolvedValue([
        {
          id: '@kb-labs/agents',
          version: '2.121.0',
          source: 'marketplace',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'project',
        },
      ]),
      enablePlugin: vi.fn(),
      disablePlugin: vi.fn(),
      installPlugin: vi.fn(),
      uninstallPlugin: vi.fn(),
      updatePlugin: vi.fn(),
    },
    marketplaceInventory: {
      listPlatformPlugins: vi.fn().mockResolvedValue([
        {
          id: '@kb-labs/agents',
          version: '2.120.0',
          source: 'marketplace',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        },
        {
          id: '@kb-labs/commit',
          version: '2.121.0',
          source: 'marketplace',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        },
      ]),
      listPlatformAdapters: vi.fn().mockResolvedValue([
        {
          id: 'analytics-sqlite',
          version: '2.121.0',
          source: 'marketplace',
          primaryKind: 'adapter',
          provides: ['adapter'],
          enabled: true,
          scope: 'platform',
          adapterMeta: { activeSlots: ['analytics'] },
        },
      ]),
      enablePlatformPackage: vi.fn(),
      disablePlatformPackage: vi.fn(),
      uninstallPlatformPackage: vi.fn(),
    },
    plugins: {
      getPlugins: vi.fn().mockResolvedValue({
        manifests: [
          {
            pluginId: '@kb-labs/agents',
            pluginRoot: '/opt/agents',
            manifest: {
              schema: 'kb.plugin/3',
              id: '@kb-labs/agents',
              version: '2.122.0',
              display: { name: 'Agent System', description: 'Autonomous agents' },
              cli: { commands: [{ path: 'agent run', describe: 'Run agent' }] },
            },
          },
          {
            pluginId: '@kb-labs/viewer',
            pluginRoot: '/opt/viewer',
            manifest: {
              schema: 'kb.plugin/3',
              id: '@kb-labs/viewer',
              version: '2.121.0',
              display: { name: 'Docs & architecture', description: 'Internal viewer' },
            },
          },
        ],
      }),
      getPluginReadme: vi.fn().mockResolvedValue('# Agent System\nHello world'),
      getPluginChangelog: vi.fn().mockRejectedValue(new Error('404')),
    },
    marketplaceRegistry: {
      getStatus: vi.fn().mockResolvedValue({ configured: false, trustedInstallAvailable: false }),
      listPackages: vi.fn().mockResolvedValue([]),
      getPackage: vi.fn(),
    },
    ...overrides,
  } as unknown as DataSources;
}

function renderWithCtx(ui: React.ReactNode, initialEntries: string[], permissions: string[] = ['*'], sources = makeSources()) {
  localStorage.setItem('kb-studio-active-project', 'project-a');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DataSourcesContext.Provider value={sources}>
        <AuthContext.Provider value={{
          status: 'authenticated',
          user: { userId: 'u-1', email: 'admin@example.com', tenantId: 'local' },
          permissions: new Set(permissions),
          login: vi.fn(),
          logout: vi.fn(),
        }}>
          <ProjectContextProvider>
            <MemoryRouter initialEntries={initialEntries}>
              <ShellBackProvider>{ui}</ShellBackProvider>
            </MemoryRouter>
          </ProjectContextProvider>
        </AuthContext.Provider>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
}

describe('Wave 1 Marketplace UX consolidation', () => {
  // case: S-432.4
  it('builds and parses canonical scoped @scope/name URLs cleanly', () => {
    expect(packageDetailPath('@kb-labs/agents')).toBe('/marketplace/package/@kb-labs/agents');
    expect(resolvePackageIdentityFromParams({ scope: '@kb-labs', name: 'agents' })).toBe('@kb-labs/agents');
    expect(resolvePackageIdentityFromParams({ packageId: '%40kb-labs%2Fcommit' })).toBe('@kb-labs/commit');
  });

  // case: S-432.2
  it('renders three explicit Installed sections and marks project pins overriding platform plugins', async () => {
    renderWithCtx(
      <MarketplaceInstalled query="" kind="all" returnTo="/marketplace" />,
      ['/marketplace'],
    );
    expect(await screen.findByText('Overrides platform')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Project plugins' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Platform plugins' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Platform adapters' })).toBeDefined();
    expect(await screen.findByText('Analytics SQLite')).toBeDefined();
  });

  // case: S-432.3
  it('excludes dev-only @kb-labs/viewer from Discover and keeps Open clickable alongside Update', async () => {
    renderWithCtx(
      <MarketplaceDiscover query="" kind="all" source="all" returnTo="/marketplace?tab=discover" />,
      ['/marketplace?tab=discover'],
    );
    expect(await screen.findByRole('link', { name: 'Agent System' })).toBeDefined();
    expect(screen.queryByRole('link', { name: 'Docs & architecture' })).toBeNull();
    expect(screen.getByRole('button', { name: /Update Agent System/i })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Open' })).toBeDefined();
  });

  // case: S-432.4
  it('resolves canonical /marketplace/package/@scope/name to unified PackageDetailPage with CLI snippet', async () => {
    renderWithCtx(
      <Routes>
        <Route path="/marketplace/package/:scope/:name" element={<PackageDetailPage />} />
      </Routes>,
      ['/marketplace/package/@kb-labs/agents'],
    );
    expect(await screen.findByRole('heading', { name: 'Agent System' })).toBeDefined();
    expect(screen.getByText('kb marketplace remove @kb-labs/agents')).toBeDefined();
  });

  // case: S-432.5
  it('blocks removal of bound platform adapters and offers Open Adapter Slots button for platform readers', async () => {
    renderWithCtx(
      <MarketplaceRemovalDialog
        request={{
          identity: 'analytics-sqlite',
          name: 'Analytics SQLite',
          kind: 'adapter',
          scope: 'platform',
          activeSlots: ['analytics'],
        }}
        onClose={vi.fn()}
      />,
      ['/marketplace'],
    );
    expect(await screen.findByText(/Open Adapter Slots/i)).toBeDefined();
    const confirmBtn = screen.getByRole('button', { name: 'Confirm removal' });
    expect(confirmBtn.hasAttribute('disabled')).toBe(true);
  });

  // case: S-432.2
  it('does not expose a broken /marketplace/settings fallback for custom-page plugins without a schema', () => {
    const meta = resolveEffectivePluginSettingsMeta({
      pluginId: '@kb-labs/agents',
      registryPlugins: [],
      manifestSettings: { customPageId: 'agents-settings', hasSchema: false },
    });
    expect(meta).toBeUndefined();
    expect(resolvePluginSettingsTarget('@kb-labs/agents', {
      mode: 'custom',
      pageId: 'agents-settings',
      canEditProject: true,
      canEditUser: false,
    }, [])).toBeUndefined();
  });

  // case: S-432.4
  it('preserves already-formatted permission strings without prepending a colon prefix', () => {
    expect(permissionLabels(['fs.read: .kb/**', 'platform.llm'])).toEqual(['fs.read: .kb/**', 'platform.llm']);
  });
});

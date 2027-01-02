/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { DataSources, PluginManifestEntry } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { MarketplaceDiscover } from '../components/marketplace-discover';
import { MarketplaceInstalled } from '../components/marketplace-installed';
import { installedPluginCatalogItems } from '../model/marketplace-catalog';
import {
  countPendingTrustPackages,
  evaluatePackageTrustState,
  type TrustCapableEntry,
  type TrustStoreData,
} from '../model/marketplace-trust';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({
    registry: {
      plugins: [
        {
          pluginId: '@kb-labs/agents',
          pages: [{ id: 'agents-home', title: 'Agents', route: '/p/agents' }],
          menus: [],
        },
        {
          pluginId: '@kb-labs/clickup',
          pages: [{ id: 'clickup-home', title: 'ClickUp', route: '/p/clickup' }],
          menus: [],
        },
      ],
    },
  }),
}));

// Canonical SHA-256 hex digest of `[]` (no permissions) matching core-platform's computePermissionsFingerprint.
const EMPTY_PERMS_FP = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

const BASE_TRUST_STORE: TrustStoreData = {
  schema: 'kb.marketplace-trust/1',
  topology: 'local',
  grants: [
    {
      id: '@kb-labs/agents',
      kind: 'plugin',
      scope: 'platform',
      mode: 'live-dev-path',
      version: '2.124.0',
      resolvedPath: '/repo/plugins/agents',
      source: 'local',
      permissionsFingerprint: EMPTY_PERMS_FP,
      grantedAt: '2026-12-30T20:00:00.000Z',
      grantedBy: 'local-admin',
    },
  ],
};

function makeEntry(overrides: Partial<TrustCapableEntry> = {}): TrustCapableEntry {
  return {
    id: '@kb-labs/clickup',
    version: '2.121.0',
    source: 'local',
    primaryKind: 'plugin',
    enabled: true,
    scope: 'platform',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('evaluatePackageTrustState', () => {
  // case: S-433.3
  it('handles non-local trusted, local granted, local ungranted, drift, and missing trust store safely', () => {
    expect(evaluatePackageTrustState({
      entry: makeEntry({ id: '@kb-labs/ext', source: 'registry' }),
      kind: 'plugin',
      scope: 'platform',
      trustStore: BASE_TRUST_STORE,
    })).toEqual({
      requiresGate: false,
      tier: 'trusted-local',
      needsTrust: false,
      isLinked: false,
    });

    expect(evaluatePackageTrustState({
      entry: makeEntry({ id: '@kb-labs/agents', link: './plugins/agents', version: '2.124.0' }),
      kind: 'plugin',
      scope: 'platform',
      version: '2.124.0',
      trustStore: BASE_TRUST_STORE,
    }).needsTrust).toBe(false);

    expect(evaluatePackageTrustState({
      entry: makeEntry({ id: '@kb-labs/clickup', link: './plugins/clickup' }),
      kind: 'plugin',
      scope: 'platform',
      trustStore: BASE_TRUST_STORE,
    }).needsTrust).toBe(true);

    const drifted = evaluatePackageTrustState({
      entry: makeEntry({ id: '@kb-labs/agents', link: './other/agents', version: '2.124.0' }),
      kind: 'plugin',
      scope: 'platform',
      version: '2.124.0',
      trustStore: BASE_TRUST_STORE,
    });
    expect(drifted.needsTrust).toBe(true);
    expect(drifted.driftReason).toBe('source');

    expect(evaluatePackageTrustState({
      entry: makeEntry({ id: '@kb-labs/clickup', link: './plugins/clickup' }),
      kind: 'plugin',
      scope: 'platform',
      trustStore: undefined,
    }).needsTrust).toBe(false);
  });
});

function renderWithMarketplace(ui: React.ReactElement, trustStore: TrustStoreData) {
  localStorage.setItem('kb-studio-active-project', 'project-a');
  const manifests: PluginManifestEntry[] = [
    {
      pluginId: '@kb-labs/agents',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/agents',
        version: '2.124.0',
        display: { name: 'Agent System', description: 'Granted agents' },
        studio: {
          version: 2,
          remoteName: 'agentsPlugin',
          pages: [{ id: 'agents-home', title: 'Agents', route: '/p/agents', entry: './AgentsPage' }],
        },
      },
      pluginRoot: '/plugins/agents',
      source: 'gateway',
    },
    {
      pluginId: '@kb-labs/clickup',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/clickup',
        version: '2.121.0',
        display: { name: 'ClickUp', description: 'Paused until trusted' },
        studio: {
          version: 2,
          remoteName: 'clickupPlugin',
          pages: [{ id: 'clickup-home', title: 'ClickUp', route: '/p/clickup', entry: './ClickUpPage' }],
        },
      },
      pluginRoot: '/plugins/clickup',
      source: 'gateway',
    },
  ];
  const platformPlugins = [
    makeEntry({ id: '@kb-labs/agents', version: '2.124.0', link: './plugins/agents' }),
    makeEntry({ id: '@kb-labs/clickup', version: '2.121.0', link: './plugins/clickup' }),
  ];

  const sources = {
    plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests }) },
    projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
    marketplaceInventory: {
      listPlatformPlugins: vi.fn().mockResolvedValue(platformPlugins),
      listPlatformAdapters: vi.fn().mockResolvedValue([]),
    },
    marketplaceRegistry: {
      getStatus: vi.fn().mockResolvedValue({ configured: false, trustedInstallAvailable: false }),
      listPackages: vi.fn().mockResolvedValue([]),
    },
  } as unknown as DataSources;

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['marketplace', 'trust'], trustStore);

  return render(
    <QueryClientProvider client={client}>
      <DataSourcesContext.Provider value={sources}>
        <AuthContext.Provider value={{
          status: 'authenticated',
          user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local' },
          permissions: new Set(['plugins:write', 'platform-settings:write', 'marketplace:trust']),
          login: vi.fn(),
          logout: vi.fn(),
        }}>
          <ProjectContextProvider>
            <MemoryRouter>{ui}</MemoryRouter>
          </ProjectContextProvider>
        </AuthContext.Provider>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
}

describe('Marketplace trust visibility', () => {
  // case: S-433.3
  it('shows Trust required and hides Open for ungranted local plugins in Discover', async () => {
    renderWithMarketplace(
      <MarketplaceDiscover query="" kind="plugin" source="gateway" returnTo="/marketplace?tab=discover" />,
      BASE_TRUST_STORE,
    );

    const agentsLink = await screen.findByRole('link', { name: 'Agent System' });
    const agentsCard = agentsLink.closest('article')!;
    expect(within(agentsCard).getByText('Installed · Platform')).toBeDefined();
    expect(within(agentsCard).getByRole('button', { name: 'Open' })).toBeDefined();

    const clickupLink = screen.getByRole('link', { name: 'ClickUp' });
    const clickupCard = clickupLink.closest('article')!;
    expect(within(clickupCard).getByText('Trust required')).toBeDefined();
    expect(within(clickupCard).queryByRole('button', { name: 'Open' })).toBeNull();
  });

  // case: S-433.3
  it('shows summary bar with filter toggle and Trust required badge in Installed', async () => {
    renderWithMarketplace(
      <MarketplaceInstalled query="" kind="plugin" returnTo="/marketplace" />,
      BASE_TRUST_STORE,
    );

    expect(await screen.findByText('1 package paused — trust required')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Agent System' })).toBeDefined();
    const clickupRow = screen.getByRole('link', { name: 'ClickUp' }).closest('article')!;
    expect(within(clickupRow).getByText('Trust required')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Show only these' }));
    expect(screen.queryByRole('link', { name: 'Agent System' })).toBeNull();
    expect(screen.getByRole('link', { name: 'ClickUp' })).toBeDefined();
  });

  // case: S-433.3, S-433.5
  it('flags permission drift in countPendingTrustPackages and never hides MCP servers behind onlyNeedsTrust', async () => {
    const countWithDrift = countPendingTrustPackages({
      projectPlugins: [],
      platformPlugins: [makeEntry({ id: '@kb-labs/agents', version: '2.124.0', link: './plugins/agents' })],
      platformAdapters: [],
      projectId: 'project-a',
      trustStore: BASE_TRUST_STORE,
      permissionFingerprints: { '@kb-labs/agents': 'expanded-perms-fingerprint' },
      manifestIds: new Set(['@kb-labs/agents']),
    });
    expect(countWithDrift).toBe(1);

    const view = renderWithMarketplace(
      <MarketplaceInstalled query="" kind="plugin" returnTo="/marketplace" />,
      BASE_TRUST_STORE,
    );
    expect(await screen.findByText('1 package paused — trust required')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Show only these' }));

    // Switching to MCP servers must not trap the user on an empty screen.
    view.rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DataSourcesContext.Provider value={{
          plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
          projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
          marketplaceInventory: {
            listPlatformPlugins: vi.fn().mockResolvedValue([]),
            listPlatformAdapters: vi.fn().mockResolvedValue([]),
          },
          platform: {
            listMcpServers: vi.fn().mockResolvedValue({ servers: [], effectiveServers: [] }),
          },
        } as unknown as DataSources}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local' },
            permissions: new Set(['plugins:write', 'platform-settings:write', 'marketplace:trust']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter>
                <MarketplaceInstalled query="" kind="mcp-server" returnTo="/marketplace?kind=mcp-server" />
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('heading', { name: 'MCP servers' })).toBeDefined();
  });

  it('includes local/project installed plugins absent from gateway and registry manifests in Discover', async () => {
    const items = installedPluginCatalogItems(
      [
        makeEntry({ id: '@acme/local-tool', displayName: 'Local Tool', scope: 'project' }),
        makeEntry({ id: '@kb-labs/agents', displayName: 'Agents', scope: 'platform' }),
        makeEntry({ id: '@kb-labs/viewer', displayName: 'Viewer', scope: 'platform' }),
      ],
      new Set(['@kb-labs/agents']),
    );
    expect(items.map((item) => item.identity)).toEqual(['@acme/local-tool']);

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DataSourcesContext.Provider value={{
          plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
          marketplaceRegistry: {
            getStatus: vi.fn().mockResolvedValue({ configured: false }),
            listPackages: vi.fn().mockResolvedValue([]),
          },
          projectPlugins: {
            listPlugins: vi.fn().mockResolvedValue([
              makeEntry({ id: '@acme/local-tool', displayName: 'Local Tool', scope: 'project' }),
            ]),
          },
          marketplaceInventory: {
            listPlatformPlugins: vi.fn().mockResolvedValue([]),
            listPlatformAdapters: vi.fn().mockResolvedValue([]),
          },
          platform: {
            listUpdates: vi.fn().mockResolvedValue({ updates: [] }),
            getMcpCatalog: vi.fn().mockResolvedValue({ entries: [] }),
            listMcpServers: vi.fn().mockResolvedValue({ servers: [], effectiveServers: [] }),
          },
        } as unknown as DataSources}>
          <AuthContext.Provider value={{
            status: 'authenticated',
            user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local' },
            permissions: new Set(['plugins:write', 'platform-settings:write', 'marketplace:trust']),
            login: vi.fn(),
            logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter>
                <MarketplaceDiscover query="" kind="plugin" source="all" returnTo="/marketplace" />
              </MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Local Tool')).toBeDefined();
  });
});

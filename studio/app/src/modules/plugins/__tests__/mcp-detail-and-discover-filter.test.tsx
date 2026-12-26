/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources, PlatformMcpCatalogEntry, PlatformMcpServerConfig } from '@kb-labs/studio-data-client';
import { AuthContext } from '@/auth/auth-provider';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { PluginsPage } from '../pages/marketplace-page';
import { McpServerDetailPage } from '../pages/mcp-server-detail-page';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({ registry: { plugins: [] } }),
}));

const FIGMA_ENTRY: PlatformMcpCatalogEntry = {
  id: 'figma',
  name: 'Figma',
  publisher: 'Figma',
  description: 'Inspect design files, variables, layout metadata, and components directly from Figma.',
  category: 'design',
  transport: 'http',
  url: 'https://mcp.figma.com/mcp',
  auth: { type: 'oauth', credentialMode: 'per-user', scopes: ['files:read'] },
  tags: ['design', 'ui'],
  docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/',
  verified: true,
  sourceId: 'curated',
  sourceLabel: 'Curated',
};

const CUSTOM_SERVER: PlatformMcpServerConfig = {
  id: 'custom-server',
  name: 'Custom Docs MCP',
  transport: 'http',
  url: 'https://docs.example.com/mcp',
  auth: { type: 'envRef' },
  envRefs: { API_TOKEN: 'MY_DOCS_TOKEN' },
  description: 'Internal docs server.',
  enabled: true,
  allowedTools: ['search_docs'],
};

function makeSources(overrides?: {
  getPackage?: ReturnType<typeof vi.fn>;
  mcpServers?: PlatformMcpServerConfig[];
}) {
  const getPackage = overrides?.getPackage ?? vi.fn().mockResolvedValue({
    name: '@kb-labs/commit',
    authorHandle: 'kb-labs',
    primaryKind: 'plugin',
    meta: { name: 'Commit', identity: '@kb-labs/commit', version: '2.0.0', permissions: [] },
    versions: [{ version: '2.0.0', publishedAt: '2026-01-01', integrity: 'sha512-commit' }],
  });
  return {
    sources: {
      projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([
          {
            id: '@kb-labs/agents',
            version: '2.121.0',
            source: 'local',
            primaryKind: 'plugin',
            provides: ['plugin'],
            enabled: true,
            scope: 'platform',
          },
        ]),
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({ manifests: [] }),
      },
      marketplaceRegistry: {
        listPackages: vi.fn().mockResolvedValue([
          {
            handle: 'kb-labs',
            name: '@kb-labs/agents',
            fullName: 'kb-labs/@kb-labs/agents',
            version: '2.121.0',
            description: 'Agents plugin',
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'trusted',
            installs: 10,
          },
          {
            handle: 'kb-labs',
            name: '@kb-labs/commit',
            fullName: 'kb-labs/@kb-labs/commit',
            version: '2.0.0',
            description: 'Commit plugin',
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'trusted',
            installs: 5,
          },
          {
            handle: 'kb-labs',
            name: '@kb-labs/adapters-cache',
            fullName: 'kb-labs/@kb-labs/adapters-cache',
            version: '1.0.0',
            description: 'Cache adapter',
            primaryKind: 'adapter',
            featured: false,
            badges: [],
            trust: 'trusted',
            installs: 2,
          },
          {
            handle: 'kb-labs',
            name: '@kb-labs/adapters-llm',
            fullName: 'kb-labs/@kb-labs/adapters-llm',
            version: '1.0.0',
            description: 'LLM adapter',
            primaryKind: 'adapter',
            featured: false,
            badges: [],
            trust: 'trusted',
            installs: 4,
          },
        ]),
        getPackage,
        getStatus: vi.fn().mockResolvedValue({ configured: true, trustedInstallAvailable: true }),
      },
      platform: {
        getMcpCatalog: vi.fn().mockResolvedValue({ entries: [FIGMA_ENTRY], sources: [], errors: [] }),
        getMcpServers: vi.fn().mockResolvedValue({
          servers: overrides?.mcpServers ?? [],
          effectiveServers: (overrides?.mcpServers ?? []).map((server) => ({ ...server, source: 'project' as const })),
          mcpPolicy: { allowUserMcpServers: true, allowSharedOAuthGrants: false },
        }),
        saveMcpServer: vi.fn().mockResolvedValue({}),
        createMcpProposal: vi.fn().mockResolvedValue({}),
        startMcpOAuth: vi.fn().mockResolvedValue({ authorizationUrl: 'https://example.com/oauth' }),
      },
    } as unknown as DataSources,
    getPackage,
  };
}

function renderWithApp(initialEntry: string, sources: DataSources, permissions = ['marketplace:read', 'plugins:write', 'platform-settings:write']) {
  localStorage.setItem('kb-studio-active-project', 'project-a');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={{
        status: 'authenticated',
        user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' },
        permissions: new Set(permissions),
        login: async () => {},
        logout: async () => {},
      }}>
        <DataSourcesContext.Provider value={sources}>
          <ProjectContextProvider>
            <MemoryRouter initialEntries={[initialEntry]}>
              <Routes>
                <Route path="/marketplace" element={<PluginsPage />} />
                <Route path="/marketplace/mcp/:serverId" element={<McpServerDetailPage />} />
              </Routes>
            </MemoryRouter>
          </ProjectContextProvider>
        </DataSourcesContext.Provider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Discover rapid tab switching & MCP server detail parity', () => {
  // case: S-432.7
  it('keeps zero zombie adapter or duplicate cards when switching Discover kind filters rapidly with omitted Registry identity', async () => {
    const getPackage = vi.fn().mockResolvedValue({
      name: '@kb-labs/commit',
      authorHandle: 'kb-labs',
      primaryKind: 'plugin',
      meta: { name: 'Commit', identity: '@kb-labs/commit', version: '2.0.0', permissions: [] },
      versions: [{ version: '2.0.0', publishedAt: '2026-01-01', integrity: 'sha512-commit' }],
    });
    const { sources } = makeSources({ getPackage });
    renderWithApp('/marketplace?tab=discover', sources);

    // Wait for initial All load (1 MCP + 2 plugins + 2 adapters = 5 cards).
    const discoverRegion = await screen.findByLabelText('Discover packages');
    await waitFor(() => {
      expect(within(discoverRegion).getAllByRole('article')).toHaveLength(5);
    });

    const clickKind = (name: string) => {
      fireEvent.click(screen.getByRole('radio', { name }));
    };

    // Rapid back-and-forth switching ending on Plugins.
    clickKind('Plugins');
    clickKind('Adapters');
    clickKind('MCP servers');
    clickKind('Plugins');
    clickKind('Adapters');
    clickKind('Plugins');

    await waitFor(() => {
      const cards = within(discoverRegion).getAllByRole('article');
      expect(cards).toHaveLength(2);
    });

    // Ensure zero adapter cards or stale returnTo=...kind=adapter links leaked into Plugins.
    const links = within(discoverRegion).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/marketplace/registry/kb-labs/%40kb-labs%2Fagents?returnTo=%2Fmarketplace%3Ftab%3Ddiscover%26kind%3Dplugin',
      '/marketplace/registry/kb-labs/%40kb-labs%2Fcommit?returnTo=%2Fmarketplace%3Ftab%3Ddiscover%26kind%3Dplugin',
    ]);
    // Installed status matched derived identity (@kb-labs/agents is installed on platform).
    expect(within(discoverRegion).getByText('Installed · Platform')).toBeDefined();
    expect(within(discoverRegion).getByRole('link', { name: 'Agents' })).toBeDefined();
    expect(within(discoverRegion).getByRole('link', { name: 'Commit' })).toBeDefined();

    // Clicking Install on the 2nd Registry package fetches that exact package, not the 1st.
    fireEvent.click(screen.getByRole('button', { name: 'Install Commit' }));
    await waitFor(() => {
      expect(getPackage).toHaveBeenCalledWith('kb-labs', '@kb-labs/commit');
    });

    // Switching to Adapters shows only the 2 adapters.
    clickKind('Adapters');
    await waitFor(() => {
      const cards = within(discoverRegion).getAllByRole('article');
      expect(cards).toHaveLength(2);
      expect(within(discoverRegion).getByRole('link', { name: 'Cache' })).toBeDefined();
      expect(within(discoverRegion).getByRole('link', { name: 'LLM' })).toBeDefined();
    });
  });

  // case: S-436.5
  it('links Discover MCP cards to /marketplace/mcp/:serverId with dot-separated metadata and opens unified detail page', async () => {
    const { sources } = makeSources({ mcpServers: [CUSTOM_SERVER] });
    renderWithApp('/marketplace?tab=discover&kind=mcp-server', sources);

    const figmaLink = await screen.findByRole('link', { name: 'Figma' });
    expect(figmaLink.getAttribute('href')).toBe('/marketplace/mcp/figma?returnTo=%2Fmarketplace%3Ftab%3Ddiscover%26kind%3Dmcp-server');
    expect(screen.getByText('HTTP · OAuth 2.1 · Curated')).toBeDefined();

    fireEvent.click(figmaLink);
    expect(await screen.findByRole('heading', { name: 'Figma' })).toBeDefined();
    expect(screen.getByText('kb mcp config')).toBeDefined();
    expect(screen.getAllByText('https://mcp.figma.com/mcp').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('files:read')).toBeDefined();
    expect(screen.getByText('Verified')).toBeDefined();
    expect(screen.getByRole('link', { name: /Documentation/i }).getAttribute('href'))
      .toBe('https://developers.figma.com/docs/figma-mcp-server/');

    // Switch to Configuration tab and verify mcp.json snippet.
    fireEvent.click(screen.getByRole('tab', { name: 'Configuration' }));
    expect(await screen.findByText(/"mcpServers"/)).toBeDefined();
    expect(screen.getByText(/"https:\/\/mcp\.figma\.com\/mcp"/)).toBeDefined();

    // Open Connect drawer from detail page action button.
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Connect Figma')).toBeDefined();
  });

  // case: S-436.5
  it('renders Installed MCP rows linking to /marketplace/mcp/:serverId and shows secret ref names without values', async () => {
    const { sources } = makeSources({ mcpServers: [CUSTOM_SERVER] });
    renderWithApp('/marketplace?kind=mcp-server', sources);

    const serverLink = await screen.findByRole('link', { name: 'Custom Docs MCP' });
    expect(serverLink.getAttribute('href')).toBe('/marketplace/mcp/custom-server?returnTo=%2Fmarketplace%3Fkind%3Dmcp-server');

    fireEvent.click(serverLink);
    expect(await screen.findByRole('heading', { name: 'Custom Docs MCP' })).toBeDefined();
    expect(screen.getByText('search_docs')).toBeDefined();
    expect(screen.getByText('Connected · Project')).toBeDefined();

    fireEvent.click(screen.getByRole('tab', { name: 'Configuration' }));
    expect(await screen.findByText('API_TOKEN')).toBeDefined();
    // Env ref target value is not echoed into the Configuration snippet.
    expect(screen.queryByText('MY_DOCS_TOKEN')).toBeNull();
  });

  // case: S-436.4, S-436.5
  it('shows Authorization required and Authorize button with clear error alert when an OAuth server has no active grant', async () => {
    const linearServer: PlatformMcpServerConfig = {
      id: 'linear',
      name: 'Linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      auth: { type: 'oauth', credentialMode: 'per-user' },
      enabled: true,
      allowedTools: [],
    };
    const { sources } = makeSources({ mcpServers: [linearServer] });
    (sources.platform.startMcpOAuth as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ authorizationUrl: '' });
    renderWithApp('/marketplace/mcp/linear', sources);

    expect(await screen.findByText('Authorization required')).toBeDefined();
    const authBtn = screen.getByRole('button', { name: 'Authorize with Linear' });
    fireEvent.click(authBtn);
    expect(await screen.findByText('OAuth provider did not return a valid authorization URL.')).toBeDefined();
  });
});

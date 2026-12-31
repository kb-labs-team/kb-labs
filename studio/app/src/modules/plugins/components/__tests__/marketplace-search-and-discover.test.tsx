/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { DataSources } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { MarketplaceInstalled } from '../marketplace-installed';
import { MarketplaceDiscover } from '../marketplace-discover';

vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({ registry: { plugins: [] } }),
}));

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

function wrap(node: React.ReactNode, sources: DataSources, initialEntry = '/marketplace?tab=installed') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DataSourcesContext.Provider value={sources}>
        <AuthContext.Provider value={{
          status: 'authenticated',
          user: { userId: 'test', email: 'test', tenantId: 'local' },
          permissions: new Set(['plugins:write', 'platform-settings:write', 'marketplace:read']),
          login: vi.fn(),
          logout: vi.fn(),
        }}>
          <ProjectContextProvider>
            <MemoryRouter initialEntries={[initialEntry]}>
              {node}
            </MemoryRouter>
          </ProjectContextProvider>
        </AuthContext.Provider>
      </DataSourcesContext.Provider>
    </QueryClientProvider>,
  );
}

describe('MarketplaceInstalled multi-field search & scope preservation (S-478.1)', () => {
  function makeSources() {
    return {
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          {
            id: '@alice/demo',
            version: '1.2.3',
            // Real persisted Registry lock shape: source='marketplace', marketplaceSource='registry'.
            source: 'marketplace',
            marketplaceSource: 'registry',
            primaryKind: 'plugin',
            provides: ['workflow', 'cli'],
            enabled: true,
            scope: 'project',
            displayName: 'Demo Toolkit',
            description: 'Automates release notes',
            author: 'alice-dev',
          },
        ]),
        enablePlugin: vi.fn(),
        disablePlugin: vi.fn(),
      },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([
          {
            id: '@kb-labs/commit',
            version: '2.0.0',
            source: 'local',
            primaryKind: 'plugin',
            provides: ['vcs'],
            enabled: true,
            scope: 'platform',
            displayName: 'Commit Helper',
            description: 'Generates conventional commits',
            author: 'kb-labs',
          },
        ]),
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [
            {
              pluginId: '@alice/demo',
              pluginRoot: '/tmp/demo',
              manifest: {
                version: '1.2.3',
                display: {
                  name: 'Demo Toolkit',
                  description: 'Automates release notes',
                  tags: ['changelog', 'automation'],
                  author: 'alice-dev',
                },
              },
            },
          ],
        }),
      },
      platform: {
        listMcpServers: vi.fn().mockResolvedValue({ servers: [], effectiveServers: [] }),
      },
    } as unknown as DataSources;
  }

  it.each([
    ['canonical ID', '@alice/demo'],
    ['display name', 'demo toolkit'],
    ['description', 'release notes'],
    ['tag', 'AUTOMATION'],
    ['publisher', 'alice-dev'],
    ['marketplaceSource', 'registry'],
    ['source', 'marketplace'],
    ['version', '1.2.3'],
    ['provides', 'workflow'],
  ])('matches installed plugin by %s and preserves scope/projectId/kind in link', async (_label, q) => {
    localStorage.setItem('kb-studio-active-project', 'proj-42');
    wrap(<MarketplaceInstalled query={q} kind="plugin" returnTo="/marketplace?tab=installed" />, makeSources());

    const link = await screen.findByRole('link', { name: 'Demo Toolkit' });
    const href = link.getAttribute('href') ?? '';
    expect(href).toContain('scope=project');
    expect(href).toContain('kind=plugin');
    expect(href).toContain('projectId=proj-42');
    expect(screen.queryByRole('link', { name: 'Commit Helper' })).toBeNull();
  });

  it('shows Reset filters button when search returns no matches', async () => {
    localStorage.setItem('kb-studio-active-project', 'proj-42');
    wrap(<MarketplaceInstalled query="does-not-exist-xyz" kind="plugin" returnTo="/marketplace?tab=installed" />, makeSources());
    const resetButtons = await screen.findAllByRole('button', { name: 'Reset filters' });
    expect(resetButtons.length).toBeGreaterThan(0);
    fireEvent.click(resetButtons[0]!);
  });
});

describe('MarketplaceDiscover stableVersion vs max SemVer & scope states (S-478.2)', () => {
  it('compares against stableVersion (not higher canary SemVer) and marks both-scoped & local links', async () => {
    localStorage.setItem('kb-studio-active-project', 'proj-42');
    const sources = {
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          { id: '@alice/stable-only', version: '1.0.0', source: 'marketplace', marketplaceSource: 'registry', primaryKind: 'plugin', enabled: true, scope: 'project' },
          { id: '@alice/both', version: '1.0.0', source: 'marketplace', marketplaceSource: 'registry', primaryKind: 'plugin', enabled: true, scope: 'project' },
          { id: '@alice/linked', version: '1.0.0', source: 'local', link: './demo', primaryKind: 'plugin', enabled: true, scope: 'project' },
        ]),
        updatePlugin: vi.fn(),
      },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([
          { id: '@alice/both', version: '1.0.0', source: 'marketplace', marketplaceSource: 'registry', primaryKind: 'plugin', enabled: true, scope: 'platform' },
        ]),
      },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
      marketplaceRegistry: {
        getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
        listPackages: vi.fn().mockResolvedValue([
          {
            handle: 'alice',
            name: 'stable-only',
            fullName: 'alice/stable-only',
            identity: '@alice/stable-only',
            version: '2.0.0-canary.1',
            stableVersion: '1.0.0',
            channels: {
              stable: { version: '1.0.0', updatedAt: '2026-01-01T00:00:00Z' },
              canary: { version: '2.0.0-canary.1', updatedAt: '2026-02-01T00:00:00Z' },
            },
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'untrusted',
            installs: 3,
          },
          {
            handle: 'alice',
            name: 'both',
            fullName: 'alice/both',
            identity: '@alice/both',
            version: '1.0.0',
            stableVersion: '1.0.0',
            channels: { stable: { version: '1.0.0', updatedAt: '2026-01-01T00:00:00Z' } },
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'untrusted',
            installs: 2,
          },
          {
            handle: 'alice',
            name: 'linked',
            fullName: 'alice/linked',
            identity: '@alice/linked',
            version: '2.0.0',
            stableVersion: '2.0.0',
            channels: { stable: { version: '2.0.0', updatedAt: '2026-02-01T00:00:00Z' } },
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'untrusted',
            installs: 1,
          },
        ]),
      },
    } as unknown as DataSources;

    wrap(<MarketplaceDiscover query="" kind="all" source="registry" returnTo="/marketplace?tab=discover" />, sources, '/marketplace?tab=discover');

    expect(await screen.findByText('Installed · Project + Platform')).toBeDefined();
    expect(screen.getByText('Local link')).toBeDefined();
    expect(screen.getByText('Installed · Project')).toBeDefined();
    expect(screen.queryByText('Update available')).toBeNull();
  });

  it('never infers stableVersion from summary version when stableVersion and channels are absent', async () => {
    localStorage.setItem('kb-studio-active-project', 'proj-42');
    const sources = {
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          { id: '@alice/no-stable', version: '1.0.0', source: 'marketplace', marketplaceSource: 'registry', primaryKind: 'plugin', enabled: true, scope: 'project' },
        ]),
        updatePlugin: vi.fn(),
      },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([]),
      },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
      marketplaceRegistry: {
        getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
        listPackages: vi.fn().mockResolvedValue([
          {
            handle: 'alice',
            name: 'no-stable',
            fullName: 'alice/no-stable',
            identity: '@alice/no-stable',
            version: '3.0.0',
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'untrusted',
            installs: 1,
          },
        ]),
      },
    } as unknown as DataSources;

    wrap(<MarketplaceDiscover query="" kind="all" source="registry" returnTo="/marketplace?tab=discover" />, sources, '/marketplace?tab=discover');
    expect(await screen.findByText('Installed · Project')).toBeDefined();
    expect(screen.queryByText('Update available')).toBeNull();
  });

  it('surfaces Update available when platform scope is outdated even if project scope is current', async () => {
    localStorage.setItem('kb-studio-active-project', 'proj-42');
    const sources = {
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([
          { id: '@alice/dual', version: '2.0.0', source: 'marketplace', marketplaceSource: 'registry', primaryKind: 'plugin', enabled: true, scope: 'project' },
        ]),
        updatePlugin: vi.fn(),
      },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([
          { id: '@alice/dual', version: '1.0.0', source: 'marketplace', marketplaceSource: 'registry', primaryKind: 'plugin', enabled: true, scope: 'platform' },
        ]),
      },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
      marketplaceRegistry: {
        getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
        listPackages: vi.fn().mockResolvedValue([
          {
            handle: 'alice',
            name: 'dual',
            fullName: 'alice/dual',
            identity: '@alice/dual',
            version: '2.0.0',
            stableVersion: '2.0.0',
            channels: { stable: { version: '2.0.0', updatedAt: '2026-02-01T00:00:00Z' } },
            primaryKind: 'plugin',
            featured: false,
            badges: [],
            trust: 'untrusted',
            installs: 1,
          },
        ]),
      },
    } as unknown as DataSources;

    wrap(<MarketplaceDiscover query="" kind="all" source="registry" returnTo="/marketplace?tab=discover" />, sources, '/marketplace?tab=discover');
    expect(await screen.findByText('Update available')).toBeDefined();
    // Platform Registry updates must NOT route through the project-scoped install dialog.
    expect(screen.queryByRole('button', { name: /Update dual/i })).toBeNull();
  });
});

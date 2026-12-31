/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources, ProjectPluginEntry } from '@kb-labs/studio-data-client';
import { KBError } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { AuthContext } from '@/auth/auth-provider';
import { ProjectContextProvider } from '@/providers/project-context-provider';
import { PluginsPage } from '../marketplace-page';
import { PackageRow } from '../../components/marketplace-package-row';

describe('Marketplace', () => {
  beforeEach(() => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
  });

  function renderMarketplace(
    path = '/marketplace',
    installed: ProjectPluginEntry[] = [],
    options?: {
      platformPlugins?: ProjectPluginEntry[];
      platformAdapters?: ProjectPluginEntry[];
      permissions?: string[];
      withPlatformMutations?: boolean;
      registryError?: unknown;
      registryStatus?: { configured?: boolean; trustedInstallAvailable: boolean };
    },
  ) {
    const enablePlatformPackage = vi.fn().mockResolvedValue({ id: 'pkg', enabled: true, scope: 'platform' });
    const disablePlatformPackage = vi.fn().mockResolvedValue({ id: 'pkg', enabled: false, scope: 'platform' });
    const uninstallPlatformPackage = vi.fn().mockResolvedValue(undefined);
    const listPackages = vi.fn().mockRejectedValue(options?.registryError ?? new Error('Unavailable'));
    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue(installed) },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue(options?.platformAdapters ?? [{
          id: '@kb-labs/adapters-fs', version: '1.0.0', source: 'registry',
          primaryKind: 'adapter', provides: ['adapter'], enabled: true, scope: 'platform',
        }]),
        ...(options?.platformPlugins !== undefined
          ? { listPlatformPlugins: vi.fn().mockResolvedValue(options.platformPlugins) }
          : {}),
        ...(options?.withPlatformMutations
          ? { enablePlatformPackage, disablePlatformPackage, uninstallPlatformPackage }
          : {}),
      },
      plugins: { getPlugins: vi.fn().mockResolvedValue({ manifests: [] }) },
      marketplaceRegistry: {
        listPackages,
        getStatus: vi.fn().mockResolvedValue(options?.registryStatus ?? { configured: true, trustedInstallAvailable: false }),
      },
    } as unknown as DataSources;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources}>
          <AuthContext.Provider value={{
            status: 'authenticated', user: { userId: 'test', email: 'test', tenantId: 'test' },
            permissions: new Set(options?.permissions ?? ['plugins:write', 'platform-settings:write']),
            login: vi.fn(), logout: vi.fn(),
          }}>
          <ProjectContextProvider>
            <MemoryRouter initialEntries={[path]}><PluginsPage /></MemoryRouter>
          </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );
    return { sources, listPackages, enablePlatformPackage, disablePlatformPackage, uninstallPlatformPackage };
  }

  // case: S-182.1
  it('opens installed inventory and filters by kind', async () => {
    renderMarketplace();
    expect(screen.getByRole('heading', { name: 'Installed' })).toBeDefined();
    expect(screen.queryByRole('tab', { name: 'Installed' })).toBeNull();
    expect(screen.getByRole('radiogroup', { name: 'Package kind' })).toBeDefined();
    expect(await screen.findByRole('link', { name: 'FS' })).toBeDefined();
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Package kind' })).getByText('Plugins'));
    expect(await screen.findByText('No plugins installed')).toBeDefined();
    expect(screen.queryByRole('link', { name: 'FS' })).toBeNull();
  });

  // case: S-182.10
  it('opens the plugin with a separate action without inline scope or source chips', () => {
    render(
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<>
            <PackageRow kind="plugin" name="Commit" identity="commit" source="local" scope="Platform"
              detailPath="/details" openPath="/commit" enabled />
            <PackageRow kind="adapter" name="Files" identity="files" source="registry" detailPath="/files" />
          </>} />
          <Route path="/commit" element={<p>Commit workspace</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const commitLink = screen.getByRole('link', { name: 'Commit' });
    const filesLink = screen.getByRole('link', { name: 'Files' });
    expect(commitLink.getAttribute('href')).toBe('/details');
    expect(filesLink.getAttribute('href')).toBe('/files');
    const commit = commitLink.closest('article')!;
    const files = filesLink.closest('article')!;
    expect(within(commit).queryByText('Platform')).toBeNull();
    expect(within(commit).queryByText('Local')).toBeNull();
    expect(within(files).queryByText('Platform')).toBeNull();
    expect(within(files).queryByText('Registry')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByText('Commit workspace')).toBeDefined();
  });

  // case: S-182.10
  it('preserves the literal search term all', () => {
    renderMarketplace();
    const search = screen.getByPlaceholderText('Search packages') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'all' } });
    expect(search.value).toBe('all');
  });

  // case: S-182.13
  it('uses the requested inventory kind when the response omits it', async () => {
    renderMarketplace('/marketplace?kind=plugin', [{
      id: '@kb-labs/workspace-plugin', version: '', source: 'workspace',
      enabled: true, scope: 'platform',
    }]);
    expect(await screen.findByRole('link', { name: 'Workspace Plugin' })).toBeDefined();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  // case: S-182.13
  it('shows platform-owned workspace plugins without project actions', async () => {
    renderMarketplace('/marketplace?kind=plugin', [{
      id: '@kb-labs/workspace-plugin', version: '', source: 'workspace',
      primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'platform',
    }]);
    const link = await screen.findByRole('link', { name: 'Workspace Plugin' });
    const row = link.closest('article')!;
    expect(link.getAttribute('href')).toContain('scope=platform');
    expect(within(row).getByText('Platform-managed')).toBeDefined();
    expect(within(row).queryByRole('switch')).toBeNull();
    expect(within(row).queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(within(row).queryByRole('button', { name: 'More actions for Workspace Plugin' })).toBeNull();
  });

  // case: S-182.16
  it('shows platform-scoped plugins when the project plugin list is empty', async () => {
    renderMarketplace('/marketplace?kind=plugin', [], {
      platformPlugins: [{
        id: '@kb-labs/commit', version: '1.2.3', source: 'registry',
        primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'platform',
      }],
    });
    const link = await screen.findByRole('link', { name: 'Commit' });
    const row = link.closest('article')!;
    expect(link.getAttribute('href')).toContain('scope=platform');
    expect(within(row).getByText('Platform-managed')).toBeDefined();
    expect(within(row).queryByRole('switch')).toBeNull();
    expect(within(row).queryByRole('button', { name: 'More actions for Commit' })).toBeNull();
    expect(screen.queryByText('No plugins installed')).toBeNull();
  });

  // case: S-182.16
  it('prefers the project entry when a plugin ID exists in both inventories', async () => {
    renderMarketplace('/marketplace?kind=plugin', [{
      id: '@kb-labs/commit', version: '2.0.0', source: 'marketplace',
      primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'project',
    }], {
      platformPlugins: [{
        id: '@kb-labs/commit', version: '1.2.3', source: 'registry',
        primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'platform',
      }],
    });
    const links = await screen.findAllByRole('link', { name: 'Commit' });
    expect(links).toHaveLength(2);
    const projectLink = links[0]!;
    const platformLink = links[1]!;
    const projectRow = projectLink.closest('article')!;
    const platformRow = platformLink.closest('article')!;
    expect(projectLink.getAttribute('href')).toContain('scope=project');
    expect(within(projectRow).getByText('Overrides platform')).toBeDefined();
    expect(within(projectRow).getByRole('switch')).toBeDefined();
    expect(within(projectRow).getByRole('button', { name: 'More actions for Commit' })).toBeDefined();
    expect(platformLink.getAttribute('href')).toContain('scope=platform');
    expect(within(platformRow).getByText('Overridden by project')).toBeDefined();
    expect(within(platformRow).getByText('Platform-managed')).toBeDefined();
  });

  // case: S-182.16
  it('shows platform-scoped plugins even when no project is selected', async () => {
    localStorage.removeItem('kb-studio-active-project');
    renderMarketplace('/marketplace?kind=plugin', [], {
      platformPlugins: [{
        id: '@kb-labs/agents', version: '1.0.0', source: 'registry',
        primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'platform',
      }],
    });
    const link = await screen.findByRole('link', { name: 'Agents' });
    const row = link.closest('article')!;
    expect(link.getAttribute('href')).toContain('scope=platform');
    expect(within(row).getByText('Platform-managed')).toBeDefined();
    expect(within(row).queryByRole('switch')).toBeNull();
    expect(within(row).queryByRole('button', { name: 'More actions for Agents' })).toBeNull();
    expect(screen.queryByText('Select a project to view installed plugins.')).toBeNull();
  });

  // case: S-182.11
  it('keeps Gateway results available when Registry fails', async () => {
    renderMarketplace('/marketplace?tab=discover');
    expect(await screen.findByText('Registry unavailable')).toBeDefined();
    expect(await screen.findByText('No local installation packages found')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined();
  });

  // case: S-182.8
  it('renders rich adapter metadata, slot badges, and platform management controls when permitted', async () => {
    const { disablePlatformPackage } = renderMarketplace('/marketplace?kind=adapter', [], {
      withPlatformMutations: true,
      platformAdapters: [
        {
          id: '@kb-labs/adapters-openai',
          version: '1.2.0',
          source: 'registry',
          primaryKind: 'adapter',
          provides: ['adapter'],
          enabled: true,
          scope: 'platform',
          displayName: 'OpenAI LLM',
          description: 'Chat and embeddings via OpenAI API',
          adapterMeta: { activeSlots: ['llm', 'embeddings'] },
        },
        {
          id: '@kb-labs/adapters-redis',
          version: '1.0.0',
          source: 'registry',
          primaryKind: 'adapter',
          provides: ['adapter'],
          enabled: false,
          scope: 'platform',
          displayName: 'Redis Cache',
          adapterMeta: { activeSlots: [] },
        },
      ],
    });
    const openaiRow = (await screen.findByRole('link', { name: 'OpenAI LLM' })).closest('article')!;
    expect(within(openaiRow).getByText('OpenAI LLM')).toBeDefined();
    expect(within(openaiRow).getByText('Chat and embeddings via OpenAI API')).toBeDefined();
    expect(within(openaiRow).getByText('LLM')).toBeDefined();
    expect(within(openaiRow).getByText('Embeddings')).toBeDefined();
    fireEvent.click(within(openaiRow).getByRole('switch'));
    await waitFor(() => expect(disablePlatformPackage).toHaveBeenCalledWith('@kb-labs/adapters-openai'));

    const redisRow = screen.getByRole('link', { name: 'Redis Cache' }).closest('article')!;
    expect(within(redisRow).getByText('Unbound')).toBeDefined();
  });

  // case: S-182.16
  it('exposes platform plugin toggle and remove controls when caller has platform-settings:write', async () => {
    renderMarketplace('/marketplace?kind=plugin', [], {
      withPlatformMutations: true,
      platformPlugins: [{
        id: '@kb-labs/agents', version: '1.0.0', source: 'registry',
        primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'platform',
      }],
    });
    const row = (await screen.findByRole('link', { name: 'Agents' })).closest('article')!;
    expect(within(row).getByRole('switch')).toBeDefined();
    expect(within(row).getByRole('button', { name: 'More actions for Agents' })).toBeDefined();
  });

  // case: S-342.8
  it('shows non-retryable config error message and hint without Retry and stops refetching on keystrokes', async () => {
    const configError = new KBError(
      'KB_CONFIG_INVALID',
      'Configuration value marketplace.sources is invalid.',
      400,
      undefined,
      'Provide a valid value for marketplace.sources; "kb config get marketplace.sources" shows the current one.',
      'corr-1',
      { retryable: false },
    );
    const { listPackages } = renderMarketplace('/marketplace?tab=discover&source=registry', [], {
      registryError: configError,
    });
    expect(await screen.findByText('Configuration value marketplace.sources is invalid.')).toBeDefined();
    expect(screen.getByText(/kb config get marketplace\.sources/)).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText('Registry unavailable')).toBeNull();
    expect(listPackages).toHaveBeenCalledTimes(1);

    const search = screen.getByPlaceholderText('Search packages');
    fireEvent.change(search, { target: { value: 'commit' } });
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(listPackages).toHaveBeenCalledTimes(1);
  });

  // case: S-342.9
  it('shows Platform-managed status and detail link instead of Install for already-installed platform plugins on Discover', async () => {
    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([{
          id: '@kb-labs/agents', version: '1.0.0', source: 'marketplace',
          primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'platform',
        }]),
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [{
            pluginId: '@kb-labs/agents',
            manifest: { schema: 'kb.plugin/3', id: '@kb-labs/agents', version: '1.0.0', display: { name: 'Agent System' } },
            pluginRoot: '/marketplace/agents',
            source: 'marketplace',
          }],
        }),
      },
      marketplaceRegistry: {
        listPackages: vi.fn().mockResolvedValue([]),
        getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
      },
    } as unknown as DataSources;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DataSourcesContext.Provider value={sources}>
          <AuthContext.Provider value={{
            status: 'authenticated', user: { userId: 'test', email: 'test', tenantId: 'test' },
            permissions: new Set(['plugins:write']),
            login: vi.fn(), logout: vi.fn(),
          }}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace?tab=discover&source=gateway']}><PluginsPage /></MemoryRouter>
            </ProjectContextProvider>
          </AuthContext.Provider>
        </DataSourcesContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Platform-managed')).toBeDefined();
    const link = screen.getByRole('link', { name: 'Agent System' });
    const card = link.closest('article')!;
    expect(link.getAttribute('href')).toContain('/marketplace/package/@kb-labs/agents');
    expect(within(card).queryByRole('button', { name: 'Manage' })).toBeNull();
    expect(within(card).queryByRole('button', { name: /Install/i })).toBeNull();
  });

  // case: S-342.13
  it('shows a calm not-configured notice without error alert or catalog fetch when Registry is not configured', async () => {
    const { listPackages } = renderMarketplace('/marketplace?tab=discover', [], {
      registryStatus: { configured: false, trustedInstallAvailable: false },
    });
    expect(await screen.findByText(/Marketplace Registry is not configured/i)).toBeDefined();
    expect(screen.getByText(/kb config/i)).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Registry unavailable')).toBeNull();
    expect(listPackages).not.toHaveBeenCalled();
  });
});

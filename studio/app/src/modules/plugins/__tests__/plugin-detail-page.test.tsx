/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { DataSources, PluginManifestEntry } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '../../../providers/data-sources-provider';
import { ProjectContextProvider } from '../../../providers/project-context-provider';
import { ProjectContextSelector } from '../../../components/project-context-selector';
import { PluginDetailPage } from '../pages/plugin-detail-page';
import { AuthContext } from '../../../auth/auth-provider';
import { UIMessage } from '@kb-labs/studio-ui-kit';

const commit: PluginManifestEntry = {
  pluginId: '@kb-labs/commit',
  manifest: {
    schema: 'kb.plugin/3',
    id: '@kb-labs/commit',
    version: '0.1.0',
    display: { name: 'Commit' },
  },
  pluginRoot: '/marketplace/commit',
  source: 'npm',
};

describe('PluginDetailPage installation', () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // case: S-182.2, S-182.3, S-182.9
  it('keeps an in-flight plugin install bound to the project active when it started', async () => {
    const messages = vi.spyOn(UIMessage, 'open').mockResolvedValue(true);
    localStorage.setItem('kb-studio-active-project', 'project-a');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));

    let finishInstall!: () => void;
    const installPlugin = vi.fn(() => new Promise((resolve) => {
      finishInstall = () => resolve({ installed: [{ id: '@kb-labs/commit', version: '2.120.1' }] });
    }));
    const sources = {
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({ manifests: [commit] }),
        getPluginReadme: vi.fn().mockResolvedValue(null),
        getPluginChangelog: vi.fn().mockResolvedValue(null),
        askAboutPlugin: vi.fn(),
      },
      projects: {
        listProjects: vi.fn().mockResolvedValue([
          { id: 'project-a', name: 'Project A' },
          { id: 'project-b', name: 'Project B' },
        ]),
      },
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([]),
        installPlugin,
      },
      marketplaceInventory: {
        listPlatformPlugins: vi.fn().mockResolvedValue([]),
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
      },
    } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{ status: 'authenticated', user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' },
          permissions: new Set(['plugins:write']), login: async () => {}, logout: async () => {} }}>
        <DataSourcesContext.Provider value={sources}>
          <ProjectContextProvider>
            <ProjectContextSelector />
            <MemoryRouter initialEntries={['/marketplace/%40kb-labs%2Fcommit']}>
              <Routes>
                <Route path="/marketplace/:pluginId" element={<PluginDetailPage />} />
              </Routes>
            </MemoryRouter>
          </ProjectContextProvider>
        </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    const installButton = await screen.findByRole('button', { name: 'Install Commit' });
    expect(await screen.findByText('Plugin ID', { exact: true })).toBeDefined();
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Active project: Project A' })).toBeDefined();
    await waitFor(() => expect(installButton.getAttribute('disabled')).toBeNull());
    fireEvent.click(installButton);
    expect((await screen.findByText('Project A', { selector: 'strong' })).closest('dd')?.textContent).toContain('project-a');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm install' }));

    await waitFor(() => expect(installPlugin).toHaveBeenCalledWith('project-a', '@kb-labs/commit'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue in background' }));
    fireEvent.click(screen.getByRole('button', { name: 'Active project: Project A' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Project B' }));
    finishInstall();
    await waitFor(() => expect(messages).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', content: 'Installed Commit for Project A',
    })));
    expect(screen.getByRole('button', { name: 'Active project: Project B' })).toBeDefined();
  });

  // case: S-342.9
  it('shows Manage instead of Install when a plugin is already installed at platform scope', async () => {
    localStorage.setItem('kb-studio-active-project', 'project-a');
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));

    const agents: PluginManifestEntry = {
      pluginId: '@kb-labs/agents',
      manifest: {
        schema: 'kb.plugin/3',
        id: '@kb-labs/agents',
        version: '1.0.0',
        display: { name: 'Agent System' },
      },
      pluginRoot: '/marketplace/agents',
      source: 'marketplace',
    };
    const sources = {
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({ manifests: [agents] }),
        getPluginReadme: vi.fn().mockResolvedValue(null),
        getPluginChangelog: vi.fn().mockResolvedValue(null),
        askAboutPlugin: vi.fn(),
      },
      projects: {
        listProjects: vi.fn().mockResolvedValue([{ id: 'project-a', name: 'Project A' }]),
      },
      projectPlugins: {
        listPlugins: vi.fn().mockResolvedValue([]),
      },
      marketplaceInventory: {
        listPlatformPlugins: vi.fn().mockResolvedValue([{
          id: '@kb-labs/agents',
          version: '1.0.0',
          source: 'marketplace',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        }]),
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
      },
    } as unknown as DataSources;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{ status: 'authenticated', user: { userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' },
          permissions: new Set(['plugins:write']), login: async () => {}, logout: async () => {} }}>
          <DataSourcesContext.Provider value={sources}>
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/marketplace/%40kb-labs%2Fagents']}>
                <Routes>
                  <Route path="/marketplace/:pluginId" element={<PluginDetailPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('button', { name: 'Manage' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Install Agent System' })).toBeNull();
  });
});

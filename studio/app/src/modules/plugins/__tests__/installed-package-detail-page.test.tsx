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
import { buildShareInstallCommand, buildSharePackageSpec } from '../components/share-plugin-modal';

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

  // case: S-342.10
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

  // case: S-342.11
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
    expect(within(dialog).getByText(/Platform → Adapters/i)).toBeDefined();
    expect(within(dialog).getByRole('button', { name: 'Confirm removal' }).hasAttribute('disabled')).toBe(true);
  });

  // case: S-410.1, S-410.3
  it('builds sanitized share specs and CLI install commands without secrets, env values, or host paths', () => {
    expect(buildShareInstallCommand('@kb-labs/agents', '1.3.0')).toBe('kb marketplace install @kb-labs/agents@1.3.0');
    expect(buildShareInstallCommand('@kb-labs/agents')).toBe('kb marketplace install @kb-labs/agents');
    expect(buildShareInstallCommand('@kb-labs/agents', '   ')).toBe('kb marketplace install @kb-labs/agents');

    const unsafeInput = {
      id: '@kb-labs/agents',
      version: '1.3.0',
      kind: 'plugin' as const,
      scope: 'platform' as const,
      token: ['kbl_pat', 'secret', '123'].join('_'),
      secret: 'super-secret',
      env: { OPENAI_API_KEY: ['sk', '1234567890'].join('-') },
      pluginRoot: '/Users/alice/workspace/kb-labs/plugins/agents',
      apiKey: 'sk-live-secret',
      manifest: {
        cli: {
          commands: [
            { path: 'agents run' },
            { path: '/Users/alice/evil' },
            { path: ['OPENAI_API_KEY=sk', '1234567890'].join('-') },
          ],
        },
        rest: {
          routes: [
            { method: 'get', path: '/status' },
            { method: 'post', path: '/home/bob/.env' },
          ],
        },
        workflows: {
          handlers: [{ id: 'agents.sync' }, { id: 'kbl_pat_leaked' }],
        },
        jobs: {
          handlers: [{ id: 'agents.cleanup' }, { id: 'C:\\Users\\alice\\key.pem' }],
        },
      },
      adapterCapabilities: ['streaming', 'file:///etc/passwd'],
      adapterImplements: ['ILLM'],
    };

    const spec = buildSharePackageSpec(unsafeInput);
    expect(spec).toEqual({
      schema: 'kb.share-package/1',
      id: '@kb-labs/agents',
      version: '1.3.0',
      kind: 'plugin',
      scope: 'platform',
      capabilities: [
        'adapter:streaming',
        'cli:agents run',
        'implements:ILLM',
        'job:agents.cleanup',
        'rest:GET /status',
        'workflow:agents.sync',
      ],
    });
    const serialized = JSON.stringify(spec);
    expect(serialized).not.toContain('kbl_pat_');
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('sk-1234567890');
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('/home/bob');
    expect(serialized).not.toContain('.env');
    expect(serialized).not.toContain('file://');
    expect(serialized).not.toContain('C:\\');
    expect(serialized).not.toContain('pluginRoot');
  });

  // case: S-410.1, S-410.2, S-410.3
  it('opens the Share modal with copyable CLI command, declared permissions, and sanitized JSON spec', async () => {
    stubMatchMedia();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([{
          id: '@kb-labs/agents',
          version: '1.3.0',
          source: 'marketplace',
          integrity: 'sha512-secret-integrity-value',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        }]),
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [{
            pluginId: '@kb-labs/agents',
            pluginRoot: '/Users/alice/marketplace/agents',
            source: 'marketplace',
            manifest: {
              schema: 'kb.plugin/3',
              id: '@kb-labs/agents',
              version: '1.3.0',
              display: { name: 'Agent System', description: 'Autonomous agent workflows' },
              permissions: {
                fs: { read: ['./src'] },
                network: { fetch: ['api.github.com'] },
              },
              cli: { commands: [{ path: 'agents run', describe: 'Run an agent' }] },
              rest: { routes: [{ method: 'GET', path: '/status' }] },
            },
          }],
        }),
        getPluginReadme: vi.fn().mockResolvedValue('# Agent System'),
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
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('kb marketplace install @kb-labs/agents@1.3.0')).toBeDefined();
    expect(within(dialog).getByText('fs.read: ./src')).toBeDefined();
    expect(within(dialog).getByText('network.fetch: api.github.com')).toBeDefined();
    expect(within(dialog).getByText('cli:agents run')).toBeDefined();
    expect(within(dialog).getByText('rest:GET /status')).toBeDefined();
    expect(dialog.textContent).not.toContain('/Users/alice/marketplace/agents');
    expect(dialog.textContent).not.toContain('sha512-secret-integrity-value');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('kb marketplace install @kb-labs/agents@1.3.0'));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy JSON' }));
    await waitFor(() => {
      const lastCall = writeText.mock.calls.at(-1)?.[0] as string;
      const parsed = JSON.parse(lastCall);
      expect(parsed).toEqual({
        schema: 'kb.share-package/1',
        id: '@kb-labs/agents',
        version: '1.3.0',
        kind: 'plugin',
        scope: 'platform',
        capabilities: ['cli:agents run', 'rest:GET /status'],
      });
    });
  });

  // case: S-410.1, S-410.2
  it('omits @version when absent and shows an empty permissions note in the Share modal', async () => {
    stubMatchMedia();
    const sources = {
      projects: { listProjects: vi.fn().mockResolvedValue([]) },
      projectPlugins: { listPlugins: vi.fn().mockResolvedValue([]) },
      marketplaceInventory: {
        listPlatformAdapters: vi.fn().mockResolvedValue([]),
        listPlatformPlugins: vi.fn().mockResolvedValue([{
          id: '@kb-labs/minimal',
          source: 'marketplace',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        }]),
      },
      plugins: {
        getPlugins: vi.fn().mockResolvedValue({
          manifests: [{
            pluginId: '@kb-labs/minimal',
            pluginRoot: '/marketplace/minimal',
            source: 'marketplace',
            manifest: {
              schema: 'kb.plugin/3',
              id: '@kb-labs/minimal',
              display: { name: 'Minimal Plugin', description: 'Simple helper' },
            },
          }],
        }),
        getPluginReadme: vi.fn().mockResolvedValue('# Minimal Plugin'),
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
              <MemoryRouter initialEntries={['/marketplace/installed/plugin/%40kb-labs%2Fminimal']}>
                <Routes>
                  <Route path="/marketplace/installed/:kind/:packageId" element={<InstalledPackageDetailPage />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'Minimal Plugin' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('kb marketplace install @kb-labs/minimal')).toBeDefined();
    expect(within(dialog).getByText('No extra permissions declared.')).toBeDefined();
  });
});

// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePermissions } from '@kb-labs/studio-hooks';
import type { PageContainerProps, PluginPanelContainerProps } from '@kb-labs/studio-federation';
import type { StudioPluginEntryV2, StudioRegistryV2 } from '@kb-labs/plugin-contracts';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { PluginContextPanel } from '../../components/plugin-context-panel.js';
import { ProjectContextProvider } from '../../providers/project-context-provider.js';
import { RegistryV2Provider } from '../../providers/registry-v2-provider.js';
import { PluginPageV2 } from '../plugin-page-v2.js';

const federationMocks = vi.hoisted(() => ({
  loadPageComponent: vi.fn(),
  loadPluginModule: vi.fn(),
  initFederation: vi.fn(),
}));

vi.mock('@kb-labs/studio-federation', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  // Real PageContainer behavior using mocked loadPageComponent so PageContextProvider + usePermissions() run end-to-end!
  const { PageContextProvider, ProjectScopeProvider } = await import('@kb-labs/studio-hooks');
  function MockedPageContainer({
    remoteName,
    entry,
    remoteEntryUrl,
    pageId,
    pluginId,
    permissions = [],
    projectId = null,
  }: PageContainerProps) {
    const [Comp, setComp] = React.useState<React.ComponentType | null>(null);
    React.useEffect(() => {
      let active = true;
      void federationMocks.loadPageComponent(remoteName, entry, remoteEntryUrl).then(
        (mod: { default: React.ComponentType }) => {
          if (active) {
            setComp(() => mod.default);
          }
        },
      );
      return () => {
        active = false;
      };
    }, [remoteName, entry, remoteEntryUrl]);

    if (!Comp) {
      return <div>Loading remote…</div>;
    }
    return (
      <ProjectScopeProvider projectId={projectId}>
        <PageContextProvider value={{ pageId, pluginId, config: {}, permissions }}>
          <Comp />
        </PageContextProvider>
      </ProjectScopeProvider>
    );
  }
  function MockedPluginPanelContainer({
    plugin,
    projectId,
    pathname,
    search,
    destinations,
    navigate,
    fallback,
  }: PluginPanelContainerProps) {
    const [Comp, setComp] = React.useState<React.ComponentType<{
      projectId: string | null;
      pathname: string;
      search: string;
      destinations: PluginPanelContainerProps['destinations'];
      navigate: PluginPanelContainerProps['navigate'];
    }> | null>(null);
    React.useEffect(() => {
      let active = true;
      const panelEntry = plugin.panel?.entry;
      if (panelEntry) {
        void federationMocks.loadPluginModule(
          plugin.remoteName,
          panelEntry,
          plugin.remoteEntryUrl,
        ).then((mod: {
          default: React.ComponentType<{
            projectId: string | null;
            pathname: string;
            search: string;
            destinations: PluginPanelContainerProps['destinations'];
            navigate: PluginPanelContainerProps['navigate'];
          }>;
        }) => {
          if (active) {
            setComp(() => mod.default);
          }
        });
      }
      return () => {
        active = false;
      };
    }, [plugin.remoteName, plugin.remoteEntryUrl, plugin.panel]);
    if (!Comp) {
      return <>{fallback}</>;
    }
    return (
      <ProjectScopeProvider projectId={projectId}>
        <Comp
          projectId={projectId}
          pathname={pathname}
          search={search}
          destinations={destinations}
          navigate={navigate}
        />
      </ProjectScopeProvider>
    );
  }
  return {
    ...actual,
    initFederation: federationMocks.initFederation,
    loadPageComponent: federationMocks.loadPageComponent,
    loadPluginModule: federationMocks.loadPluginModule,
    PageContainer: MockedPageContainer,
    PluginPanelContainer: MockedPluginPanelContainer,
  };
});

function ReleaseProFederatedPage() {
  const { hasPermission } = usePermissions();
  return (
    <div>
      <span>Release Pro Workspace</span>
      {hasPermission('approve-prod') && <button type="button">Approve Production</button>}
      {hasPermission('force-push') && <label>ForcePushToggle</label>}
    </div>
  );
}

function ReleaseProFederatedPanel() {
  const { hasPermission } = usePermissions();
  return (
    <div data-testid="release-pro-panel">
      <span>Panel Loaded</span>
      {hasPermission('force-push') && <span>PanelForcePushControl</span>}
    </div>
  );
}

const RELEASE_PRO_PLUGIN: StudioPluginEntryV2 = {
  pluginId: '@acme/release-pro',
  displayName: 'Release Pro',
  remoteName: 'releasePro',
  remoteEntryUrl: '/plugins/@acme/release-pro/widgets/remoteEntry.js',
  // Static page.permissions is intentionally empty — live caller permissions must come from auth.permissions!
  pages: [
    {
      id: 'release.dashboard',
      title: 'Releases',
      route: '/p/release-pro',
      entry: './ReleaseDashboard',
      permissions: [],
    },
  ],
  menus: [{ id: 'release.menu', label: 'Releases', target: 'release.dashboard' }],
  panel: {
    entry: './ReleasePanel',
  },
};

const REGISTRY_WITH_RELEASE_PRO: StudioRegistryV2 = {
  schema: 'kb.studio/2',
  schemaVersion: 2,
  generatedAt: '2026-12-22T00:00:00.000Z',
  plugins: [RELEASE_PRO_PLUGIN],
};

function makeAuth(permissions: string[], enforcePluginAccess = true): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'u-1', email: 'user@acme.test', tenantId: 'acme' },
    permissions: new Set(permissions),
    enforcePluginAccess,
    login: vi.fn(),
    logout: vi.fn(),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('PluginPageV2 & PluginContextPanel live caller permissions (ADR-0063 §5.2)', () => {
  // case: S-403.4
  // case: S-403.5
  it('passes live auth.permissions (not static page.permissions) to federated pages and resolves short capability slugs', async () => {
    federationMocks.loadPageComponent.mockResolvedValue({ default: ReleaseProFederatedPage });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: REGISTRY_WITH_RELEASE_PRO }),
      })),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // 1. dev-alice: has Tier-1 access only -> page mounts, but privileged controls stay hidden
    const aliceAuth = makeAuth(['plugin:@acme/release-pro:access']);
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={aliceAuth}>
          <RegistryV2Provider apiBaseUrl="/api/v1" projectId="project-alpha">
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/p/release-pro']}>
                <Routes>
                  <Route path="/p/*" element={<PluginPageV2 />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </RegistryV2Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    await screen.findByText('Release Pro Workspace');
    expect(screen.queryByText('ForcePushToggle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve Production' })).toBeNull();

    // 2. lead-dana: has Tier-1 access + approve-prod + force-push -> both privileged controls render
    const danaAuth = makeAuth([
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
      'plugin:@acme/release-pro:force-push',
    ]);
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={danaAuth}>
          <RegistryV2Provider apiBaseUrl="/api/v1" projectId="project-alpha">
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/p/release-pro']}>
                <Routes>
                  <Route path="/p/*" element={<PluginPageV2 />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </RegistryV2Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    await screen.findByText('ForcePushToggle');
    expect(screen.getByRole('button', { name: 'Approve Production' })).toBeDefined();

    // 3. local mode wildcard '*' -> renders privileged controls; localSimulatePermissions hides them (S-403.5)
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={makeAuth(['*'])}>
          <RegistryV2Provider apiBaseUrl="/api/v1" projectId="project-alpha">
            <ProjectContextProvider>
              <MemoryRouter initialEntries={['/p/release-pro']}>
                <Routes>
                  <Route path="/p/*" element={<PluginPageV2 />} />
                </Routes>
              </MemoryRouter>
            </ProjectContextProvider>
          </RegistryV2Provider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('ForcePushToggle')).toBeDefined();
  });

  // case: S-402.2
  it('renders ForbiddenPage (403) when switching to a project whose filtered registry omits a previously accessible plugin', async () => {
    federationMocks.loadPageComponent.mockResolvedValue({ default: ReleaseProFederatedPage });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => ({
          data: url.includes('/project-alpha/')
            ? REGISTRY_WITH_RELEASE_PRO
            : { ...REGISTRY_WITH_RELEASE_PRO, plugins: [] },
        }),
      })),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Harness({ projectId, perms }: { projectId: string; perms: string[] }) {
      return (
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuth(perms)}>
            <RegistryV2Provider apiBaseUrl="/api/v1" projectId={projectId}>
              <ProjectContextProvider>
                <MemoryRouter initialEntries={['/p/release-pro']}>
                  <Routes>
                    <Route path="/p/*" element={<PluginPageV2 />} />
                  </Routes>
                </MemoryRouter>
              </ProjectContextProvider>
            </RegistryV2Provider>
          </AuthContext.Provider>
        </QueryClientProvider>
      );
    }

    const view = render(
      <Harness projectId="project-alpha" perms={['plugin:@acme/release-pro:access']} />,
    );
    await screen.findByText('Release Pro Workspace');

    // Switch to project-beta where @acme/release-pro is omitted from /studio/registry and access is denied
    view.rerender(<Harness projectId="project-beta" perms={['workflows:write']} />);
    await waitFor(() => expect(screen.getByTestId('forbidden-page')).toBeDefined());
  });

  // case: S-403.4
  it('wraps PluginContextPanel in PageContextProvider so usePermissions() resolves short slugs inside panels', async () => {
    federationMocks.loadPluginModule.mockResolvedValue({ default: ReleaseProFederatedPanel });

    const navModel = {
      pluginId: '@acme/release-pro',
      displayName: 'Release Pro',
      section: 'other' as const,
      routes: [
        {
          key: 'release.menu',
          label: 'Releases',
          path: '/p/release-pro',
          pageId: 'release.dashboard',
        },
      ],
    };

    const view = render(
      <MemoryRouter initialEntries={['/p/release-pro']}>
        <AuthContext.Provider value={makeAuth(['plugin:@acme/release-pro:access'])}>
          <PluginContextPanel
            plugin={RELEASE_PRO_PLUGIN}
            model={navModel}
            projectId="project-alpha"
          />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await screen.findByTestId('release-pro-panel');
    expect(screen.queryByText('PanelForcePushControl')).toBeNull();

    view.rerender(
      <MemoryRouter initialEntries={['/p/release-pro']}>
        <AuthContext.Provider
          value={makeAuth([
            'plugin:@acme/release-pro:access',
            'plugin:@acme/release-pro:force-push',
          ])}
        >
          <PluginContextPanel
            plugin={RELEASE_PRO_PLUGIN}
            model={navModel}
            projectId="project-alpha"
          />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await screen.findByText('PanelForcePushControl');
  });
});

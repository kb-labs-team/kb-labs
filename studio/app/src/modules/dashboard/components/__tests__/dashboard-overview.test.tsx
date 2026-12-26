/** @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DataSources } from '@kb-labs/studio-data-client';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { AuthContext } from '../../../../auth/auth-provider';
import { DataSourcesContext } from '../../../../providers/data-sources-provider';
import { ProjectContextProvider } from '../../../../providers/project-context-provider';
import { ProjectOverviewStrip } from '../ProjectOverviewStrip';
import { InstalledAppsWidget } from '../InstalledAppsWidget';

const mocks = vi.hoisted(() => ({
  registry: {
    schema: 'kb.studio/2' as const,
    schemaVersion: 2 as const,
    generatedAt: '2026-12-25T00:00:00.000Z',
    plugins: [] as StudioRegistryV2['plugins'],
  },
  loading: false,
  error: null as Error | null,
  refreshRegistry: vi.fn(),
}));

vi.mock('../../../../providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({
    registry: mocks.registry,
    registryUrl: '/api/v1/projects/p1/rest/studio/registry',
    refreshRegistry: mocks.refreshRegistry,
    loading: mocks.loading,
    error: mocks.error,
  }),
}));

vi.mock('../../../../i18n/use-manifest-i18n', () => ({
  useManifestI18nBundle: () => ({}),
}));

function renderWithProviders(node: React.ReactNode, sources: Partial<DataSources>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{
          status: 'authenticated',
          user: { userId: 'u-1', email: 'admin@example.com', tenantId: 'local' },
          permissions: new Set(['*']),
          login: vi.fn(),
          logout: vi.fn(),
        }}>
          <DataSourcesContext.Provider value={sources as DataSources}>
            <ProjectContextProvider>{node}</ProjectContextProvider>
          </DataSourcesContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('ProjectOverviewStrip', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.registry = {
      schema: 'kb.studio/2',
      schemaVersion: 2,
      generatedAt: '2026-12-25T00:00:00.000Z',
      plugins: [],
    };
    mocks.loading = false;
    mocks.error = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('renders active project details, compact gateway health strip, and links to Projects and Observability', async () => {
    window.localStorage.setItem('kb-studio-active-project', 'prj_1');
    const listProjects = vi.fn().mockResolvedValue([
      {
        id: 'prj_1',
        name: 'kb-labs-workspace',
        path: '/workspace/kb-labs',
        status: 'active',
        declaration: 'present',
        pathExists: true,
        addedAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: null,
        stateDir: '/state/prj_1',
        runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 0 },
      },
    ]);
    const getHealth = vi.fn().mockResolvedValue({
      snapshot: {
        status: 'healthy',
        state: 'ready',
        instanceId: 'gw-1',
        uptimeSec: 3660,
        snapshot: {
          cpuPercent: 12.3,
          rssBytes: 104_857_600,
          heapUsedBytes: 52_428_800,
          eventLoopLagMs: 1.2,
          activeOperations: 0,
        },
        topOperations: [],
      },
    });

    renderWithProviders(<ProjectOverviewStrip />, {
      projects: { listProjects } as never,
      system: { getHealth } as never,
    });

    await waitFor(() => expect(screen.getByText('kb-labs-workspace')).toBeTruthy());
    expect(screen.getByText('/workspace/kb-labs')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Projects/i }).getAttribute('href')).toBe('/projects');

    const healthStrip = screen.getByTestId('dashboard-system-health');
    await waitFor(() => expect(healthStrip.textContent).toContain('healthy'));
    expect(healthStrip.textContent).toContain('1h 1m');
    expect(healthStrip.textContent).toContain('100 MB');
    expect(healthStrip.textContent).toContain('12.3%');
    expect(screen.getByRole('link', { name: /Open Observability/i }).getAttribute('href')).toBe(
      '/observability/prometheus-metrics',
    );
  });

  it('shows Unavailable honestly when gateway health snapshot is absent', async () => {
    const listProjects = vi.fn().mockResolvedValue([]);
    const getHealth = vi.fn().mockResolvedValue({});

    renderWithProviders(<ProjectOverviewStrip />, {
      projects: { listProjects } as never,
      system: { getHealth } as never,
    });

    await waitFor(() => expect(screen.getByText('No project selected')).toBeTruthy());
    const healthStrip = screen.getByTestId('dashboard-system-health');
    await waitFor(() => expect(healthStrip.textContent).toContain('Unavailable'));
    expect(healthStrip.textContent).not.toContain('0%');
  });
});

describe('InstalledAppsWidget', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.loading = false;
    mocks.error = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('lists installed UI apps with static routes and shows honest ecosystem counts', async () => {
    mocks.registry = {
      schema: 'kb.studio/2',
      schemaVersion: 2,
      generatedAt: '2026-12-25T00:00:00.000Z',
      plugins: [
        {
          pluginId: '@kb-labs/agents',
          displayName: 'Agents',
          pluginVersion: '1.2.0',
          remoteName: 'agents',
          remoteEntryUrl: '/remote.js',
          pages: [{ id: 'home', title: 'Agents', route: '/p/agents', entry: './agents.js' }],
          menus: [],
        },
        {
          pluginId: '@kb-labs/detail-only',
          displayName: 'Detail Only',
          pluginVersion: '0.1.0',
          remoteName: 'detailOnly',
          remoteEntryUrl: '/detail.js',
          pages: [{ id: 'item', title: 'Item', route: '/p/detail/:id', entry: './item.js' }],
          menus: [],
        },
      ],
    };

    const getPlugins = vi.fn().mockResolvedValue({
      manifests: [{ pluginId: '@kb-labs/agents' }, { pluginId: '@kb-labs/mind' }, { pluginId: '@kb-labs/review' }],
    });
    const listPlatformAdapters = vi.fn().mockResolvedValue([
      { id: '@kb-labs/adapters-fs', primaryKind: 'adapter' },
      { id: '@kb-labs/adapters-openai', primaryKind: 'adapter' },
    ]);

    renderWithProviders(<InstalledAppsWidget />, {
      plugins: { getPlugins } as never,
      marketplaceInventory: { listPlatformAdapters } as never,
    });

    const appLink = screen.getByRole('link', { name: /Agents/i });
    expect(appLink.getAttribute('href')).toBe('/p/agents');
    expect(screen.queryByText('Detail Only')).toBeNull();

    await waitFor(() => expect(screen.getByText('3 plugins · 2 adapters')).toBeTruthy());
    expect(screen.getByRole('link', { name: /Open Marketplace/i }).getAttribute('href')).toBe('/marketplace');
  });

  it('omits adapter count when adapters endpoint errors and shows empty state without apps', async () => {
    mocks.registry = {
      schema: 'kb.studio/2',
      schemaVersion: 2,
      generatedAt: '2026-12-25T00:00:00.000Z',
      plugins: [],
    };

    const getPlugins = vi.fn().mockResolvedValue({ manifests: [{ pluginId: '@kb-labs/mind' }] });
    const listPlatformAdapters = vi.fn().mockRejectedValue(new Error('forbidden'));

    renderWithProviders(<InstalledAppsWidget />, {
      plugins: { getPlugins } as never,
      marketplaceInventory: { listPlatformAdapters } as never,
    });

    expect(screen.getByText('No Studio apps installed for this project yet.')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('1 plugin')).toBeTruthy());
    expect(screen.queryByText(/0 adapters/)).toBeNull();
  });
});

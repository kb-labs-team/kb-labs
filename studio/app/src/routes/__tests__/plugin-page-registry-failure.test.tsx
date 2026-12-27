// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { ProjectContextProvider } from '../../providers/project-context-provider.js';
import { PluginPageV2 } from '../plugin-page-v2.js';
import { router } from '../../router.js';

const registryErrorState = vi.hoisted(() => ({
  error: new Error('500 Internal Server Error') as Error | null,
  loading: false,
  refreshRegistry: vi.fn<() => Promise<void>>(async () => undefined),
}));

vi.mock('../../providers/registry-v2-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../providers/registry-v2-provider.js')>();
  return {
    ...actual,
    RegistryV2Provider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useRegistryV2: () => ({
      registry: EMPTY_REGISTRY,
      registryUrl: '/api/v1/projects/proj-1/rest/studio/registry',
      refreshRegistry: registryErrorState.refreshRegistry,
      loading: registryErrorState.loading,
      error: registryErrorState.error,
      knownRoutes: [],
    }),
  };
});

vi.mock('../../providers/project-bootstrap-gate.js', () => ({
  ProjectBootstrapGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../providers/project-switch-loading.js', () => ({
  ProjectSwitchLoading: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../../providers/command-palette-provider.js', () => ({
  CommandPaletteProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useCommandPalette: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }),
}));

vi.mock('../../providers/data-sources-provider.js', () => ({
  useDataSources: () => ({
    observability: { listLogs: vi.fn() },
    activity: { listPending: vi.fn() },
    projects: { listProjects: vi.fn() },
    cache: { invalidateCache: vi.fn() },
  }),
}));

vi.mock('../../providers/settings-provider.js', () => ({
  useSettings: () => ({
    settings: {
      navigation: { pinnedKeys: [], placement: {}, hidden: [], expanded: [], sectionOrder: [], customSections: [] },
    },
    updateSettings: vi.fn(),
  }),
}));

vi.mock('../../hooks/use-studio-theme.js', () => ({
  useStudioTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('../../i18n/use-manifest-i18n.js', () => ({
  useManifestI18nBundle: () => ({}),
}));

vi.mock('../../components/health-banner.js', () => ({
  HealthBanner: () => null,
}));

vi.mock('../../components/shortcuts-help-modal.js', () => ({
  ShortcutsHelpModal: () => null,
}));

vi.mock('../../components/plugin-context-panel.js', () => ({
  PluginContextPanel: () => null,
  usePluginAttention: () => new Map<string, string>(),
}));

vi.mock('../../modules/activity/use-activity-navigation.js', () => ({
  useActivityNavigation: () => ({ dialog: null, openDestination: vi.fn() }),
}));

vi.mock('@kb-labs/studio-data-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/studio-data-client')>();
  return {
    ...actual,
    useNotifications: () => ({
      notifications: [],
      unreadCount: 0,
      markAsRead: vi.fn(),
      markAllAsRead: vi.fn(),
      clearAll: vi.fn(),
      clearNotification: vi.fn(),
    }),
  };
});

vi.mock('@/components/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui')>();
  return {
    ...actual,
    KBPageLayout: ({ children }: { children?: React.ReactNode }) => <div data-testid="layout-shell">{children}</div>,
  };
});

const EMPTY_REGISTRY: StudioRegistryV2 = {
  schema: 'kb.studio/2',
  schemaVersion: 2,
  generatedAt: '2026-12-26T00:00:00.000Z',
  plugins: [],
};

const mockAuthState: AuthState = {
  status: 'authenticated',
  user: { userId: 'test-user', email: 'test@example.com', tenantId: 'test-tenant' },
  permissions: new Set(['*']),
  login: async () => undefined,
  logout: async () => undefined,
};

afterEach(() => {
  cleanup();
  registryErrorState.error = new Error('500 Internal Server Error');
  registryErrorState.loading = false;
  registryErrorState.refreshRegistry.mockReset();
  registryErrorState.refreshRegistry.mockResolvedValue(undefined);
  window.localStorage.clear();
});

describe('registry failure isolation', () => {
  it('keeps built-in routes rendered when the Studio registry fails with 0 plugins', async () => {
    window.localStorage.setItem('kb-studio-active-project', 'proj-1');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const protectedRoutes = router.routes.map((route) => {
      if (!route.children) {
        return route;
      }
      return {
        ...route,
        children: route.children.map((child) =>
          child.path === '/settings'
            ? { ...child, element: <div data-testid="builtin-settings-page">Built-in settings</div> }
            : child,
        ),
      };
    });

    const memoryRouter = createMemoryRouter(protectedRoutes, { initialEntries: ['/settings'] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={mockAuthState}>
          <ProjectContextProvider>
            <RouterProvider router={memoryRouter} />
          </ProjectContextProvider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('builtin-settings-page')).toBeTruthy();
    });
    expect(screen.queryByText('Could not load Studio registry')).toBeNull();
    consoleError.mockRestore();
  });

  it('renders localized registry error state on plugin routes and handles failing retry without unhandled rejection', async () => {
    let rejectRetry: ((reason?: unknown) => void) | undefined;
    registryErrorState.refreshRegistry.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandled.push(event.reason);
    };
    window.addEventListener('unhandledrejection', onUnhandled);

    const memoryRouter = createMemoryRouter(
      [
        {
          path: '/p/*',
          element: (
            <AuthContext.Provider value={mockAuthState}>
              <ProjectContextProvider>
                <PluginPageV2 />
              </ProjectContextProvider>
            </AuthContext.Provider>
          ),
        },
      ],
      { initialEntries: ['/p/workflows/runs'] },
    );

    try {
      render(<RouterProvider router={memoryRouter} />);

      expect(screen.getByText('Could not load Studio registry')).toBeTruthy();
      expect(screen.getByText('Studio could not load plugin routes. Retry to try again.')).toBeTruthy();

      const retryButton = screen.getByRole('button', { name: 'Retry' });
      fireEvent.click(retryButton);

      expect(registryErrorState.refreshRegistry).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(retryButton.hasAttribute('disabled')).toBe(true);
      });

      await act(async () => {
        rejectRetry?.(new Error('still failing'));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(retryButton.hasAttribute('disabled')).toBe(false);
      });
      expect(screen.getByText('Could not load Studio registry')).toBeTruthy();

      // Give microtasks/rejection listeners a tick to flush.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onUnhandled);
    }
  });
});

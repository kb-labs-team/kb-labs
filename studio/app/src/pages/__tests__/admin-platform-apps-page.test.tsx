/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AdminPlatformAppsPage } from '../admin-platform-apps-page.js';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { RequirePermission } from '../../auth/guards.js';
import { HumanOnlyGuard } from '../../modules/admin/administration-page.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';

vi.mock('@/providers/data-sources-provider', () => ({
  useDataSources: () => ({ projects: {} }),
}));
vi.mock('@kb-labs/studio-data-client', () => ({
  useProjects: () => ({ data: [{ id: 'proj-alpha', name: 'Alpha' }] }),
}));

function makeAuth(overrides: Partial<Extract<AuthState, { status: 'authenticated' }>> = {}): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: 'admin-1',
      email: 'admin@kblabs.dev',
      tenantId: 'tenant-a',
      ...(overrides.user ?? {}),
    },
    permissions: overrides.permissions ?? new Set(['platform-settings:read', 'platform-settings:write']),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

describe('AdminPlatformAppsPage', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.unstubAllGlobals();
  });

  // case: S-414.1
  it('lists registered platform apps and renders an empty state when none exist', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ apps: [] });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    const { unmount } = render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminPlatformAppsPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(await screen.findByText('No platform apps')).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/auth/apps', undefined);
    unmount();

    const fetchWithApps = vi.fn().mockResolvedValueOnce({
      apps: [
        {
          appId: 'app_active123',
          name: 'billing-worker',
          tenantId: 'tenant-a',
          projectId: 'proj-alpha',
          manifestPermissions: { platform: { llm: true, cache: true } },
          createdBy: 'admin-1',
          issuedAt: 1_700_000_000_000,
          expiresAt: 1_900_000_000_000,
        },
        {
          appId: 'app_revoked456',
          name: 'legacy-sync',
          tenantId: 'tenant-a',
          projectId: '_platform',
          manifestPermissions: { platform: { storage: true } },
          createdBy: 'admin-1',
          issuedAt: 1_700_000_000_000,
          revokedAt: 1_700_100_000_000,
        },
      ],
    });
    _setAuthClientForTesting({ fetch: fetchWithApps } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminPlatformAppsPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('billing-worker')).toBeTruthy();
    expect(screen.getByText('app_active123')).toBeTruthy();
    expect(screen.getByText('proj-alpha')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('llm')).toBeTruthy();
    expect(screen.getByText('cache')).toBeTruthy();

    expect(screen.getByText('legacy-sync')).toBeTruthy();
    expect(screen.getByText('Platform-wide')).toBeTruthy();
    expect(screen.getByText('Revoked')).toBeTruthy();
    expect(screen.getByText('storage')).toBeTruthy();
  });

  // case: S-414.2
  it('registers an app with capabilities, project scope, and TTL, then reveals APP_ID, token, and Gateway snippet once', async () => {
    const createdApp = {
      appId: 'app_new789',
      name: 'indexer-bot',
      tenantId: 'tenant-a',
      projectId: 'proj-alpha',
      manifestPermissions: { platform: { llm: true, embeddings: true, cache: true } },
      createdBy: 'admin-1',
      issuedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_000_000 + 30 * 86_400_000,
    };

    const fetch = vi.fn()
      .mockResolvedValueOnce({ apps: [] })
      .mockResolvedValueOnce({ app: createdApp, token: 'kbl_app_secret_once' })
      .mockResolvedValueOnce({ apps: [createdApp] });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminPlatformAppsPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    await screen.findByText('No platform apps');

    fireEvent.change(screen.getByLabelText('App name'), { target: { value: 'indexer-bot' } });

    await act(async () => { fireEvent.mouseDown(screen.getByLabelText('Project scope')); });
    await act(async () => {
      fireEvent.click(screen.getByText('Alpha', { selector: '.ant-select-item-option-content' }));
    });

    await act(async () => { fireEvent.mouseDown(screen.getByLabelText('Token lifetime')); });
    await act(async () => {
      fireEvent.click(screen.getByText('30 days', { selector: '.ant-select-item-option-content' }));
    });

    fireEvent.click(screen.getByRole('checkbox', { name: /LLM/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Embeddings/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Cache/i }));

    fireEvent.click(screen.getByRole('button', { name: 'Register app' }));

    await waitFor(() => {
      expect(screen.getByText(/APP_ID=app_new789/)).toBeTruthy();
    });
    expect(screen.getByText(/KB_APP_TOKEN=kbl_app_secret_once/)).toBeTruthy();
    expect(screen.getByText(/Authorization: Bearer kbl_app_secret_once/)).toBeTruthy();
    expect(screen.getByText(/shown only once/i)).toBeTruthy();

    expect(fetch).toHaveBeenCalledWith('/auth/apps', expect.objectContaining({ method: 'POST' }));
    const postCall = fetch.mock.calls.find(([url, init]) => url === '/auth/apps' && init?.method === 'POST');
    expect(JSON.parse(postCall?.[1]?.body as string)).toEqual({
      name: 'indexer-bot',
      projectId: 'proj-alpha',
      permissions: {
        platform: {
          llm: true,
          embeddings: true,
          cache: true,
        },
      },
      ttlMs: 30 * 86_400_000,
    });
    expect(await screen.findByText('indexer-bot')).toBeTruthy();
  });

  // case: S-414.3
  it('revokes an active platform app through the confirmation modal', async () => {
    const app = {
      appId: 'app_rev123',
      name: 'report-runner',
      tenantId: 'tenant-a',
      projectId: '_platform',
      manifestPermissions: { platform: { analytics: true } },
      createdBy: 'admin-1',
      issuedAt: 1_700_000_000_000,
    };

    const fetch = vi.fn()
      .mockResolvedValueOnce({ apps: [app] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ apps: [{ ...app, revokedAt: 1_700_100_000_000 }] });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth()}>
        <MemoryRouter>
          <AdminPlatformAppsPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/report-runner/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));

    await waitFor(() => {
      expect(screen.getByText('Revoked')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
    expect(fetch).toHaveBeenCalledWith('/auth/apps/app_rev123/revoke', { method: 'POST' });
  });

  // case: S-414.4
  it('blocks users without platform-settings:read and blocks machine/local sessions', async () => {
    const fetch = vi.fn().mockResolvedValue({ apps: [] });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    const renderGuarded = (auth: AuthState) => render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter initialEntries={['/admin/platform/apps']}>
          <Routes>
            <Route
              path="/admin/platform/apps"
              element={(
                <HumanOnlyGuard>
                  <RequirePermission permission="platform-settings:read">
                    <AdminPlatformAppsPage />
                  </RequirePermission>
                </HumanOnlyGuard>
              )}
            />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    const noPerm = renderGuarded(makeAuth({ permissions: new Set(['projects:read']) }));
    expect(screen.getByTestId('forbidden-page')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    noPerm.unmount();

    const machine = renderGuarded(makeAuth({
      user: {
        userId: 'local-admin',
        email: 'local-admin',
        tenantId: 'local',
        namespaceId: 'local',
        accessMode: 'local',
        principalKind: 'local',
      },
      permissions: new Set(['*']),
    }));
    expect(screen.getByText('User management requires secured mode.')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    machine.unmount();

    renderGuarded(makeAuth());
    expect(await screen.findByText('No platform apps')).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/auth/apps', undefined);
  });

  // case: S-414.4
  it('hides create form and Revoke actions for platform-settings:read-only users', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({
      apps: [
        {
          appId: 'app_ro1',
          name: 'metrics-reader',
          tenantId: 'tenant-a',
          projectId: '_platform',
          manifestPermissions: { platform: { analytics: true } },
          createdBy: 'admin-1',
          issuedAt: 1_700_000_000_000,
        },
      ],
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth({ permissions: new Set(['platform-settings:read']) })}>
        <MemoryRouter>
          <AdminPlatformAppsPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(await screen.findByText('metrics-reader')).toBeTruthy();
    expect(screen.getByText(/Read-only access/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Register app' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });

  it('renders its own Platform apps title and secured-mode notice without an inline Back link in local mode', () => {
    const fetch = vi.fn().mockResolvedValue({ apps: [] });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    render(
      <AuthContext.Provider value={makeAuth({
        user: {
          userId: 'local-admin',
          email: 'local-admin',
          tenantId: 'local',
          namespaceId: 'local',
          accessMode: 'local',
          principalKind: 'local',
        },
        permissions: new Set(['*']),
      })}>
        <MemoryRouter>
          <AdminPlatformAppsPage />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Platform apps' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Secured mode required' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Back/i })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { ApiTokensPage } from '../api-tokens-page.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';

vi.mock('@/providers/data-sources-provider', () => ({
  useDataSources: () => ({ projects: {} }),
}));
vi.mock('@kb-labs/studio-data-client', () => ({
  useProjects: () => ({ data: [{ id: 'proj-alpha', name: 'Alpha' }] }),
}));

function renderTokensPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const auth: AuthState = {
    status: 'authenticated',
    user: { userId: 'u1', email: 'dev@test.com', tenantId: 'acme' },
    permissions: new Set(['projects:read']),
    login: vi.fn(),
    logout: vi.fn(),
  };
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={auth}>
        <MemoryRouter>
          <ApiTokensPage />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

describe('ApiTokensPage', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
  });
  afterEach(() => {
    _setAuthClientForTesting(null);
    vi.unstubAllGlobals();
  });

  // case: S-103.8
  it('creates a token, shows the secret once, and lists owner metadata', async () => {
    let created = false;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/tokens' && init?.method === 'POST') {
        created = true;
        return { token: 'kbl_pat_once' };
      }
      if (url === '/auth/tokens') {
        return {
          tokens: created
            ? [{ tokenId: 'tid-1', name: 'nightly CI', issuedAt: 1000, expiresAt: 2000, profileId: 'role:viewer', purpose: 'mcp' }]
            : [],
        };
      }
      if (url === '/auth/token-profiles') {
        return {
          profiles: [{ id: 'all', label: 'All' }],
          roles: [{ id: 'role:viewer', roleId: 'viewer', slug: 'viewer', title: 'Viewer', scope: 'project', permissions: ['projects:read'] }],
        };
      }
      if (url === '/v1/admin/rbac/catalog') {
        return { platformPermissions: [], plugins: [] };
      }
      return {};
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);
    renderTokensPage();
    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'nightly CI' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    await waitFor(() => expect(screen.getByText('kbl_pat_once')).toBeTruthy());
    expect(screen.getByText('nightly CI')).toBeTruthy();
    expect(screen.getByText(/expires/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/auth/tokens', expect.objectContaining({ method: 'POST' }));
    const postCall = fetch.mock.calls.find(([url, init]) => url === '/auth/tokens' && init?.method === 'POST');
    expect(JSON.parse(postCall?.[1]?.body as string)).toEqual({
      name: 'nightly CI',
      profile: 'role:viewer',
      purpose: 'mcp',
    });
  });

  it('creates a token with the selected optional expiry', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/tokens' && init?.method === 'POST') return { token: 'kbl_pat_expiring' };
      if (url === '/auth/tokens') return { tokens: [] };
      if (url === '/auth/token-profiles') return { profiles: [{ id: 'all', label: 'All' }], roles: [] };
      if (url === '/auth/permissions/catalog') return { platformPermissions: [], plugins: [] };
      return {};
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);
    renderTokensPage();
    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'deploy bot' } });
    await act(async () => { fireEvent.mouseDown(screen.getByLabelText('Expiry')); });
    await act(async () => { fireEvent.click(screen.getByText('90 days', { selector: '.ant-select-item-option-content' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    await waitFor(() => expect(screen.getByText('kbl_pat_expiring')).toBeTruthy());
    const postCall = fetch.mock.calls.find(([url, init]) => url === '/auth/tokens' && init?.method === 'POST');
    expect(JSON.parse(postCall?.[1]?.body as string)).toEqual({
      name: 'deploy bot',
      expiresInDays: 90,
      profile: 'role:viewer',
      purpose: 'mcp',
    });
  });

  it('revokes a token from the owner list', async () => {
    const token = { tokenId: 'tid-2', name: 'old CI', issuedAt: 1000, expiresAt: 2000 };
    let revoked = false;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/tokens/tid-2/revoke' && init?.method === 'POST') {
        revoked = true;
        return { ok: true };
      }
      if (url === '/auth/tokens') return { tokens: [revoked ? { ...token, revokedAt: 1500 } : token] };
      if (url === '/auth/token-profiles') return { profiles: [{ id: 'all', label: 'All' }], roles: [] };
      if (url === '/auth/permissions/catalog') return { platformPermissions: [], plugins: [] };
      return {};
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);
    renderTokensPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.getByText(/revoked/i)).toBeTruthy());
    expect(fetch).toHaveBeenCalledWith('/auth/tokens/tid-2/revoke', { method: 'POST' });
  });

  // case: S-103.10
  it('uses the grouped attenuated McpPermissionPicker when Custom scope is selected', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/tokens' && init?.method === 'POST') return { token: 'kbl_pat_custom' };
      if (url === '/auth/tokens') return { tokens: [] };
      if (url === '/auth/token-profiles') return { profiles: [{ id: 'all', label: 'All' }], roles: [] };
      if (url === '/v1/admin/rbac/catalog') {
        return {
          platformPermissions: [
            { id: 'projects:read', title: 'Read projects' },
            { id: 'iam:roles:manage', title: 'Manage roles' },
          ],
          plugins: [
            {
              pluginId: '@kb-labs/agents',
              accessPermissionId: 'plugin:@kb-labs/agents:access',
              capabilities: [{ id: 'plugin:@kb-labs/agents:run', title: 'Start agent runs' }],
            },
          ],
        };
      }
      return {};
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);
    renderTokensPage();

    fireEvent.change(screen.getByLabelText('Token name'), { target: { value: 'custom agent' } });
    const customRadio = screen.getByRole('radio', { name: 'Custom' });
    fireEvent.click(customRadio.closest('label') ?? customRadio);

    const createButton = screen.getByRole('button', { name: 'Create token' }) as HTMLButtonElement;
    expect(createButton.disabled).toBe(true);

    // Fallback catalog is attenuated to auth.permissions (`['projects:read']`), never dumping unheld admin perms.
    expect(await screen.findByText('Read projects')).toBeTruthy();
    expect(screen.queryByText('Manage roles')).toBeNull();
    expect(screen.queryByText('Agents · Start agent runs')).toBeNull();

    fireEvent.click(screen.getByText('Read projects'));
    expect(createButton.disabled).toBe(false);

    fireEvent.click(createButton);
    await waitFor(() => expect(screen.getByText('kbl_pat_custom')).toBeTruthy());
    const postCall = fetch.mock.calls.find(([url, init]) => url === '/auth/tokens' && init?.method === 'POST');
    expect(JSON.parse(postCall?.[1]?.body as string)).toEqual({
      name: 'custom agent',
      purpose: 'mcp',
      allowedPermissions: ['projects:read'],
    });
  });
});

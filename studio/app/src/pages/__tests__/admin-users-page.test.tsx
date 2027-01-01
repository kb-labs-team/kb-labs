/**
 * @vitest-environment jsdom
 *
 * Tests for AdminUsersPage (ADR-0020, Phase 2.8).
 *
 * Coverage:
 *   - Requires USERS_READ permission (shows 403 without it)
 *   - Loads user list from GET /api/auth/users
 *   - Renders user email + status
 *   - Disable button calls POST /api/auth/users/:id/disable (requires USERS_WRITE)
 *   - Enable button calls POST /api/auth/users/:id/enable
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '../../auth/guards.js';
import type { AuthState } from '../../auth/auth-provider.js';
import { AdminUsersPage } from '../admin-users-page.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import type { AuthHttpClient } from '../../auth/http-client.js';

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

const USERS = [
  { userId: 'u1', email: 'alice@test.com', tenantId: 'kb-cloud', status: 'active', role: 'member' },
  { userId: 'u2', email: 'bob@test.com', tenantId: 'kb-cloud', status: 'disabled', role: 'admin' },
];

function makeAuth(permissions: string[] = ['users:read', 'users:write', 'invites:read', 'invites:write']): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'admin', email: 'admin@test.com', tenantId: 'kb-cloud' },
    permissions: new Set(permissions),
    login: vi.fn(),
    logout: vi.fn(),
  } as AuthState;
}

function mockFetch(responses: Record<string, { status: number; body: unknown }>) {
  return vi.fn((url: string) => {
    const match = Object.entries(responses).find(([path]) => String(url) === path);
    if (!match) return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    const [, { status, body }] = match;
    return Promise.resolve({
      ok: status < 400, status,
      json: () => Promise.resolve(status < 400 ? { ok: true, data: body } : body),
    });
  });
}

function renderPage(auth = makeAuth()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AuthContext.Provider value={auth}>
          <AdminUsersPage />
        </AuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('AdminUsersPage', () => {
  it('shows 403 page when user lacks users:read permission', () => {
    renderPage(makeAuth([]));
    expect(screen.getByTestId('forbidden-page')).toBeDefined();
  });

  it('renders user list with email and status', async () => {
    vi.stubGlobal('fetch', mockFetch({ '/api/auth/users': { status: 200, body: { users: USERS } }, '/api/auth/invites': { status: 200, body: { invites: [] } } }));
    renderPage();

    await waitFor(() => expect(screen.getByRole('cell', { name: 'alice@test.com' })).toBeDefined());
    expect(screen.getByRole('cell', { name: 'alice@test.com' })).toBeDefined();
    expect(screen.getByRole('cell', { name: 'bob@test.com' })).toBeDefined();
  });

  // case: S-106.1
  it('keeps user actions and role controls in the matching table row', async () => {
    vi.stubGlobal('fetch', mockFetch({ '/api/auth/users': { status: 200, body: { users: USERS } }, '/api/auth/invites': { status: 200, body: { invites: [] } } }));
    renderPage();
    const email = await screen.findByText('alice@test.com');
    const row = email.closest('tr')!;
    expect(within(row).getByRole('combobox', { name: 'Role for alice@test.com' })).toBeDefined();
    expect(within(row).getByRole('button', { name: 'Disable' })).toBeDefined();
    expect(within(row).getByRole('button', { name: 'Copy reset link' })).toBeDefined();
  });

  // case: S-106.6
  it('saves a role change through the canonical PUT /auth/users/:id/roles endpoint', async () => {
    const mockF = mockFetch({
      '/api/auth/users': { status: 200, body: { users: USERS } },
      '/api/auth/invites': { status: 200, body: { invites: [] } },
      '/api/auth/users/u1/roles': { status: 200, body: { ok: true, roleIds: ['org-admin'] } },
    });
    vi.stubGlobal('fetch', mockF);
    renderPage();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Role for alice@test.com' })).toBeDefined());
    await act(async () => { fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Role for alice@test.com' })); });
    await act(async () => { fireEvent.click(screen.getByText('Admin', { selector: '.ant-select-item-option-content' })); });
    const roleCall = (mockF.mock.calls as unknown as Array<[unknown, RequestInit | undefined]>).find(([url]) =>
      String(url).includes('/api/auth/users/u1/roles'),
    );
    expect(roleCall).toBeDefined();
    expect(roleCall?.[1]?.method).toBe('PUT');
    expect(JSON.parse(String(roleCall?.[1]?.body))).toEqual({ roleIds: ['org-admin'] });
  });

  it('calls POST /api/auth/users/:id/disable for active user', async () => {
    const mockF = mockFetch({
      '/api/auth/users': { status: 200, body: { users: USERS } },
      '/api/auth/invites': { status: 200, body: { invites: [] } },
      '/api/auth/users/u1/disable': { status: 200, body: { ok: true } },
    });
    vi.stubGlobal('fetch', mockF);
    renderPage();

    await waitFor(() => expect(screen.getByRole('cell', { name: 'alice@test.com' })).toBeDefined());

    const disableBtn = screen.getAllByRole('button', { name: /disable/i })[0]!;
    await act(async () => { fireEvent.click(disableBtn); });
    const dialog = await screen.findByRole('dialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disable' })); });

    const disableCalls = (mockF.mock.calls as Array<[unknown]>).filter(([u]) =>
      String(u).includes('/disable'),
    );
    expect(disableCalls).toHaveLength(1);
  });

  it('calls POST /api/auth/users/:id/enable for disabled user', async () => {
    const mockF = mockFetch({
      '/api/auth/users': { status: 200, body: { users: USERS } },
      '/api/auth/invites': { status: 200, body: { invites: [] } },
      '/api/auth/users/u2/enable': { status: 200, body: { ok: true } },
    });
    vi.stubGlobal('fetch', mockF);
    renderPage();

    await waitFor(() => expect(screen.getByRole('cell', { name: 'bob@test.com' })).toBeDefined());

    const enableBtn = screen.getAllByRole('button', { name: /enable/i })[0]!;
    await act(async () => { fireEvent.click(enableBtn); });

    const enableCalls = (mockF.mock.calls as Array<[unknown]>).filter(([u]) =>
      String(u).includes('/enable'),
    );
    expect(enableCalls).toHaveLength(1);
  });

  it('copies an admin-generated reset link', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const fetch = vi.fn(async (path: string) => {
      if (path.includes('/password-reset-link')) return { resetUrl: 'https://gateway.test/reset-password/secret', expiresAt: Date.now() + 86400000 };
      if (path.includes('/auth/users')) return { users: USERS };
      return { invites: [] };
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);
    renderPage();
    await waitFor(() => expect(screen.getByRole('cell', { name: 'alice@test.com' })).toBeDefined());
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /copy reset link/i })[0]!); });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://gateway.test/reset-password/secret'));
  });

  it('shows the generated reset link without an error alert when clipboard copy fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    Object.assign(navigator, { clipboard: { writeText } });
    const fetch = vi.fn(async (path: string) => {
      if (path.includes('/password-reset-link')) return { resetUrl: 'https://gateway.test/reset-password/fallback', expiresAt: Date.now() + 86400000 };
      if (path.includes('/auth/users')) return { users: USERS };
      return { invites: [] };
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);
    const { container } = renderPage();
    await waitFor(() => expect(screen.getByRole('cell', { name: 'alice@test.com' })).toBeDefined());
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /copy reset link/i })[0]!); });
    await waitFor(() => expect(screen.getByText(/https:\/\/gateway\.test\/reset-password\/fallback/)).toBeDefined());
    expect(container.querySelector('.ant-alert-error')).toBeNull();
  });

  // case: S-400.1
  // case: S-399.9
  it('renders non-removable Owner lock badge (disabling Disable/role/reset for non-Owners) and email_collision warning', async () => {
    const richUsers = [
      {
        userId: 'u-owner',
        email: 'owner@acme.test',
        tenantId: 'acme',
        status: 'active',
        role: 'admin',
        isOwner: true,
        roles: ['system:owner'],
      },
      {
        userId: 'u-sso',
        email: 'renamed@corp.test',
        tenantId: 'acme',
        status: 'active',
        role: 'member',
        roles: [{ roleId: 'org-member', title: 'Org Member', originType: 'idp-sync' }],
        identities: [
          {
            providerId: 'corp-sso',
            externalId: 'ext-100',
            conflictStatus: 'email_collision',
          },
        ],
      },
    ];
    const fetch = vi.fn(async (path: string) => {
      if (path === '/auth/users') return { users: richUsers };
      if (path === '/auth/invites') return { invites: [] };
      return { roles: [] };
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    // Secondary org-admin (NOT Owner — no '*' permission)
    renderPage(makeAuth(['users:read', 'users:write', 'invites:read']));

    const ownerBadge = await screen.findByTestId('owner-badge-u-owner');
    expect(ownerBadge.textContent).toContain('Owner');

    const ownerCell = screen.getByText('owner@acme.test');
    const ownerRow = ownerCell.closest('tr')!;
    expect(
      within(ownerRow).getByRole('button', { name: 'Disable' }).hasAttribute('disabled'),
    ).toBe(true);
    expect(
      within(ownerRow).getByRole('button', { name: 'Copy reset link' }).hasAttribute('disabled'),
    ).toBe(true);

    // Email collision warning & external identity provider badge rendered on u-sso
    expect(screen.getByTestId('email-collision-u-sso').textContent).toContain('Email collision');
    expect(screen.getByText('corp-sso')).toBeDefined();
    expect(screen.getByText('Org Member (IdP)')).toBeDefined();
  });

  // R2-L1 & R3-H6: exact production GET /auth/users shape
  it('preserves ONLY manual custom org roles while excluding idp-sync entries using production GET /auth/users shape', async () => {
    const usersWithProductionShape = [
      {
        userId: 'u-custom',
        email: 'custom@acme.test',
        tenantId: 'acme',
        status: 'active',
        role: 'member',
        roles: ['org-member', 'role-auditor', 'role-synced'],
        roleBindings: [
          { roleId: 'org-member', originType: 'manual' },
          { roleId: 'role-auditor', originType: 'manual' },
          { roleId: 'role-synced', originType: 'idp-sync', originRef: 'grp-ops' },
        ],
        manualRoleIds: ['org-member', 'role-auditor'],
      },
      {
        userId: 'u-legacy-str',
        email: 'legacy@acme.test',
        tenantId: 'acme',
        status: 'active',
        role: 'member',
        roles: ['org-member', 'role-unknown-origin'],
      },
    ];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/auth/users') return { users: usersWithProductionShape };
      if (path === '/auth/invites') return { invites: [] };
      if (path.endsWith('/roles') && init?.method === 'PUT') {
        return { ok: true };
      }
      return { roles: [] };
    });
    _setAuthClientForTesting({ fetch } as unknown as AuthHttpClient);

    renderPage(makeAuth(['users:read', 'users:write', 'invites:read']));
    expect(await screen.findByText('role-synced (IdP)')).toBeDefined();

    // 1. Production shape preserves only manual custom role `role-auditor`, excluding `role-synced`
    const combo = await screen.findByRole('combobox', { name: 'Role for custom@acme.test' });
    await act(async () => { fireEvent.mouseDown(combo); });
    await act(async () => {
      fireEvent.click(screen.getByText('Admin', { selector: '.ant-select-item-option-content' }));
    });

    const putCall = fetch.mock.calls.find(
      ([path, init]) => path === '/auth/users/u-custom/roles' && init?.method === 'PUT',
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({
      roleIds: ['org-admin', 'role-auditor'],
    });

    // 2. String-only user.roles without manualRoleIds/roleBindings NEVER promotes unknown entries to manual grants
    const legacyCombo = await screen.findByRole('combobox', { name: 'Role for legacy@acme.test' });
    await act(async () => { fireEvent.mouseDown(legacyCombo); });
    const adminOptions = screen.getAllByText('Admin', { selector: '.ant-select-item-option-content' });
    await act(async () => {
      fireEvent.click(adminOptions[adminOptions.length - 1]!);
    });

    const legacyPutCall = fetch.mock.calls.find(
      ([path, init]) => path === '/auth/users/u-legacy-str/roles' && init?.method === 'PUT',
    );
    expect(legacyPutCall).toBeDefined();
    expect(JSON.parse(String(legacyPutCall?.[1]?.body))).toEqual({
      roleIds: ['org-admin'],
    });
  });
});

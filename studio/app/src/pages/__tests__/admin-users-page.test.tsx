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
  return render(
    <MemoryRouter>
      <AuthContext.Provider value={auth}>
        <AdminUsersPage />
      </AuthContext.Provider>
    </MemoryRouter>,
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
    const email = await screen.findByRole('cell', { name: 'alice@test.com' });
    const row = email.closest('tr')!;
    expect(within(row).getByRole('combobox', { name: 'Role for alice@test.com' })).toBeDefined();
    expect(within(row).getByRole('button', { name: 'Disable' })).toBeDefined();
    expect(within(row).getByRole('button', { name: 'Copy reset link' })).toBeDefined();
  });

  // case: S-106.6
  it('saves a role change through the role endpoint', async () => {
    const mockF = mockFetch({
      '/api/auth/users': { status: 200, body: { users: USERS } },
      '/api/auth/invites': { status: 200, body: { invites: [] } },
      '/api/auth/users/u1/role': { status: 200, body: { ok: true } },
    });
    vi.stubGlobal('fetch', mockF);
    renderPage();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Role for alice@test.com' })).toBeDefined());
    await act(async () => { fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Role for alice@test.com' })); });
    await act(async () => { fireEvent.click(screen.getByText('Admin', { selector: '.ant-select-item-option-content' })); });
    expect(mockF.mock.calls.some(([url]) => String(url).includes('/api/auth/users/u1/role'))).toBe(true);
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
});

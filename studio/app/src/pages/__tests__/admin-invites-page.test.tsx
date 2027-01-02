/**
 * @vitest-environment jsdom
 *
 * Tests for AdminInvitesPage (ADR-0020, Phase 2.8).
 *
 * Coverage:
 *   - Requires INVITES_READ permission (shows 403 without it)
 *   - Loads invite list from GET /api/auth/invites
 *   - Renders invite email
 *   - Create invite form: POST /api/auth/invites → copies activation URL to clipboard
 *   - Revoke button: POST /api/auth/invites/:id/revoke
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '../../auth/guards.js';
import type { AuthState } from '../../auth/auth-provider.js';
import { AdminInvitesPage } from '../admin-invites-page.js';

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  })));
});
afterEach(() => vi.unstubAllGlobals());

const INVITES = [
  { inviteId: 'inv-1', email: 'newuser@test.com', groupId: 'tenant-member', status: 'active', expiresAt: Date.now() + 86400000 },
];

function makeAuth(permissions: string[] = ['invites:read', 'invites:write']): AuthState {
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
          <AdminInvitesPage />
        </AuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('AdminInvitesPage', () => {
  it('shows 403 page when user lacks invites:read permission', () => {
    renderPage(makeAuth([]));
    expect(screen.getByTestId('forbidden-page')).toBeDefined();
  });

  it('renders invite list', async () => {
    vi.stubGlobal('fetch', mockFetch({ '/api/auth/invites': { status: 200, body: { invites: INVITES } } }));
    renderPage();

    await waitFor(() => expect(screen.getByText(/newuser@test\.com/i)).toBeDefined());
  });

  // case: S-106.2
  it('shows invite role, expiry and revoke action in the matching table row', async () => {
    vi.stubGlobal('fetch', mockFetch({ '/api/auth/invites': { status: 200, body: { invites: INVITES } } }));
    renderPage();
    const email = await screen.findByRole('cell', { name: 'newuser@test.com' });
    const row = email.closest('tr')!;
    expect(within(row).getByRole('cell', { name: 'Member · active' })).toBeDefined();
    const expiryTime = row.querySelector('time');
    expect(expiryTime?.getAttribute('dateTime')).toBe(new Date(INVITES[0]!.expiresAt).toISOString());
    expect(expiryTime?.textContent?.trim()).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Revoke' })).toBeDefined();
  });

  it('sends POST /api/auth/invites and shows clipboard toast on success', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const mockF = mockFetch({
      '/api/auth/invites': { status: 200, body: { invites: INVITES } },
      // POST to /api/auth/invites returns activation URL
    });
    // Override to handle POST separately
    const realMockF = vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes('/api/auth/invites') && (init as RequestInit | undefined)?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: () => Promise.resolve({ ok: true, data: { activationUrl: 'https://kb-cloud.kblabs.ru/activate/tok-xyz' } }),
        });
      }
      return mockF(url);
    });

    vi.stubGlobal('fetch', realMockF);
    renderPage();

    await waitFor(() => expect(screen.getByRole('button', { name: /Invite/i })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Invite/i }));

    await waitFor(() => expect(screen.getByLabelText(/invite email/i)).toBeDefined());

    fireEvent.change(screen.getByLabelText(/invite email/i), {
      target: { value: 'newbie@test.com' },
    });

    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /create invite form/i }));
    });

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0]?.[0]).toContain('activate/tok-xyz');
    const postCall = realMockF.mock.calls.find(([url, init]) => String(url).includes('/api/auth/invites') && (init as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse((postCall?.[1] as RequestInit).body as string)).toEqual({ email: 'newbie@test.com', role: 'member', authMode: 'password' });

    // Toast / success message
    await waitFor(() => expect(screen.getByText(/copied/i)).toBeDefined());
  });

  it('calls POST /api/auth/invites/:id/revoke on revoke click', async () => {
    const mockF = mockFetch({
      '/api/auth/invites': { status: 200, body: { invites: INVITES } },
      '/api/auth/invites/inv-1/revoke': { status: 200, body: { ok: true } },
    });
    vi.stubGlobal('fetch', mockF);
    renderPage();

    await waitFor(() => expect(screen.getByText(/newuser@test\.com/i)).toBeDefined());

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /revoke/i }));
    });
    const dialog = await screen.findByRole('dialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    });

    const revokeCalls = (mockF.mock.calls as Array<[unknown]>).filter(([u]) =>
      String(u).includes('/revoke'),
    );
    expect(revokeCalls).toHaveLength(1);
  });

  // case: S-399.1
  it('submits authMode: "sso-only" when creating a passwordless SSO invite', async () => {
    const mockF = vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes('/api/auth/invites') && init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: () => Promise.resolve({ ok: true, data: { inviteId: 'inv-sso-1' } }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, data: { invites: [] } }),
      });
    });
    vi.stubGlobal('fetch', mockF);

    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: /Invite/i })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Invite/i }));
    await waitFor(() => expect(screen.getByLabelText(/invite email/i)).toBeDefined());

    fireEvent.change(screen.getByLabelText(/invite email/i), {
      target: { value: 'new@corp.test' },
    });

    const modeSelect = screen.getByRole('combobox', { name: 'Invite auth mode' });
    await act(async () => {
      fireEvent.mouseDown(modeSelect);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByText('SSO only (passwordless)', {
          selector: '.ant-select-item-option-content',
        }),
      );
    });

    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /create invite form/i }));
    });

    const postCall = mockF.mock.calls.find(
      ([url, init]) => String(url).includes('/api/auth/invites') && init?.method === 'POST',
    );
    expect(postCall).toBeDefined();
    expect(JSON.parse(String((postCall?.[1] as RequestInit).body))).toEqual({
      email: 'new@corp.test',
      role: 'member',
      authMode: 'sso-only',
    });
    expect(await screen.findByText(/Passwordless SSO invite created/i)).toBeDefined();
  });
});

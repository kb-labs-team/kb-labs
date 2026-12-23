/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import { RecoverOwnerPage } from '../recover-owner-page.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('RecoverOwnerPage (/recover)', () => {
  // case: S-400.6
  // case: S-400.15
  it('posts recovery code solely in JSON body, refreshes auth session, and navigates to /admin/users without leaking secret in URL or errors', async () => {
    const refreshSession = vi.fn().mockResolvedValue(undefined);
    const mockAuth: AuthState = {
      status: 'anonymous',
      permissions: new Set(),
      login: vi.fn(),
      logout: vi.fn(),
      refreshSession,
    };

    const secretCode = 'rk_live_256bit_secret_code_never_leak';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/auth/recover');
      expect(url).not.toContain(secretCode);
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ code: secretCode });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: { recovered: true } }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/recover']}>
        <AuthContext.Provider value={mockAuth}>
          <Routes>
            <Route path="/recover" element={<RecoverOwnerPage />} />
            <Route path="/admin/users" element={<div data-testid="admin-users-dest">Users Admin</div>} />
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    const input = screen.getByLabelText(/recovery code/i) as HTMLInputElement;
    expect(input.getAttribute('autocomplete')).toBe('off');

    fireEvent.change(input, { target: { value: `  ${secretCode}  ` } });
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /owner recovery form/i }));
    });

    await waitFor(() => expect(refreshSession).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByTestId('admin-users-dest')).toBeDefined());
  });

  // case: S-400.6
  it('shows uniform error on invalid/expired recovery code without echoing the secret', async () => {
    const leakedCode = 'secret-recovery-value-999';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        json: async () => ({
          ok: false,
          error: {
            code: 'KB_AUTH_RECOVERY_INVALID',
            message: `Rejected ${leakedCode}`,
          },
        }),
      })),
    );

    render(
      <MemoryRouter initialEntries={['/recover']}>
        <Routes>
          <Route path="/recover" element={<RecoverOwnerPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const input = screen.getByLabelText(/recovery code/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: leakedCode } });
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /owner recovery form/i }));
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Invalid or expired recovery code');
    expect(alert.textContent).not.toContain(leakedCode);
    // Input is cleared immediately after attempt
    expect(input.value).toBe('');
  });
});

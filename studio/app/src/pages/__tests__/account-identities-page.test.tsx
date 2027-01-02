/**
 * @vitest-environment jsdom
 *
 * Tests for AccountIdentitiesPage (`S-506.14`):
 * - Consumes `#linkProof=...` hash fragment and clears it via `history.replaceState`
 * - Shows `email_collision` warning banner
 * - Disables unlink button when identity is the user's last sign-in method
 */

import * as React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext } from '../../auth/guards.js';
import type { AuthState } from '../../auth/auth-provider.js';
import { AccountIdentitiesPage } from '../account-identities-page.js';

function renderIdentities(auth: AuthState) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/account/identities']}>
        <AuthContext.Provider value={auth}>
          <AccountIdentitiesPage />
        </AuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('AccountIdentitiesPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('shows email_collision warning and disables unlink on the last remaining method', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/identities')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              identities: [
                {
                  identityId: 'id-1',
                  tenantId: 'acme',
                  userId: 'u-1',
                  providerNamespaceId: 'ns-kc',
                  providerId: 'corp-kc',
                  externalId: 'sub-1',
                  externalEmail: 'user@acme.test',
                  conflictStatus: 'email_collision',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/auth/providers')) {
        return new Response(JSON.stringify({ ok: true, data: { providers: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    });

    const auth: AuthState = {
      status: 'authenticated',
      permissions: new Set(),
      login: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      refreshSession: vi.fn().mockResolvedValue(undefined),
      user: {
        userId: 'u-1',
        email: 'user@acme.test',
        tenantId: 'acme',
        accessMode: 'secured',
        principalKind: 'human',
        hasPassword: false,
        accountWarnings: [{ code: 'email_collision' }],
      },
    };

    renderIdentities(auth);
    await waitFor(() => {
      expect(screen.getByText('corp-kc')).toBeDefined();
    });
    expect(screen.getByText(/matched your email address/i)).toBeDefined();
    const unlinkBtn = screen.getByRole('button', { name: /unlink/i }) as HTMLButtonElement;
    expect(unlinkBtn.disabled).toBe(true);
  });

  it('consumes #linkProof token from URL hash, scrubs it from history, and POSTs to /identities', async () => {
    window.history.replaceState(null, '', '/account/identities#linkProof=proof-xyz-123');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/identities') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              identityId: 'id-new',
              tenantId: 'acme',
              userId: 'u-1',
              providerNamespaceId: 'ns-kc',
              externalId: 'sub-new',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/identities')) {
        return new Response(JSON.stringify({ ok: true, data: { identities: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, data: { providers: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const auth: AuthState = {
      status: 'authenticated',
      permissions: new Set(),
      login: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn().mockResolvedValue(undefined),
      refreshSession: vi.fn().mockResolvedValue(undefined),
      user: {
        userId: 'u-1',
        email: 'user@acme.test',
        tenantId: 'acme',
        accessMode: 'secured',
        principalKind: 'human',
        hasPassword: true,
      },
    };

    renderIdentities(auth);
    await waitFor(() => {
      expect(
        fetchSpy.mock.calls.some(
          ([url, init]) =>
            String(url).includes('/auth/users/u-1/identities') &&
            init?.method === 'POST' &&
            String(init?.body).includes('proof-xyz-123'),
        ),
      ).toBe(true);
    });
    expect(window.location.hash).toBe('');
  });
});

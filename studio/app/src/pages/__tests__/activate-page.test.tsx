/**
 * @vitest-environment jsdom
 *
 * Tests for ActivatePage (ADR-0020 + `S-507.13`):
 * - Calls `POST /api/auth/invites/inspect` on mount
 * - `meta referrer="no-referrer"` present in document
 * - `password` mode: password + confirm form -> `POST /api/auth/activate` -> `window.location.replace('/')`
 * - `sso-only` mode: renders SSO buttons only -> `POST /api/auth/invites/start-sso` (zero token in redirect URL)
 * - `any` mode: renders both SSO buttons and password form
 * - Invalid/expired invite (`422`) -> shows unavailable message
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuthContext } from '../../auth/guards.js';
import type { AuthState } from '../../auth/auth-provider.js';
import { ActivatePage } from '../activate-page.js';

function makeAnonAuth(): AuthState {
  return {
    status: 'anonymous',
    permissions: new Set(),
    login: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
  } as AuthState;
}

function renderActivate(token = 'tok-abc123', auth = makeAnonAuth()) {
  return render(
    <MemoryRouter initialEntries={[`/activate/${token}`]}>
      <AuthContext.Provider value={auth}>
        <Routes>
          <Route path="/activate/:token" element={<ActivatePage />} />
          <Route path="/login" element={<div data-testid="login-page">Login</div>} />
          <Route path="/" element={<div data-testid="home-page">Home</div>} />
        </Routes>
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

function mockInviteFetch(opts: {
  inspect?: 'password' | 'sso-only' | 'any' | 'invalid';
  activate?: 'ok' | 'expired' | 'weak_password';
} = {}) {
  const inspectMode = opts.inspect ?? 'password';
  const activateResult = opts.activate ?? 'ok';

  return vi.fn((url: string, _init?: RequestInit) => {
    if (url.includes('/api/auth/invites/inspect')) {
      if (inspectMode === 'invalid') {
        return Promise.resolve({
          ok: false,
          status: 422,
          json: () => Promise.resolve({ ok: false, error: { code: 'KB_AUTH_INVALID_INVITE' } }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            data: {
              valid: true,
              authMode: inspectMode,
              emailHint: 'new@acme.test',
              allowPassword: inspectMode === 'password' || inspectMode === 'any',
              expiresAt: Date.now() + 3_600_000,
              allowedProviders:
                inspectMode === 'password'
                  ? []
                  : [{ id: 'corp-oidc', label: 'Corp SSO', kind: 'redirect', operationalState: 'operational' }],
            },
          }),
      });
    }
    if (url.includes('/api/auth/invites/start-sso')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, data: { redirectUrl: '/api/auth/oauth/corp-oidc/start' } }),
      });
    }
    if (url.includes('/api/auth/activate')) {
      if (activateResult === 'ok') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: true, data: { userId: 'u1' } }),
        });
      }
      if (activateResult === 'expired') {
        return Promise.resolve({
          ok: false,
          status: 422,
          json: () =>
            Promise.resolve({
              ok: false,
              error: {
                code: 'KB_AUTH_INVALID_INVITE',
                message: 'The invitation is invalid, expired, or already used.',
                hint: 'Request a new invite.',
                correlationId: 'invite-correlation',
              },
            }),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 400,
        json: () =>
          Promise.resolve({
            ok: false,
            error: {
              code: 'KB_RUNTIME_INPUT_INVALID',
              message: 'password_too_weak',
              hint: 'Choose a stronger password.',
              correlationId: 'password-correlation',
            },
          }),
      });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  });
}

let locationReplaceSpy: ReturnType<typeof vi.fn>;
let locationAssignSpy: ReturnType<typeof vi.fn>;

describe('ActivatePage', () => {
  beforeEach(() => {
    locationReplaceSpy = vi.fn();
    locationAssignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { replace: locationReplaceSpy, assign: locationAssignSpy },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders password and confirm password fields for password invite', async () => {
    vi.stubGlobal('fetch', mockInviteFetch({ inspect: 'password' }));
    renderActivate();
    await waitFor(() => {
      expect(screen.getByLabelText(/^password$/i)).toBeDefined();
    });
    expect(screen.getByLabelText(/confirm password/i)).toBeDefined();
  });

  it('has meta referrer=no-referrer in document head', async () => {
    vi.stubGlobal('fetch', mockInviteFetch({ inspect: 'password' }));
    renderActivate();
    const meta = document.querySelector('meta[name="referrer"]');
    expect(meta).not.toBeNull();
    expect(meta?.getAttribute('content')).toBe('no-referrer');
  });

  it('shows validation error when passwords do not match', async () => {
    vi.stubGlobal('fetch', mockInviteFetch({ inspect: 'password' }));
    renderActivate();

    await waitFor(() => expect(screen.getByLabelText(/^password$/i)).toBeDefined());
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'Secret123!' } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: 'Different!' } });

    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /activate form/i }));
    });

    expect(screen.getByText(/passwords do not match/i)).toBeDefined();
  });

  it('calls POST /api/auth/activate and reloads to / on success', async () => {
    const mockFetch = mockInviteFetch({ inspect: 'password', activate: 'ok' });
    vi.stubGlobal('fetch', mockFetch);

    renderActivate('my-token-xyz');

    await waitFor(() => expect(screen.getByLabelText(/^password$/i)).toBeDefined());
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'NewSecret123!' } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: 'NewSecret123!' } });

    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /activate form/i }));
    });

    const activateCall = mockFetch.mock.calls.find(([url]) => String(url).includes('/api/auth/activate'));
    expect(activateCall).toBeDefined();
    const body = JSON.parse((activateCall?.[1] as RequestInit)?.body as string);
    expect(body.token).toBe('my-token-xyz');
    expect(body.password).toBe('NewSecret123!');
    await waitFor(() => expect(locationReplaceSpy).toHaveBeenCalledWith('/'));
  });

  it('renders SSO button only for sso-only invite and navigates without token in URL', async () => {
    const mockFetch = mockInviteFetch({ inspect: 'sso-only' });
    vi.stubGlobal('fetch', mockFetch);

    renderActivate('sso-tok-999');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /continue with corp sso/i })).toBeDefined();
    });
    expect(screen.queryByLabelText(/^password$/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /continue with corp sso/i }));
    await waitFor(() => {
      expect(locationReplaceSpy).toHaveBeenCalledWith('/api/auth/oauth/corp-oidc/start');
    });
    expect(String(locationReplaceSpy.mock.calls[0]?.[0])).not.toContain('sso-tok-999');
  });

  it('renders both SSO and password options for any invite', async () => {
    vi.stubGlobal('fetch', mockInviteFetch({ inspect: 'any' }));
    renderActivate('any-tok-1');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /continue with corp sso/i })).toBeDefined();
    });
    expect(screen.getByLabelText(/^password$/i)).toBeDefined();
  });

  it('shows unavailable message when inspect returns 422', async () => {
    vi.stubGlobal('fetch', mockInviteFetch({ inspect: 'invalid' }));
    renderActivate('bad-tok');

    await waitFor(() => {
      expect(screen.getByText(/invalid or expired/i)).toBeDefined();
    });
  });

  it('shows server error reason for password policy violations', async () => {
    vi.stubGlobal('fetch', mockInviteFetch({ inspect: 'password', activate: 'weak_password' }));
    renderActivate();

    await waitFor(() => expect(screen.getByLabelText(/^password$/i)).toBeDefined());
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'weak' } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), { target: { value: 'weak' } });

    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: /activate form/i }));
    });

    await waitFor(() => expect(screen.getByText(/password_too_weak/i)).toBeDefined());
  });
});

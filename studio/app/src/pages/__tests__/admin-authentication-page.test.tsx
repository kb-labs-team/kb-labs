/**
 * @vitest-environment jsdom
 *
 * Tests for AdminAuthenticationPage & OwnerStepUpModal draft persistence (`S-507`, `S-362.3`):
 * - Local solo mode renders honest explanation and makes ZERO `/api/v1/admin/auth/*` calls
 * - Org-admin gets read-only view (no Add OIDC provider button)
 * - Owner sees Add OIDC provider button, preset selector, and `Test connection` checklist
 * - `savePendingAuthDraft` strips `clientSecret` / `caCertPem` before saving to `sessionStorage`
 */

import * as React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { AuthContext } from '../../auth/guards.js';
import type { AuthState } from '../../auth/auth-provider.js';
import { AdminAuthenticationPage } from '../admin-authentication-page.js';
import {
  PENDING_AUTH_DRAFT_KEY,
  clearPendingAuthDraft,
  loadPendingAuthDraft,
  savePendingAuthDraft,
} from '../../components/auth/owner-step-up-modal.js';

function makeAuth(overrides: Partial<Extract<AuthState, { status: 'authenticated' }>> & { user?: Partial<Extract<AuthState, { status: 'authenticated' }>['user']> }): AuthState {
  return {
    status: 'authenticated',
    permissions: overrides.permissions ?? new Set(),
    login: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    refreshSession: vi.fn().mockResolvedValue(undefined),
    user: {
      userId: 'u-1',
      email: 'owner@acme.test',
      tenantId: 'acme',
      accessMode: 'secured',
      principalKind: 'human',
      isOwner: true,
      hasPassword: true,
      ownerStepUpUntil: Date.now() + 10 * 60_000,
      capabilities: {
        manageRoles: true,
        manageApiTokens: true,
        manageUsers: true,
        manageSessions: true,
        viewAuthProviders: true,
        manageAuthProviders: true,
        manageIdpMappings: true,
      },
      ...overrides.user,
    },
  };
}

function renderPage(auth: AuthState) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/admin/authentication']}>
        <AuthContext.Provider value={auth}>
          <AdminAuthenticationPage />
        </AuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('AdminAuthenticationPage', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it('renders honest local-mode explanation with zero /api/v1/admin/auth/* requests (S-362.3)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), { status: 200 }),
    );
    const localAuth = makeAuth({
      permissions: new Set([PERMISSIONS.PLATFORM_SETTINGS_READ]),
      user: {
        userId: 'local-operator',
        email: 'local@kb.local',
        tenantId: 'local',
        accessMode: 'local',
        principalKind: 'local',
        isOwner: false,
        capabilities: {
          manageRoles: false,
          manageApiTokens: true,
          manageUsers: false,
          manageSessions: false,
        },
      },
    });

    renderPage(localAuth);
    expect(screen.getByTestId('auth-local-mode-card')).toBeDefined();
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes('/admin/auth/'))).toBe(false);
  });

  it('renders read-only view for org-admin without Add OIDC provider button', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/admin/auth/providers')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              configRevision: 3,
              canDisablePassword: false,
              providers: [
                {
                  id: 'email-password',
                  type: 'password',
                  displayName: 'Email & Password',
                  source: 'builtin',
                  enabled: true,
                  secretConfigured: false,
                  config: {},
                  operationalState: 'operational',
                },
                {
                  id: 'corp-oidc',
                  type: 'oidc',
                  preset: 'keycloak',
                  displayName: 'Corporate Keycloak',
                  source: 'ui',
                  enabled: true,
                  providerNamespaceId: 'ns-kc',
                  issuer: 'https://kc.acme.test/realms/main',
                  clientId: 'kb-studio',
                  secretConfigured: true,
                  secretSource: 'encrypted',
                  config: {},
                  operationalState: 'operational',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    });

    const orgAdmin = makeAuth({
      permissions: new Set([PERMISSIONS.AUTH_PROVIDERS_READ]),
      user: {
        userId: 'u-admin',
        email: 'admin@acme.test',
        tenantId: 'acme',
        isOwner: false,
        capabilities: {
          manageRoles: false,
          manageApiTokens: true,
          manageUsers: true,
          manageSessions: true,
          viewAuthProviders: true,
          manageAuthProviders: false,
          manageIdpMappings: false,
        },
      },
    });

    renderPage(orgAdmin);
    await waitFor(() => {
      expect(screen.getByText('Corporate Keycloak')).toBeDefined();
    });
    expect(screen.queryByRole('button', { name: /add oidc provider/i })).toBeNull();
    expect(screen.getByRole('button', { name: /view/i })).toBeDefined();
  });

  it('opens OIDC drawer for Owner, applies Keycloak preset, and shows test connection checklist', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/admin/auth/providers/test')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              ok: true,
              checkedAt: Date.now(),
              checks: [
                { id: 'discovery', label: 'Discovery', ok: true, message: 'Loaded metadata' },
                { id: 'jwks', label: 'JWKS keys', ok: true, message: '1 signing key found' },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/admin/auth/providers')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              configRevision: 1,
              canDisablePassword: false,
              providers: [
                {
                  id: 'email-password',
                  type: 'password',
                  displayName: 'Email & Password',
                  source: 'builtin',
                  enabled: true,
                  secretConfigured: false,
                  config: {},
                  operationalState: 'operational',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    });

    renderPage(makeAuth({ permissions: new Set([PERMISSIONS.AUTH_PROVIDERS_READ, PERMISSIONS.AUTH_PROVIDERS_MANAGE]) }));

    const addButtons = await screen.findAllByRole('button', { name: /add oidc provider/i });
    fireEvent.click(addButtons[0]!);

    await waitFor(() => {
      expect(screen.getByLabelText(/issuer url/i)).toBeDefined();
    });

    fireEvent.click(screen.getByText('Keycloak'));
    fireEvent.change(screen.getByLabelText(/issuer url/i), {
      target: { value: 'https://kc.acme.test/realms/main' },
    });
    fireEvent.change(screen.getByLabelText(/client id/i), {
      target: { value: 'kb-studio' },
    });

    fireEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await waitFor(() => {
      expect(screen.getByTestId('oidc-test-checklist')).toBeDefined();
    });
    expect(screen.getByText('Loaded metadata')).toBeDefined();
    expect(screen.getByText('1 signing key found')).toBeDefined();
  });

  it('strips clientSecret and caCertPem from sessionStorage when saving pending step-up draft', () => {
    savePendingAuthDraft({
      returnPath: '/admin/authentication',
      kind: 'oidc-create',
      draft: {
        providerId: 'corp-oidc',
        displayName: 'Corp SSO',
        issuer: 'https://idp.acme.test',
        clientSecret: 'TOP_SECRET_MUST_NOT_BE_STORED',
        caCertPem: '-----BEGIN CERTIFICATE-----SECRET-----END CERTIFICATE-----',
      },
    });

    const raw = window.sessionStorage.getItem(PENDING_AUTH_DRAFT_KEY) ?? '';
    expect(raw).not.toContain('TOP_SECRET_MUST_NOT_BE_STORED');
    expect(raw).not.toContain('BEGIN CERTIFICATE');

    const loaded = loadPendingAuthDraft();
    expect(loaded?.draft.providerId).toBe('corp-oidc');
    expect(loaded?.draft.clientSecret).toBeUndefined();
    expect(loaded?.draft.caCertPem).toBeUndefined();

    clearPendingAuthDraft();
    expect(loadPendingAuthDraft()).toBeNull();
  });

  it('switches to Group mappings tab cleanly across loading -> loaded and resolves human role titles without hook order mismatch', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/admin/auth/providers')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              configRevision: 2,
              canDisablePassword: false,
              providers: [
                {
                  id: 'corp-ldap',
                  type: '@acme/corp-ldap-auth',
                  kind: 'credentials',
                  adapterPackageId: '@acme/corp-ldap-auth',
                  issuerOrDirectoryId: 'ldap://directory.acme.internal/dc=acme,dc=local',
                  displayName: 'Acme Directory (LDAP)',
                  source: 'config',
                  enabled: true,
                  providerNamespaceId: 'ns_39dd5750-44e6-435e-85cc-993ebdb1a207',
                  secretConfigured: false,
                  caCertConfigured: false,
                  config: { requireOtp: false },
                  operationalState: 'operational',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/auth/idp-mappings')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              mappings: [
                {
                  mappingId: 'map-1',
                  providerNamespaceId: 'ns_39dd5750-44e6-435e-85cc-993ebdb1a207',
                  externalGroupId: 'ldap-engineers',
                  scopeType: 'organization',
                  projectId: '',
                  roleId: 'org-member',
                  enabled: true,
                  requireFreshClaims: false,
                  maxGroupClaimAgeMs: 3600000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/auth/roles')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              roles: [
                { roleId: 'org-member', slug: 'org-member', title: 'Organization Member', scope: 'organization' },
                { roleId: 'org-admin', slug: 'org-admin', title: 'Organization Admin', scope: 'organization' },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
    });

    renderPage(
      makeAuth({
        permissions: new Set([PERMISSIONS.AUTH_PROVIDERS_READ, PERMISSIONS.AUTH_PROVIDERS_MANAGE]),
      }),
    );

    await waitFor(() => {
      expect(screen.getByText('Acme Directory (LDAP)')).toBeDefined();
    });

    // 1. Verify Custom Auth Adapter Inspector opens when clicking non-OIDC adapter
    fireEvent.click(screen.getByText('Acme Directory (LDAP)'));
    const inspector = await screen.findByTestId('custom-adapter-inspector');
    expect(inspector.textContent).toContain('@acme/corp-ldap-auth');

    // 2. Switch to Group mappings tab and verify loading -> loaded transition + human role title
    fireEvent.click(screen.getByRole('tab', { name: /group mappings/i }));
    await waitFor(() => {
      expect(screen.getByText('ldap-engineers')).toBeDefined();
      expect(screen.getByText('Organization Member')).toBeDefined();
    });
  });
});

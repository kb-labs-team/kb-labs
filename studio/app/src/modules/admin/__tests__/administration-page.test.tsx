/** @vitest-environment jsdom */
// cases: S-362.2, S-362.3, S-362.4, S-108.2
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthContext, type AuthState } from '../../../auth/auth-provider';
import { getStudioAccess } from '../../../auth/studio-access';
import { AccountGuard, AdministrationPage, UserAdministrationGuard } from '../administration-page';

function auth(userId: string, permissions: Extract<AuthState, { status: 'authenticated' }>['permissions'], namespaceId?: string): AuthState {
  return {
    status: 'authenticated',
    user: { userId, email: userId, tenantId: 'local', ...(namespaceId !== undefined ? { namespaceId } : {}) },
    permissions,
    login: vi.fn(),
    logout: vi.fn(),
  };
}

function Location() {
  const location = useLocation();
  return <p>{location.pathname}</p>;
}

function renderPage(state: AuthState, page: React.ReactNode) {
  return render(<MemoryRouter><AuthContext.Provider value={state}>{page}</AuthContext.Provider></MemoryRouter>);
}

function renderAdministration(state: AuthState) {
  return render(
    <MemoryRouter initialEntries={['/before', '/admin']} initialIndex={1}>
      <AuthContext.Provider value={state}>
        <Routes>
          <Route path="/admin" element={<AdministrationPage />} />
          <Route path="*" element={<Location />} />
        </Routes>
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

describe('Studio administration access', () => {
  it('opens the first platform destination for local users', () => {
    const state = auth('local-admin', new Set(['platform-settings:read', 'users:read', 'invites:read']), 'local');
    expect(getStudioAccess(state)).toEqual({
      canAdminister: true,
      canViewMarketplace: false,
      canManageMarketplaceTrust: false,
      canViewPlatform: true,
      canViewMcp: true,
      canViewUsers: false,
      canViewInvites: false,
      isMachine: true,
    });
    renderAdministration(state);
    expect(screen.getByText('/admin/platform/overview')).toBeDefined();
  });

  // case: S-362.13
  it('enables Roles and API Tokens for local operator while keeping Users/Invites/Account secured-only', () => {
    const localOp: AuthState = {
      status: 'authenticated',
      user: {
        userId: 'local-admin',
        email: 'local-admin',
        tenantId: 'local',
        namespaceId: 'local',
        accessMode: 'local',
        principalKind: 'local',
        capabilities: {
          manageRoles: true,
          manageApiTokens: true,
          manageUsers: false,
          manageSessions: false,
        },
      },
      permissions: new Set(['*']),
      login: vi.fn(),
      logout: vi.fn(),
    };
    expect(getStudioAccess(localOp)).toMatchObject({
      canAdminister: true,
      canViewPlatform: true,
      canViewUsers: false,
      canViewInvites: false,
      canViewRoles: true,
      canManageRoles: true,
      canManageApiTokens: true,
      isLocalOperator: true,
      isMachine: true,
    });
  });

  it('explains secured mode before mounting local user and account pages', () => {
    const state = auth('local-admin', new Set(['users:read', 'invites:read']), 'local');
    renderPage(state, <><UserAdministrationGuard><p>User records</p></UserAdministrationGuard><AccountGuard><p>Account records</p></AccountGuard></>);
    expect(screen.getAllByText(/requires secured mode/i)).toHaveLength(2);
    expect(screen.queryByText('User records')).toBeNull();
    expect(screen.queryByText('Account records')).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Back to workspace' })).toHaveLength(2);
  });

  it('distinguishes human names from nonlocal machine identities', () => {
    const human = auth('local-admin', new Set(['users:read']));
    expect(getStudioAccess(human).isMachine).toBe(false);
    expect(getStudioAccess(human).canViewUsers).toBe(true);

    const machine = auth('automation', new Set(['platform-settings:read', 'users:read', 'invites:read']), 'team');
    expect(getStudioAccess(machine)).toEqual({
      canAdminister: true,
      canViewMarketplace: false,
      canManageMarketplaceTrust: false,
      canViewPlatform: true,
      canViewMcp: true,
      canViewUsers: false,
      canViewInvites: false,
      isMachine: true,
    });
    renderPage(machine, <><UserAdministrationGuard><p>User records</p></UserAdministrationGuard><AccountGuard><p>Account records</p></AccountGuard></>);
    expect(screen.getAllByText(/requires a human account/i)).toHaveLength(2);
    expect(screen.queryByText('User records')).toBeNull();
    expect(screen.queryByText('Account records')).toBeNull();
  });

  it('keeps members out of administration', () => {
    const member = auth('member', new Set(['projects:read']));
    renderAdministration(member);
    expect(screen.getByText('403 — Forbidden')).toBeDefined();
  });

  it('opens the first available human account destination', () => {
    const admin = auth('admin', new Set(['users:read', 'invites:read']));
    const { unmount } = renderAdministration(admin);
    expect(screen.getByText('/admin/users')).toBeDefined();
    unmount();
    renderAdministration(auth('admin', new Set(['invites:read'])));
    expect(screen.getByText('/admin/invites')).toBeDefined();
  });
});

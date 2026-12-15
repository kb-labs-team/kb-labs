/** @vitest-environment jsdom */
// cases: S-362.2, S-362.4
import { describe, expect, it, vi } from 'vitest';
import { getStudioAccess } from '../../../auth/studio-access';
import type { AuthState } from '../../../auth/auth-provider';
import { adminNavigation } from '../admin-navigation';
import { PLATFORM_ADMIN_PATHS } from '../platform-paths';
import { OBSERVABILITY_PATHS } from '../../observability/paths';

function access(permissions: Extract<AuthState, { status: 'authenticated' }>['permissions'], namespaceId?: string) {
  return getStudioAccess({
    status: 'authenticated',
    user: { userId: 'user', email: 'user', tenantId: 'tenant', ...(namespaceId ? { namespaceId } : {}) },
    permissions,
    login: vi.fn(),
    logout: vi.fn(),
  });
}

describe('Administration navigation', () => {
  it('places platform views and diagnostics in Administration for local users', () => {
    const item = adminNavigation(access(new Set(['platform-settings:read', 'users:read', 'invites:read']), 'local'));
    expect(item.key).toBe('admin');
    expect(item.path).toBeUndefined();
    expect(item.children?.map(child => child.label)).toEqual([
      'Platform overview', 'Adapters', 'Configuration', 'API routes', 'Diagnostics',
    ]);
    expect(item.children?.slice(0, 4).map(child => child.path)).toEqual([
      PLATFORM_ADMIN_PATHS.OVERVIEW, PLATFORM_ADMIN_PATHS.ADAPTERS,
      PLATFORM_ADMIN_PATHS.CONFIGURATION, PLATFORM_ADMIN_PATHS.API_ROUTES,
    ]);
    expect(item.children?.find(child => child.label === 'Diagnostics')?.children?.map(child => child.path)).toEqual([
      OBSERVABILITY_PATHS.STATE_BROKER, OBSERVABILITY_PATHS.EVENTS,
    ]);
  });

  it('shows each authorized human account destination independently', () => {
    const item = adminNavigation(access(new Set(['users:read', 'invites:read'])));
    expect(item.children?.map(child => [child.label, child.path])).toEqual([
      ['Users', '/admin/users'], ['Invites', '/admin/invites'],
    ]);
    expect(adminNavigation(access(new Set(['invites:read']))).children?.map(child => child.label)).toEqual(['Invites']);
    expect(adminNavigation(access(new Set(['users:read', 'invites:read']), 'local')).children).toEqual([]);
  });
});

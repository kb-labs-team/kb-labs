/** @vitest-environment jsdom */
// cases: S-362.2, S-362.4, S-362.13
import { describe, expect, it, vi } from 'vitest';
import { getStudioAccess } from '../../../auth/studio-access';
import type { AuthState } from '../../../auth/auth-provider';
import { adminNavigation } from '../admin-navigation';
import { PLATFORM_ADMIN_PATHS } from '../platform-paths';
import { OBSERVABILITY_PATHS } from '../../observability/paths';

function access(
  permissions: Extract<AuthState, { status: 'authenticated' }>['permissions'],
  options?: { namespaceId?: string; localOperator?: boolean; manageRoles?: boolean; manageApiTokens?: boolean },
) {
  const isLocal = options?.localOperator;
  return getStudioAccess({
    status: 'authenticated',
    user: {
      userId: 'user',
      email: 'user',
      tenantId: isLocal ? 'local' : 'tenant',
      ...(options?.namespaceId ? { namespaceId: options.namespaceId } : {}),
      ...(isLocal
        ? {
            accessMode: 'local' as const,
            principalKind: 'local' as const,
            capabilities: {
              manageRoles: options?.manageRoles ?? true,
              manageApiTokens: options?.manageApiTokens ?? true,
              manageUsers: false,
              manageSessions: false,
            },
          }
        : {}),
    },
    permissions,
    login: vi.fn(),
    logout: vi.fn(),
  });
}

describe('Administration navigation', () => {
  it('places platform views, Team & Access (without Platform apps in local mode), and Diagnostics in Administration for local operators', () => {
    const item = adminNavigation(
      access(new Set(['platform-settings:read', 'users:read', 'invites:read']), {
        namespaceId: 'local',
        localOperator: true,
        manageRoles: true,
        manageApiTokens: true,
      }),
    );
    expect(item.key).toBe('admin');
    expect(item.path).toBeUndefined();
    expect(item.children?.map(child => child.label)).toEqual([
      'Overview', 'Adapters', 'MCP & Agents', 'Connections', 'Execution & Nodes', 'Quotas & limits', 'Team & Access', 'Diagnostics',
    ]);
    expect(item.children?.slice(0, 6).map(child => child.path)).toEqual([
      PLATFORM_ADMIN_PATHS.OVERVIEW,
      PLATFORM_ADMIN_PATHS.ADAPTERS,
      PLATFORM_ADMIN_PATHS.MCP,
      PLATFORM_ADMIN_PATHS.CONNECTIONS,
      PLATFORM_ADMIN_PATHS.NODES,
      PLATFORM_ADMIN_PATHS.QUOTAS,
    ]);

    const accessGroup = item.children?.find(child => child.key === 'admin-access');
    expect(accessGroup?.type).toBe('group');
    expect(accessGroup?.children?.map(child => [child.label, child.path])).toEqual([
      ['Roles & permissions', '/admin/roles'],
    ]);
    // Platform apps is hidden in local mode
    expect(accessGroup?.children?.some(child => child.path === PLATFORM_ADMIN_PATHS.APPS)).toBe(false);

    const diagnosticsGroup = item.children?.find(child => child.key === 'admin-diagnostics');
    expect(diagnosticsGroup?.type).toBe('group');
    expect(diagnosticsGroup?.children?.map(child => child.path)).toEqual([
      OBSERVABILITY_PATHS.STATE_BROKER,
      PLATFORM_ADMIN_PATHS.CONFIGURATION,
      PLATFORM_ADMIN_PATHS.API_ROUTES,
      PLATFORM_ADMIN_PATHS.UPDATES,
    ]);
    expect(diagnosticsGroup?.children?.some(child => child.key === 'admin-system-events')).toBe(false);
  });

  it('shows People, Roles & permissions, and Platform apps inside Team & Access for secured human admins and omits API tokens', () => {
    const item = adminNavigation(access(new Set(['users:read', 'invites:read', 'iam:roles:manage', 'platform-settings:read'])));
    const accessGroup = item.children?.find(child => child.key === 'admin-access');
    expect(accessGroup?.type).toBe('group');
    expect(accessGroup?.children?.map(child => [child.label, child.path])).toEqual([
      ['People', '/admin/users'],
      ['Roles & permissions', '/admin/roles'],
      ['Platform apps', PLATFORM_ADMIN_PATHS.APPS],
    ]);
    expect(item.children?.flatMap(c => [c, ...(c.children ?? [])]).some(c => c.path === '/account/tokens')).toBe(false);

    const invitesOnly = adminNavigation(access(new Set(['invites:read'])));
    expect(
      invitesOnly.children?.find(child => child.key === 'admin-access')?.children?.map(child => [child.label, child.path]),
    ).toEqual([['People', '/admin/invites']]);
    expect(adminNavigation(access(new Set(['users:read', 'invites:read']), { namespaceId: 'local' })).children).toEqual([]);
  });

  it('localizes group and item labels in Russian', () => {
    const item = adminNavigation(
      access(new Set(['platform-settings:read']), { namespaceId: 'local', localOperator: true, manageRoles: true }),
      'ru',
    );
    expect(item.children?.find(child => child.key === 'admin-access')?.label).toBe('Команда и доступ');
    expect(item.children?.find(child => child.key === 'admin-access')?.children?.map(c => c.label)).toEqual(['Роли и права']);
    expect(item.children?.find(child => child.key === 'admin-diagnostics')?.label).toBe('Диагностика');
    expect(item.children?.find(child => child.key === 'admin-platform-quotas')?.label).toBe('Квоты и лимиты');
  });

  it('localizes Execution & Nodes label in Russian', () => {
    const item = adminNavigation(access(new Set(['platform-settings:read']), { namespaceId: 'local' }), 'ru');
    const nodes = item.children?.find(child => child.key === 'admin-platform-nodes');
    expect(nodes?.label).toBe('Выполнение и ноды');
  });
});

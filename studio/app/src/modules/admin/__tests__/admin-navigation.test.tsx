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
  it('places platform views, Access group (Roles), and Diagnostics group separately in Administration for local operators', () => {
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
      'Platform overview', 'Nodes', 'Adapters', 'MCP servers', 'Configuration', 'API routes', 'Platform apps', 'Connections', 'Access', 'Diagnostics',
    ]);
    expect(item.children?.slice(0, 8).map(child => child.path)).toEqual([
      PLATFORM_ADMIN_PATHS.OVERVIEW, PLATFORM_ADMIN_PATHS.NODES, PLATFORM_ADMIN_PATHS.ADAPTERS,
      PLATFORM_ADMIN_PATHS.MCP, PLATFORM_ADMIN_PATHS.CONFIGURATION, PLATFORM_ADMIN_PATHS.API_ROUTES,
      PLATFORM_ADMIN_PATHS.APPS, PLATFORM_ADMIN_PATHS.CONNECTIONS,
    ]);

    const accessGroup = item.children?.find(child => child.key === 'admin-access');
    expect(accessGroup?.type).toBe('group');
    expect(accessGroup?.children?.map(child => [child.label, child.path])).toEqual([
      ['Roles', '/admin/roles'],
    ]);

    const diagnosticsGroup = item.children?.find(child => child.key === 'admin-diagnostics');
    expect(diagnosticsGroup?.type).toBe('group');
    expect(diagnosticsGroup?.children?.map(child => child.path)).toEqual([
      OBSERVABILITY_PATHS.STATE_BROKER, OBSERVABILITY_PATHS.EVENTS,
    ]);
  });

  it('shows each authorized human account destination inside Access and omits API tokens', () => {
    const item = adminNavigation(access(new Set(['users:read', 'invites:read', 'iam:roles:manage'])));
    const accessGroup = item.children?.find(child => child.key === 'admin-access');
    expect(accessGroup?.type).toBe('group');
    expect(accessGroup?.children?.map(child => [child.label, child.path])).toEqual([
      ['Users', '/admin/users'],
      ['Roles', '/admin/roles'],
      ['Invites', '/admin/invites'],
    ]);
    expect(item.children?.flatMap(c => [c, ...(c.children ?? [])]).some(c => c.path === '/account/tokens')).toBe(false);

    const invitesOnly = adminNavigation(access(new Set(['invites:read'])));
    expect(invitesOnly.children?.find(child => child.key === 'admin-access')?.children?.map(child => child.label)).toEqual(['Invites']);
    expect(adminNavigation(access(new Set(['users:read', 'invites:read']), { namespaceId: 'local' })).children).toEqual([]);
  });

  it('localizes group and item labels in Russian', () => {
    const item = adminNavigation(
      access(new Set(['platform-settings:read']), { namespaceId: 'local', localOperator: true, manageRoles: true }),
      'ru',
    );
    expect(item.children?.find(child => child.key === 'admin-access')?.label).toBe('Доступ');
    expect(item.children?.find(child => child.key === 'admin-access')?.children?.map(c => c.label)).toEqual(['Роли']);
    expect(item.children?.find(child => child.key === 'admin-diagnostics')?.label).toBe('Диагностика');
  });

  it('provides concise Russian shortLabel for Nodes to prevent sidebar truncation', () => {
    const item = adminNavigation(access(new Set(['platform-settings:read']), { namespaceId: 'local' }), 'ru');
    const nodes = item.children?.find(child => child.key === 'admin-platform-nodes');
    expect(nodes?.label).toBe('Вычислительные ноды');
    expect(nodes?.shortLabel).toBe('Ноды');
  });
});

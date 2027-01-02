import { UIIcon } from '@kb-labs/studio-ui-kit';
import type { getStudioAccess } from '@/auth/studio-access';
import type { NavigationItem } from '@/components/ui';
import { OBSERVABILITY_PATHS } from '../observability/paths';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import enAdmin from '@/i18n/locales/en/admin.json';
import ruAdmin from '@/i18n/locales/ru/admin.json';

export function adminNavigation(
  access: ReturnType<typeof getStudioAccess>,
  locale: 'en' | 'ru' = 'en',
): NavigationItem {
  const dict = locale === 'ru' ? ruAdmin.navigation : enAdmin.navigation;
  const children: NavigationItem[] = [];

  if (access.canViewPlatform) {
    children.push(
      { key: 'admin-platform-overview', label: dict.overview, path: PLATFORM_ADMIN_PATHS.OVERVIEW, icon: <UIIcon name="circle-gauge" size="base" /> },
      { key: 'admin-platform-adapters', label: dict.adapters, path: PLATFORM_ADMIN_PATHS.ADAPTERS, icon: <UIIcon name="boxes" size="base" /> },
      { key: 'admin-platform-mcp', label: dict.mcpAndAgents, path: PLATFORM_ADMIN_PATHS.MCP, icon: <UIIcon name="plug" size="base" /> },
      { key: 'admin-platform-connections', label: dict.connections, path: PLATFORM_ADMIN_PATHS.CONNECTIONS, icon: <UIIcon name="webhook" size="base" /> },
      {
        key: 'admin-platform-nodes',
        label: dict.executionAndNodes,
        path: PLATFORM_ADMIN_PATHS.NODES,
        icon: <UIIcon name="server" size="base" />,
      },
    );
  } else if (access.canViewMcp) {
    children.push(
      { key: 'admin-platform-mcp', label: dict.mcpAndAgents, path: PLATFORM_ADMIN_PATHS.MCP, icon: <UIIcon name="plug" size="base" /> },
    );
  }

  if (access.canViewQuotas) {
    children.push({
      key: 'admin-platform-quotas',
      label: dict.quotasAndLimits,
      path: PLATFORM_ADMIN_PATHS.QUOTAS,
      icon: <UIIcon name="sliders-horizontal" size="base" />,
    });
  }

  const accessChildren: NavigationItem[] = [];
  if (access.canViewAudit) {
    accessChildren.push({
      key: 'admin-audit',
      label: dict.audit,
      path: '/admin/audit',
      icon: <UIIcon name="scroll-text" size="base" />,
    });
  }
  if (access.canViewUsers || access.canViewInvites) {
    accessChildren.push({
      key: 'admin-users',
      label: dict.people,
      path: access.canViewUsers ? '/admin/users' : '/admin/invites',
      icon: <UIIcon name="users" size="base" />,
    });
  }
  if (access.canViewRoles) {
    accessChildren.push({
      key: 'admin-roles',
      label: dict.rolesAndPermissions,
      path: '/admin/roles',
      icon: <UIIcon name="shield-check" size="base" />,
    });
  }
  if (access.canViewAuthProviders || access.canManageIdpMappings) {
    accessChildren.push({
      key: 'admin-authentication',
      label: dict.authentication ?? 'Authentication',
      path: '/admin/authentication',
      icon: <UIIcon name="lock" size="base" />,
    });
  }
  if (access.canViewPlatform && !access.isLocalOperator && !access.isMachine) {
    accessChildren.push({
      key: 'admin-platform-apps',
      label: dict.platformApps,
      path: PLATFORM_ADMIN_PATHS.APPS,
      icon: <UIIcon name="key" size="base" />,
    });
  }
  if (accessChildren.length > 0) {
    children.push({
      key: 'admin-access',
      type: 'group',
      label: dict.teamAndAccess,
      children: accessChildren,
    });
  }

  if (access.canViewPlatform) {
    children.push({
      key: 'admin-diagnostics',
      type: 'group',
      label: dict.diagnostics,
      icon: <UIIcon name="activity" size="base" />,
      children: [
        { key: 'admin-state-broker', label: 'State Broker', path: OBSERVABILITY_PATHS.STATE_BROKER, icon: <UIIcon name="radio" size="base" /> },
        { key: 'admin-platform-configuration', label: dict.configuration, path: PLATFORM_ADMIN_PATHS.CONFIGURATION, icon: <UIIcon name="file-json" size="base" /> },
        { key: 'admin-api-routes', label: dict.apiRoutes, path: PLATFORM_ADMIN_PATHS.API_ROUTES, icon: <UIIcon name="list-tree" size="base" /> },
        { key: 'admin-updates', label: dict.updates, path: PLATFORM_ADMIN_PATHS.UPDATES, icon: <UIIcon name="download" size="base" /> },
      ],
    });
  }

  return { key: 'admin', label: dict.administration, children };
}

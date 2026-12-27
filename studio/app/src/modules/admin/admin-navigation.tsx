import { Activity, Boxes, CircleGauge, ClipboardList, FileJson, KeyRound, ListTree, Plug, Radio, Server, ShieldCheck, Users, Webhook } from 'lucide-react';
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
      { key: 'admin-platform-overview', label: dict.overview, path: PLATFORM_ADMIN_PATHS.OVERVIEW, icon: <CircleGauge size={16} /> },
      { key: 'admin-platform-adapters', label: dict.adapters, path: PLATFORM_ADMIN_PATHS.ADAPTERS, icon: <Boxes size={16} /> },
      { key: 'admin-platform-mcp', label: dict.mcpAndAgents, path: PLATFORM_ADMIN_PATHS.MCP, icon: <Plug size={16} /> },
      { key: 'admin-platform-connections', label: dict.connections, path: PLATFORM_ADMIN_PATHS.CONNECTIONS, icon: <Webhook size={16} /> },
      {
        key: 'admin-platform-nodes',
        label: dict.executionAndNodes,
        path: PLATFORM_ADMIN_PATHS.NODES,
        icon: <Server size={16} />,
      },
    );
  } else if (access.canViewMcp) {
    children.push(
      { key: 'admin-platform-mcp', label: dict.mcpAndAgents, path: PLATFORM_ADMIN_PATHS.MCP, icon: <Plug size={16} /> },
    );
  }

  const accessChildren: NavigationItem[] = [];
  if (access.canViewUsers || access.canViewInvites) {
    accessChildren.push({
      key: 'admin-users',
      label: dict.people,
      path: access.canViewUsers ? '/admin/users' : '/admin/invites',
      icon: <Users size={16} />,
    });
  }
  if (access.canViewRoles) {
    accessChildren.push({
      key: 'admin-roles',
      label: dict.rolesAndPermissions,
      path: '/admin/roles',
      icon: <ShieldCheck size={16} />,
    });
  }
  if (access.canViewPlatform && !access.isLocalOperator && !access.isMachine) {
    accessChildren.push({
      key: 'admin-platform-apps',
      label: dict.platformApps,
      path: PLATFORM_ADMIN_PATHS.APPS,
      icon: <KeyRound size={16} />,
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
      icon: <Activity size={16} />,
      children: [
        { key: 'admin-system-events', label: dict.systemEvents, path: OBSERVABILITY_PATHS.EVENTS, icon: <ClipboardList size={16} /> },
        { key: 'admin-state-broker', label: 'State Broker', path: OBSERVABILITY_PATHS.STATE_BROKER, icon: <Radio size={16} /> },
        { key: 'admin-platform-configuration', label: dict.configuration, path: PLATFORM_ADMIN_PATHS.CONFIGURATION, icon: <FileJson size={16} /> },
        { key: 'admin-api-routes', label: dict.apiRoutes, path: PLATFORM_ADMIN_PATHS.API_ROUTES, icon: <ListTree size={16} /> },
      ],
    });
  }

  return { key: 'admin', label: dict.administration, children };
}

import { Activity, Boxes, CircleGauge, ClipboardList, FileJson, KeyRound, ListTree, Mail, Plug, Radio, Server, ShieldCheck, Users, Webhook } from 'lucide-react';
import type { getStudioAccess } from '@/auth/studio-access';
import type { NavigationItem } from '@/components/ui';
import { OBSERVABILITY_PATHS } from '../observability/paths';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';

export function adminNavigation(
  access: ReturnType<typeof getStudioAccess>,
  locale: 'en' | 'ru' = 'en',
): NavigationItem {
  const ru = locale === 'ru';
  const children: NavigationItem[] = [];

  if (access.canViewPlatform) {
    children.push(
      { key: 'admin-platform-overview', label: ru ? 'Обзор платформы' : 'Platform overview', path: PLATFORM_ADMIN_PATHS.OVERVIEW, icon: <CircleGauge size={16} /> },
      {
        key: 'admin-platform-nodes',
        label: ru ? 'Вычислительные ноды' : 'Nodes',
        shortLabel: ru ? 'Ноды' : 'Nodes',
        path: PLATFORM_ADMIN_PATHS.NODES,
        icon: <Server size={16} />,
      },
      { key: 'admin-platform-adapters', label: ru ? 'Адаптеры' : 'Adapters', path: PLATFORM_ADMIN_PATHS.ADAPTERS, icon: <Boxes size={16} /> },
      { key: 'admin-platform-mcp', label: ru ? 'MCP-серверы' : 'MCP servers', path: PLATFORM_ADMIN_PATHS.MCP, icon: <Plug size={16} /> },
      { key: 'admin-platform-configuration', label: ru ? 'Конфигурация' : 'Configuration', path: PLATFORM_ADMIN_PATHS.CONFIGURATION, icon: <FileJson size={16} /> },
      { key: 'admin-api-routes', label: ru ? 'API-маршруты' : 'API routes', path: PLATFORM_ADMIN_PATHS.API_ROUTES, icon: <ListTree size={16} /> },
      { key: 'admin-platform-apps', label: ru ? 'Приложения' : 'Platform apps', path: PLATFORM_ADMIN_PATHS.APPS, icon: <KeyRound size={16} /> },
      { key: 'admin-platform-connections', label: ru ? 'Подключения' : 'Connections', path: PLATFORM_ADMIN_PATHS.CONNECTIONS, icon: <Webhook size={16} /> },
    );
  } else if (access.canViewMcp) {
    children.push(
      { key: 'admin-platform-mcp', label: ru ? 'MCP-серверы' : 'MCP servers', path: PLATFORM_ADMIN_PATHS.MCP, icon: <Plug size={16} /> },
    );
  }

  const accessChildren: NavigationItem[] = [];
  if (access.canViewUsers) {
    accessChildren.push({ key: 'admin-users', label: ru ? 'Пользователи' : 'Users', path: '/admin/users', icon: <Users size={16} /> });
  }
  if (access.canViewRoles) {
    accessChildren.push({ key: 'admin-roles', label: ru ? 'Роли' : 'Roles', path: '/admin/roles', icon: <ShieldCheck size={16} /> });
  }
  if (access.canViewInvites) {
    accessChildren.push({ key: 'admin-invites', label: ru ? 'Приглашения' : 'Invites', path: '/admin/invites', icon: <Mail size={16} /> });
  }
  if (accessChildren.length > 0) {
    children.push({
      key: 'admin-access',
      type: 'group',
      label: ru ? 'Доступ' : 'Access',
      children: accessChildren,
    });
  }

  if (access.canViewPlatform) {
    children.push({
      key: 'admin-diagnostics',
      type: 'group',
      label: ru ? 'Диагностика' : 'Diagnostics',
      icon: <Activity size={16} />,
      children: [
        { key: 'admin-state-broker', label: 'State Broker', path: OBSERVABILITY_PATHS.STATE_BROKER, icon: <Radio size={16} /> },
        { key: 'admin-system-events', label: ru ? 'Системные события' : 'System Events', path: OBSERVABILITY_PATHS.EVENTS, icon: <ClipboardList size={16} /> },
      ],
    });
  }

  return { key: 'admin', label: ru ? 'Администрирование' : 'Administration', children };
}

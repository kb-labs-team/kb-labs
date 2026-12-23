import { Activity, Boxes, CircleGauge, ClipboardList, FileJson, ListTree, Mail, Radio, ShieldCheck, Users } from 'lucide-react';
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
      { key: 'admin-platform-adapters', label: ru ? 'Адаптеры' : 'Adapters', path: PLATFORM_ADMIN_PATHS.ADAPTERS, icon: <Boxes size={16} /> },
      { key: 'admin-platform-configuration', label: ru ? 'Конфигурация' : 'Configuration', path: PLATFORM_ADMIN_PATHS.CONFIGURATION, icon: <FileJson size={16} /> },
      { key: 'admin-api-routes', label: ru ? 'API-маршруты' : 'API routes', path: PLATFORM_ADMIN_PATHS.API_ROUTES, icon: <ListTree size={16} /> },
      {
        key: 'admin-diagnostics', label: ru ? 'Диагностика' : 'Diagnostics', icon: <Activity size={16} />,
        children: [
          { key: 'admin-state-broker', label: 'State Broker', path: OBSERVABILITY_PATHS.STATE_BROKER, icon: <Radio size={16} /> },
          { key: 'admin-system-events', label: ru ? 'Системные события' : 'System Events', path: OBSERVABILITY_PATHS.EVENTS, icon: <ClipboardList size={16} /> },
        ],
      },
    );
  }
  if (access.canViewUsers) {
    children.push({ key: 'admin-users', label: ru ? 'Пользователи' : 'Users', path: '/admin/users', icon: <Users size={16} /> });
  }
  if (access.canViewRoles) {
    children.push({ key: 'admin-roles', label: ru ? 'Роли' : 'Roles', path: '/admin/roles', icon: <ShieldCheck size={16} /> });
  }
  if (access.canViewInvites) {
    children.push({ key: 'admin-invites', label: ru ? 'Приглашения' : 'Invites', path: '/admin/invites', icon: <Mail size={16} /> });
  }
  return { key: 'admin', label: ru ? 'Администрирование' : 'Administration', children };
}

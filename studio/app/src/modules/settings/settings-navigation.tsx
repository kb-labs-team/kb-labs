import { KeyRound, ListTree, Lock, Monitor, Plug, SlidersHorizontal, Users } from 'lucide-react';
import type { StudioAccess } from '@/auth/studio-access';
import type { NavigationItem } from '@/components/ui';
import { settingsNavigation } from './routes';

export type SettingsTranslateFn = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
  fallback?: string,
) => string;

export function buildSettingsNavigation(options: {
  access: StudioAccess;
  canManageProjectAccess: boolean;
  t: SettingsTranslateFn;
}): NavigationItem {
  const { access, canManageProjectAccess, t } = options;

  const children: NavigationItem[] = [
    { key: 'general', path: '/settings', label: t('nav.settingsTabs.general', undefined, 'General'), icon: <SlidersHorizontal size={16} /> },
    { key: 'navigation', path: '/settings/navigation', label: t('nav.settingsTabs.navigation', undefined, 'Navigation'), icon: <ListTree size={16} /> },
  ];

  const accountChildren: NavigationItem[] = [];
  if (access.canManageApiTokens) {
    accountChildren.push({
      key: 'account-tokens',
      path: '/account/tokens',
      label: t('nav.settingsTabs.apiTokens', undefined, 'API tokens'),
      icon: <KeyRound size={16} />,
    });
  }
  if (access.canManagePersonalConnections) {
    accountChildren.push({
      key: 'account-connections',
      path: '/account/connections',
      label: t('nav.settingsTabs.personalMcp', undefined, 'Personal MCP servers'),
      icon: <Plug size={16} />,
    });
  }
  if (!access.isMachine && !access.isLocalOperator) {
    accountChildren.push(
      {
        key: 'account-sessions',
        path: '/account/sessions',
        label: t('nav.settingsTabs.sessions', undefined, 'Sessions'),
        icon: <Monitor size={16} />,
      },
      {
        key: 'account-password',
        path: '/account/password',
        label: t('nav.settingsTabs.password', undefined, 'Password'),
        icon: <Lock size={16} />,
      },
    );
  }
  if (accountChildren.length > 0) {
    children.push({
      key: 'settings-account',
      type: 'group',
      label: t('nav.settingsGroups.account', undefined, 'Account'),
      children: accountChildren,
    });
  }

  if (canManageProjectAccess && !access.isMachine) {
    children.push({
      key: 'settings-project',
      type: 'group',
      label: t('nav.settingsGroups.project', undefined, 'Project'),
      children: [
        {
          key: 'project-access',
          path: '/settings/access',
          label: t('nav.settingsTabs.projectAccess', undefined, 'Project access'),
          icon: <Users size={16} />,
        },
      ],
    });
  }

  return {
    ...settingsNavigation,
    label: t('nav.settings', undefined, 'Settings'),
    path: undefined,
    children,
  };
}

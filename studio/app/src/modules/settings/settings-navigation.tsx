import { UIIcon } from '@kb-labs/studio-ui-kit';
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
    { key: 'general', path: '/settings', label: t('nav.settingsTabs.general', undefined, 'General'), icon: <UIIcon name="sliders-horizontal" size="base" /> },
    { key: 'navigation', path: '/settings/navigation', label: t('nav.settingsTabs.navigation', undefined, 'Navigation'), icon: <UIIcon name="list-tree" size="base" /> },
  ];

  const accountChildren: NavigationItem[] = [];
  if (access.canManageApiTokens) {
    accountChildren.push({
      key: 'account-tokens',
      path: '/account/tokens',
      label: t('nav.settingsTabs.apiTokens', undefined, 'API tokens'),
      icon: <UIIcon name="key" size="base" />,
    });
  }
  if (access.canManagePersonalConnections) {
    accountChildren.push({
      key: 'account-connections',
      path: '/account/connections',
      label: t('nav.settingsTabs.personalMcp', undefined, 'Personal MCP servers'),
      icon: <UIIcon name="plug" size="base" />,
    });
  }
  if (!access.isMachine && !access.isLocalOperator) {
    accountChildren.push(
      {
        key: 'account-quotas',
        path: '/account/quotas',
        label: t('nav.settingsTabs.usageAndLimits', undefined, 'My usage & limits'),
        icon: <UIIcon name="circle-gauge" size="base" />,
      },
      {
        key: 'account-sessions',
        path: '/account/sessions',
        label: t('nav.settingsTabs.sessions', undefined, 'Sessions'),
        icon: <UIIcon name="monitor" size="base" />,
      },
      {
        key: 'account-identities',
        path: '/account/identities',
        label: t('nav.settingsTabs.signInMethods', undefined, 'Sign-in methods'),
        icon: <UIIcon name="shield-check" size="base" />,
      },
      {
        key: 'account-password',
        path: '/account/password',
        label: t('nav.settingsTabs.password', undefined, 'Password'),
        icon: <UIIcon name="lock" size="base" />,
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
          icon: <UIIcon name="users" size="base" />,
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

/**
 * @module @kb-labs/studio-app/utils/commands
 * Command registry for the Studio command palette.
 */

import { createElement, type ReactNode } from 'react';
import { UIIcon } from '@kb-labs/studio-ui-kit';
import { formatShortcut } from './hotkeys';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import type { getStudioAccess } from '@/auth/studio-access';
import { OBSERVABILITY_PATHS } from '@/modules/observability/paths';
import { PLATFORM_ADMIN_PATHS } from '@/modules/admin/platform-paths';
import { AVAILABLE_ICONS } from '@/components/ui/icons';
import type { SearchableItem } from '@/components/ui';
import { canOpenPluginPage, type PluginAccessOptions } from './plugin-access';

export type CommandCategory = 'navigation' | 'action' | 'setting';

export interface Command {
  id: string;
  title: string;
  description?: string;
  category: CommandCategory;
  path: string;
  action?: () => void | Promise<void>;
  shortcut?: string;
  tags?: string[];
  icon: ReactNode;
  priority?: number;
}

export interface CommandsConfig {
  access: ReturnType<typeof getStudioAccess>;
  navigate: (path: string) => void;
  resolvedTheme: 'light' | 'dark';
  toggleTheme: () => void;
  refreshRegistry: () => Promise<void>;
  invalidateCache: () => Promise<void>;
  canInvalidateCache?: boolean;
  canManageProjectAccess?: boolean;
  copyRegistryUrl?: () => Promise<void> | void;
  onOpenShortcuts?: () => void;
  t?: (key: string, params?: Record<string, unknown>, fallback?: string) => string;
}

const icon = (name: string) => createElement(UIIcon, { name, size: 'base' });

/** Available shell destinations and actions. */
export function getCommands(config: CommandsConfig): Command[] {
  const { access, resolvedTheme, toggleTheme, refreshRegistry, invalidateCache, t } = config;
  const tr = (key: string, fallback: string) => (t ? t(key, undefined, fallback) : fallback);
  const commands: Command[] = [
    { id: 'nav-dashboard', title: 'Dashboard', description: 'Main overview', category: 'navigation',
      path: '/', icon: icon('panels-top-left'), shortcut: formatShortcut('goDashboard'), tags: ['home', 'main', 'overview'], priority: 100 },
    { id: 'nav-activity', title: 'Activity', category: 'navigation', path: '/p/activity',
      icon: icon('activity'), shortcut: formatShortcut('goActivity'), tags: ['tasks', 'events', 'notifications'], priority: 95 },
    { id: 'nav-projects', title: 'Projects', category: 'navigation', path: '/projects',
      icon: icon('folder'), shortcut: formatShortcut('goProjects'), priority: 90 },
    { id: 'nav-project-access', title: 'Project access', description: 'Manage project visibility, members, and exclusions',
      category: 'navigation', path: '/settings/access', icon: icon('key'), tags: ['rbac', 'members', 'permissions'], priority: 72 },
    { id: 'nav-marketplace', title: 'Marketplace', category: 'navigation', path: '/marketplace',
      icon: icon('store'), shortcut: formatShortcut('goMarketplace'), tags: ['plugins', 'install', 'discover'], priority: 85 },
    { id: 'nav-administration', title: 'Administration', category: 'navigation', path: '/admin',
      icon: icon('shield'), description: 'Manage the platform installation', priority: 80 },
    { id: 'nav-platform-overview', title: 'Overview', category: 'navigation',
      path: PLATFORM_ADMIN_PATHS.OVERVIEW, icon: icon('circle-gauge'), priority: 70 },
    { id: 'nav-platform-adapters', title: 'Adapters', category: 'navigation',
      path: PLATFORM_ADMIN_PATHS.ADAPTERS, icon: icon('boxes'), priority: 70 },
    { id: 'nav-platform-configuration', title: 'Platform configuration', category: 'navigation',
      path: PLATFORM_ADMIN_PATHS.CONFIGURATION, icon: icon('file-json'), priority: 70 },
    { id: 'nav-api-routes', title: 'API routes', category: 'navigation',
      path: PLATFORM_ADMIN_PATHS.API_ROUTES, icon: icon('list-tree'), priority: 70 },
    { id: 'nav-audit', title: 'Audit log', category: 'navigation', path: '/admin/audit',
      icon: icon('scroll-text'), tags: ['audit', 'security', 'logs', 'rbac'], priority: 72 },
    { id: 'nav-users', title: 'People', category: 'navigation', path: '/admin/users',
      icon: icon('users'), tags: ['users', 'members', 'invites'], priority: 70 },
    { id: 'nav-invites', title: 'Invites', category: 'navigation', path: '/admin/invites',
      icon: icon('mail'), tags: ['invites', 'members', 'onboarding'], priority: 69 },
    { id: 'nav-roles', title: 'Roles & permissions', category: 'navigation', path: '/admin/roles',
      icon: icon('shield-check'), tags: ['rbac', 'permissions', 'capabilities'], priority: 70 },
    { id: 'nav-authentication', title: 'Authentication', description: 'Configure SSO, OIDC providers, provisioning, and group mappings',
      category: 'navigation', path: '/admin/authentication', icon: icon('lock'),
      tags: ['auth', 'sso', 'oidc', 'keycloak', 'google', 'provisioning', 'groups'], priority: 71 },
    { id: 'nav-identities', title: 'Sign-in methods', description: 'Manage linked SSO accounts and sign-in methods',
      category: 'setting', path: '/account/identities', icon: icon('shield-check'),
      tags: ['auth', 'sso', 'identities', 'link', 'account'], priority: 69 },
    { id: 'nav-state-broker', title: tr('observability.stateBroker.title', 'State Broker'), category: 'navigation',
      path: OBSERVABILITY_PATHS.STATE_BROKER, icon: icon('radio'), priority: 70 },
    { id: 'nav-logs', title: tr('observability.logs.title', 'Logs'), category: 'navigation', path: OBSERVABILITY_PATHS.LOGS,
      icon: icon('file-text'), shortcut: formatShortcut('goLogs'), tags: ['observability'], priority: 75 },
    { id: 'nav-metrics', title: tr('observability.metrics.title', 'Metrics'), category: 'navigation', path: OBSERVABILITY_PATHS.PROMETHEUS,
      icon: icon('chart-no-axes-combined'), tags: ['observability', 'monitoring'], priority: 75 },
    { id: 'nav-settings', title: 'General settings', category: 'navigation', path: '/settings',
      icon: icon('palette'), shortcut: formatShortcut('settings'), tags: ['preferences', 'appearance', 'theme', 'backup', 'reset', 'devtools'], priority: 88 },
    { id: 'nav-settings-navigation', title: 'Navigation settings', category: 'setting',
      path: '/settings/navigation', icon: icon('list-tree'), priority: 60 },
    { id: 'nav-personal-mcp', title: 'Personal MCP servers', description: 'Manage your personal MCP server connections',
      category: 'setting', path: '/account/connections', icon: icon('key'),
      tags: ['mcp', 'connections', 'personal'], priority: 70 },
    { id: 'nav-api-tokens', title: 'API tokens', description: 'Create and revoke personal API tokens',
      category: 'setting', path: '/account/tokens', icon: icon('key'),
      tags: ['tokens', 'pat', 'mcp', 'agent', 'ci', 'account'], priority: 72 },
    { id: 'action-toggle-theme', title: `Switch to ${resolvedTheme === 'dark' ? 'light' : 'dark'} theme`,
      description: 'Change the Studio appearance', category: 'action', path: '', action: toggleTheme,
      shortcut: formatShortcut('toggleTheme'),
      icon: icon(resolvedTheme === 'dark' ? 'sun' : 'moon'),
      tags: ['theme', 'dark', 'light', 'appearance', 'toggle dark mode'], priority: 90 },
    { id: 'action-shortcuts-help', title: 'Keyboard shortcuts',
      description: 'View Studio shortcuts and layout rules', category: 'action', path: '',
      action: config.onOpenShortcuts, shortcut: formatShortcut('shortcutsHelp'),
      icon: icon('keyboard'), tags: ['hotkeys', 'keys', 'shortcuts', 'help'], priority: 78 },
    { id: 'action-refresh-registry', title: 'Refresh Registry', description: 'Fetch latest registry data',
      category: 'action', path: '', action: refreshRegistry, icon: icon('refresh'),
      tags: ['refresh', 'reload', 'update'], priority: 85 },
    { id: 'action-invalidate-cache', title: 'Invalidate Cache & Re-discover',
      description: 'Force full plugin re-discovery', category: 'action', path: '', action: invalidateCache,
      icon: icon('trash'), tags: ['cache', 'clear', 'discover', 'plugins'], priority: 80 },
    { id: 'action-copy-registry-url', title: 'Copy Registry URL',
      description: 'Copy REST API registry endpoint', category: 'action', path: '', icon: icon('copy'),
      action: config.copyRegistryUrl, tags: ['copy', 'url', 'api'], priority: 50 },
  ];

  return commands.filter(command => {
    switch (command.id) {
      case 'nav-marketplace': return Boolean(access.canViewMarketplace);
      case 'nav-administration': return access.canAdminister;
      case 'nav-users': return access.canViewUsers;
      case 'nav-invites': return access.canViewInvites;
      case 'nav-roles': return Boolean(access.canViewRoles);
      case 'nav-authentication': return Boolean(access.canViewAuthProviders || access.canManageIdpMappings);
      case 'nav-identities': return !access.isMachine && !access.isLocalOperator;
      case 'nav-api-tokens': return Boolean(access.canManageApiTokens);
      case 'nav-personal-mcp': return Boolean(access.canManagePersonalConnections);
      case 'nav-project-access': return Boolean(config.canManageProjectAccess);
      case 'action-invalidate-cache': return Boolean(config.canInvalidateCache);
      case 'action-copy-registry-url': return Boolean(config.copyRegistryUrl);
      case 'action-shortcuts-help': return Boolean(config.onOpenShortcuts);
      case 'nav-platform-overview':
      case 'nav-platform-adapters':
      case 'nav-platform-configuration':
      case 'nav-api-routes':
      case 'nav-state-broker': return access.canViewPlatform;
      default: return true;
    }
  });
}

/** Only destinations accessible to the current identity appear in search. */
export function getPluginPaletteItems(
  registry: StudioRegistryV2,
  permissions: ReadonlySet<string>,
  options?: PluginAccessOptions,
): SearchableItem[] {
  const seenPaths = new Set<string>();
  return registry.plugins.flatMap(plugin => plugin.pages.flatMap(page => {
    if (/:[^/]+/.test(page.route) || seenPaths.has(page.route)
      || !canOpenPluginPage(plugin, page.id, permissions, options)) { return []; }
    seenPaths.add(page.route);
    const iconName = page.icon && AVAILABLE_ICONS[page.icon] ? page.icon : 'file-text';
    return [{
      id: `plugin-${plugin.pluginId}-${page.id}`, title: page.title,
      description: plugin.displayName ?? plugin.pluginId, category: 'plugin' as const,
      path: page.route, icon: icon(iconName),
    }];
  }));
}

export function getRecentCommands(): string[] {
  try {
    const stored = localStorage.getItem('kb-recent-commands');
    const parsed: unknown = stored ? JSON.parse(stored) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function saveRecentCommand(commandId: string): void {
  try {
    const recent = getRecentCommands();
    const updated = [commandId, ...recent.filter(id => id !== commandId)].slice(0, 5);
    localStorage.setItem('kb-recent-commands', JSON.stringify(updated));
  } catch (error) {
    console.error('Failed to save recent command:', error);
  }
}

export function clearRecentCommands(): void {
  try {
    localStorage.removeItem('kb-recent-commands');
  } catch (error) {
    console.error('Failed to clear recent commands:', error);
  }
}

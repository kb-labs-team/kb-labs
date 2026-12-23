import { normalizeStudioNavigationSection, type StudioNavigationSection } from '@kb-labs/plugin-contracts/studio-navigation';
import type { PluginI18nManifestOverlay } from '@kb-labs/plugin-contracts/i18n';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { canAccessPluginMenu, type PluginAccessOptions } from './plugin-access';

type PluginNavRoute = {
  key: string;
  label: string;
  path: string;
  pageId: string;
  queryKeys?: readonly string[];
  icon?: string;
  order?: number;
};

export type PluginNavModel = {
  pluginId: string;
  displayName: string;
  icon?: string;
  section: StudioNavigationSection;
  routes: PluginNavRoute[];
};

export type ManifestI18nMap = Readonly<Record<string, {
  revision: string;
  manifest: PluginI18nManifestOverlay;
}>>;

export type PluginNavOptions = PluginAccessOptions & {
  manifestI18n?: ManifestI18nMap;
  locale?: string;
};

export function buildPluginNavModel(
  registry: StudioRegistryV2,
  permissions: ReadonlySet<string>,
  options?: PluginNavOptions,
): PluginNavModel[] {
  const groups = new Map<string, PluginNavModel>();
  const manifestI18n = options?.manifestI18n;
  const collator = new Intl.Collator(options?.locale ?? 'en', { sensitivity: 'base' });

  for (const plugin of registry.plugins) {
    if (!plugin.menus || plugin.menus.length === 0) { continue; }

    const menus = plugin.menus.filter((menu) =>
      canAccessPluginMenu(plugin, menu, permissions, options),
    );
    if (!menus.length) { continue; }
    const parentMenu = menus.find((m) => !m.parentId);
    const overlay = manifestI18n?.[plugin.pluginId]?.manifest;

    if (!groups.has(plugin.pluginId)) {
      const localizedParentLabel = parentMenu ? overlay?.menus?.[parentMenu.id]?.label : undefined;
      groups.set(plugin.pluginId, {
        pluginId: plugin.pluginId,
        displayName: localizedParentLabel
          ?? overlay?.display?.name
          ?? parentMenu?.label
          ?? plugin.displayName
          ?? plugin.pluginId,
        icon: parentMenu?.icon,
        section: normalizeStudioNavigationSection(plugin.navigation?.section),
        routes: [],
      });
    }

    const group = groups.get(plugin.pluginId)!;

    for (const menu of menus) {
      // A group may target its first page for navigation. Its child already
      // supplies that destination with the page's own label.
      if (menus.some((child) => child.parentId === menu.id && child.target === menu.target)) { continue; }
      const targetPage = plugin.pages.find((p) => p.id === menu.target);
      const path = targetPage?.route ?? `/p/${menu.target}`;
      const localizedMenuLabel = overlay?.menus?.[menu.id]?.label
        ?? (targetPage ? overlay?.pages?.[targetPage.id]?.title : undefined);

      group.routes.push({
        key: menu.id,
        label: localizedMenuLabel ?? menu.label,
        path,
        pageId: targetPage!.id,
        queryKeys: targetPage?.queryKeys,
        icon: menu.icon,
        order: menu.order,
      });
    }
  }

  for (const group of groups.values()) {
    group.routes.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  }

  return Array.from(groups.values()).sort((a, b) => collator.compare(a.displayName, b.displayName));
}

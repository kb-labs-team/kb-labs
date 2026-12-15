import type { StudioMenuEntry, StudioPluginEntryV2 } from '@kb-labs/plugin-contracts';

export function canAccessPluginMenu(
  plugin: StudioPluginEntryV2, menu: StudioMenuEntry, permissions: ReadonlySet<string>,
): boolean {
  const page = plugin.pages.find(item => item.id === menu.target);
  if (!page || !(page.permissions ?? []).every(permission => permissions.has(permission))) { return false; }
  const seen = new Set<string>();
  let current: StudioMenuEntry | undefined = menu;
  while (current) {
    if (seen.has(current.id) || !(current.permissions ?? []).every(permission => permissions.has(permission))) { return false; }
    seen.add(current.id);
    current = current.parentId ? plugin.menus?.find(item => item.id === current?.parentId) : undefined;
  }
  return true;
}

export function canOpenPluginPage(plugin: StudioPluginEntryV2, pageId: string, permissions: ReadonlySet<string>): boolean {
  const page = plugin.pages.find(item => item.id === pageId);
  if (!page || !(page.permissions ?? []).every(permission => permissions.has(permission))) { return false; }
  const menus = plugin.menus?.filter(menu => menu.target === pageId) ?? [];
  return menus.length === 0 || menus.some(menu => canAccessPluginMenu(plugin, menu, permissions));
}

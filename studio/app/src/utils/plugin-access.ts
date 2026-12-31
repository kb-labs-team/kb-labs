import { WILDCARD_PERMISSION, pluginAccessPermissionId } from '@kb-labs/core-contracts';
import type { StudioMenuEntry, StudioPluginEntryV2 } from '@kb-labs/plugin-contracts';

export interface PluginAccessOptions {
  /**
   * When true, enforces the Tier-1 `plugin:<pluginId>:access` perimeter on every plugin surface.
   * When omitted, automatically inferred when `permissions` contains any `plugin:*` entry or when
   * the checked surface declares ADR-0063 `requiredPermissions`, preserving backward compatibility
   * for pre-ADR-0063 unit test fixtures that pass bare Sets without `plugin:*` entries.
   */
  enforcePluginAccess?: boolean;
}

function collectSurfaceRequiredPermissions(surface: {
  requiredPermissions?: readonly string[];
  permissions?: readonly string[];
}): readonly string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  const append = (items: readonly string[] | undefined) => {
    if (!Array.isArray(items)) {
      return;
    }
    for (const item of items) {
      if (typeof item !== 'string') {
        continue;
      }
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  };
  append(surface.requiredPermissions);
  append(surface.permissions);
  return normalized;
}

function hasAnyPluginNamespacePermission(permissions: ReadonlySet<string>): boolean {
  for (const entry of permissions) {
    if (entry.startsWith('plugin:')) {
      return true;
    }
  }
  return false;
}

function shouldEnforceTier1Access(
  permissions: ReadonlySet<string>,
  options: PluginAccessOptions | undefined,
  hasDeclarativeRequiredPermissions: boolean,
): boolean {
  if (options?.enforcePluginAccess !== undefined) {
    return options.enforcePluginAccess;
  }
  return hasDeclarativeRequiredPermissions || hasAnyPluginNamespacePermission(permissions);
}

function hasPluginTier1Access(pluginId: string, permissions: ReadonlySet<string>): boolean {
  if (permissions.has(WILDCARD_PERMISSION)) {
    return true;
  }
  try {
    return permissions.has(pluginAccessPermissionId(pluginId));
  } catch {
    return false;
  }
}

function hasPluginSurfacePermission(
  pluginId: string,
  requiredPermission: string,
  permissions: ReadonlySet<string>,
): boolean {
  if (permissions.has(WILDCARD_PERMISSION)) {
    return true;
  }
  if (permissions.has(requiredPermission)) {
    return true;
  }
  // Short capability slugs declared on Studio pages/menus/panels resolve to `plugin:<pluginId>:<slug>`.
  if (!requiredPermission.includes(':')) {
    return permissions.has(`plugin:${pluginId}:${requiredPermission}`);
  }
  return false;
}

export function canAccessPluginMenu(
  plugin: StudioPluginEntryV2,
  menu: StudioMenuEntry,
  permissions: ReadonlySet<string>,
  options?: PluginAccessOptions,
): boolean {
  const page = plugin.pages.find((item) => item.id === menu.target);
  if (!page) {
    return false;
  }

  const hasDeclarativeRequired =
    page.requiredPermissions !== undefined || menu.requiredPermissions !== undefined;
  if (
    shouldEnforceTier1Access(permissions, options, hasDeclarativeRequired) &&
    !hasPluginTier1Access(plugin.pluginId, permissions)
  ) {
    return false;
  }

  const pageRequired = collectSurfaceRequiredPermissions(page);
  if (!pageRequired.every((perm) => hasPluginSurfacePermission(plugin.pluginId, perm, permissions))) {
    return false;
  }

  const seen = new Set<string>();
  let current: StudioMenuEntry | undefined = menu;
  while (current) {
    if (seen.has(current.id)) {
      return false;
    }
    if (
      current.requiredPermissions !== undefined &&
      !hasPluginTier1Access(plugin.pluginId, permissions)
    ) {
      return false;
    }
    const menuRequired = collectSurfaceRequiredPermissions(current);
    if (!menuRequired.every((perm) => hasPluginSurfacePermission(plugin.pluginId, perm, permissions))) {
      return false;
    }
    seen.add(current.id);
    const parentId: string | undefined = current.parentId;
    current = parentId ? plugin.menus?.find((item) => item.id === parentId) : undefined;
  }
  return true;
}

export function canOpenPluginPage(
  plugin: StudioPluginEntryV2,
  pageId: string,
  permissions: ReadonlySet<string>,
  options?: PluginAccessOptions,
): boolean {
  const page = plugin.pages.find((item) => item.id === pageId);
  if (!page) {
    return false;
  }

  if (
    shouldEnforceTier1Access(permissions, options, page.requiredPermissions !== undefined) &&
    !hasPluginTier1Access(plugin.pluginId, permissions)
  ) {
    return false;
  }

  const pageRequired = collectSurfaceRequiredPermissions(page);
  if (!pageRequired.every((perm) => hasPluginSurfacePermission(plugin.pluginId, perm, permissions))) {
    return false;
  }

  const menus = plugin.menus?.filter((menu) => menu.target === pageId) ?? [];
  return menus.length === 0 || menus.some((menu) => canAccessPluginMenu(plugin, menu, permissions, options));
}

export function canMountPluginPanel(
  plugin: StudioPluginEntryV2,
  permissions: ReadonlySet<string>,
  options?: PluginAccessOptions,
): boolean {
  if (!plugin.panel?.entry) {
    return false;
  }

  if (
    shouldEnforceTier1Access(permissions, options, plugin.panel.requiredPermissions !== undefined) &&
    !hasPluginTier1Access(plugin.pluginId, permissions)
  ) {
    return false;
  }

  const panelRequired = collectSurfaceRequiredPermissions(plugin.panel);
  return panelRequired.every((perm) => hasPluginSurfacePermission(plugin.pluginId, perm, permissions));
}

/**
 * Checks whether the current user can mount an opt-in plugin surface (`ADR-0075`, `S-495.2`, `S-495.4`).
 * Fails closed when the surface is missing, lacks Tier-1 plugin access, or misses any required permission.
 */
export function canOpenPluginSurface(
  plugin: StudioPluginEntryV2,
  surfaceId: string,
  permissions: ReadonlySet<string>,
  options?: PluginAccessOptions,
): boolean {
  const surface = plugin.surfaces?.find((item) => item.id === surfaceId);
  if (!surface) {
    return false;
  }

  // New opt-in surface API fails closed: require Tier-1 plugin access unless explicitly opted out.
  if (
    options?.enforcePluginAccess !== false &&
    !hasPluginTier1Access(plugin.pluginId, permissions)
  ) {
    return false;
  }

  const required = collectSurfaceRequiredPermissions(surface);
  return required.every((perm) => hasPluginSurfacePermission(plugin.pluginId, perm, permissions));
}

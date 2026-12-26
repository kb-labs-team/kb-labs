/**
 * @module @kb-labs/studio-app/modules/plugins/utils/plugin-settings-navigation
 *
 * Resolves the Settings route and RBAC-filtered metadata for a plugin entry
 * (ADR-0065):
 *  - `mode: 'custom'` -> declared `studio.settings.pageId` route + `query`
 *  - `mode: 'schema'` -> generic `/marketplace/settings?pluginId=...` page
 *
 * Note: the generic route intentionally lives under `/marketplace/settings`
 * (NOT `/plugins/settings`) so Rspack's `/plugins/` Gateway proxy never
 * intercepts browser navigation.
 */

import type { ProjectPluginSettingsMeta } from '@kb-labs/studio-data-client';

export interface RegistryPluginSettingsLike {
  pluginId: string;
  pages: ReadonlyArray<{ id: string; route: string }>;
  settings?: { pageId: string; query?: Record<string, string> };
  hasSettingsSchema?: boolean;
  hasUserOverridableSettings?: boolean;
}

export interface ManifestSettingsFallback {
  customPageId?: string;
  customQuery?: Record<string, string>;
  hasSchema?: boolean;
  hasUserOverridable?: boolean;
}

export interface EffectiveSettingsMetaInput {
  pluginId: string;
  settingsMeta?: ProjectPluginSettingsMeta;
  registryPlugins: ReadonlyArray<RegistryPluginSettingsLike>;
  manifestSettings?: ManifestSettingsFallback;
  permissions?: ReadonlySet<string>;
  authEnabled?: boolean;
}

function hasPermission(permissions: ReadonlySet<string> | undefined, id: string): boolean {
  if (!permissions) {
    return false;
  }
  return permissions.has('*') || permissions.has(id);
}

export function resolveEffectivePluginSettingsMeta(
  input: EffectiveSettingsMetaInput,
): ProjectPluginSettingsMeta | undefined {
  if (input.settingsMeta) {
    return input.settingsMeta;
  }
  const registered = input.registryPlugins.find((plugin) => plugin.pluginId === input.pluginId);
  const manifest = input.manifestSettings;
  if (!registered && !manifest) {
    return undefined;
  }
  const hasRegisteredCustomPage = Boolean(
    registered?.settings?.pageId
    && registered.pages.some((page) => page.id === registered.settings!.pageId && !page.route.includes(':')),
  );
  // Only expose a custom settings page when it is actually registered in Studio;
  // falling back to /marketplace/settings fails with HTTP 500 if no settings schema exists.
  const hasCustomPage = hasRegisteredCustomPage;
  const hasSchema = Boolean(registered?.hasSettingsSchema || manifest?.hasSchema);
  if (!hasCustomPage && !hasSchema) {
    return undefined;
  }
  const hasUserOverridable = Boolean(
    registered?.hasUserOverridableSettings || manifest?.hasUserOverridable,
  );
  const authEnabled = input.authEnabled ?? false;
  const hasAccess =
    !authEnabled
    || hasPermission(input.permissions, `plugin:${input.pluginId}:access`);
  const canEditProject =
    !authEnabled
    || (hasAccess && hasPermission(input.permissions, 'plugins:write'));
  const canEditUser =
    hasAccess && hasUserOverridable;

  const customPageId = hasRegisteredCustomPage ? registered?.settings?.pageId : undefined;
  const customQuery = hasRegisteredCustomPage ? registered?.settings?.query : undefined;

  return {
    mode: hasCustomPage ? 'custom' : 'schema',
    ...(hasCustomPage && customPageId
      ? {
          pageId: customPageId,
          ...(customQuery ? { query: customQuery } : {}),
        }
      : {}),
    ...(hasSchema ? { hasUserOverridable } : {}),
    canEditProject,
    canEditUser,
  };
}

export function canOpenPluginSettings(
  meta: ProjectPluginSettingsMeta | undefined,
): meta is ProjectPluginSettingsMeta {
  return Boolean(meta && (meta.canEditProject || meta.canEditUser));
}

export function resolvePluginSettingsTarget(
  pluginId: string,
  meta: ProjectPluginSettingsMeta,
  registryPlugins: ReadonlyArray<RegistryPluginSettingsLike>,
): string | undefined {
  if (meta.mode === 'custom') {
    if (!meta.pageId) {
      return undefined;
    }
    const owner = registryPlugins.find((plugin) => plugin.pluginId === pluginId);
    const page = owner?.pages.find((entry) => entry.id === meta.pageId);
    if (!page?.route || page.route.includes(':')) {
      return undefined;
    }
    const params = new URLSearchParams(meta.query ?? {});
    const qs = params.toString();
    return qs ? `${page.route}?${qs}` : page.route;
  }
  const params = new URLSearchParams({ pluginId });
  if (!meta.canEditProject && meta.canEditUser) {
    params.set('scope', 'user');
  }
  return `/marketplace/settings?${params.toString()}`;
}

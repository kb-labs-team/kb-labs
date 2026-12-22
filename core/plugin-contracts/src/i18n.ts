/**
 * @module @kb-labs/plugin-contracts/i18n
 *
 * Browser-safe internationalization contracts shared by Studio host, plugin
 * manifests, REST registry delivery, and `@kb-labs/sdk/studio`.
 */

/** Canonical locales supported out of the box by Studio. */
export const SUPPORTED_STUDIO_LOCALES = ['en', 'ru'] as const;

export type SupportedStudioLocale = (typeof SUPPORTED_STUDIO_LOCALES)[number];

/** User preference allowing automatic system/browser detection. */
export type LocalePreference = 'system' | SupportedStudioLocale;

/** Optional declaration in `ManifestV3.i18n`. */
export interface PluginI18nManifest {
  /** Canonical BCP 47 locale tags bundled under `dist/locales/<locale>.json`. */
  locales: readonly string[];
}

/** Allowlisted presentation-only overlay for plugin manifest metadata. */
export interface PluginI18nManifestOverlay {
  display?: {
    name?: string;
    description?: string;
  };
  pages?: Record<string, { title?: string }>;
  menus?: Record<string, { label?: string; shortLabel?: string; badge?: string }>;
}

/** Localized error copy keyed by plugin-owned error code (never `KB_*`). */
export interface PluginI18nErrorEntry {
  message?: string;
  hint?: string;
}

/** Declarative JSON dictionary shipped at `dist/locales/<locale>.json`. */
export interface PluginI18nDictionaryV1 {
  schema: 'kb.plugin-i18n/1';
  locale: string;
  manifest?: PluginI18nManifestOverlay;
  ui?: Record<string, string>;
  errors?: Record<string, PluginI18nErrorEntry>;
}

/** Locale-independent i18n metadata advertised inside `StudioPluginEntryV2`. */
export interface StudioPluginI18nV2 {
  locales: readonly string[];
  /** Content digest across available dictionary files (changes without JS rebuild). */
  revision: string;
  /** Project-scoped base URL for lazy dictionary fetch. */
  resourcesBaseUrl: string;
}

/** Compact aggregated manifest overlay bundle returned for a single locale. */
export interface StudioManifestI18nBundleV1 {
  schema: 'kb.studio-i18n/1';
  locale: string;
  plugins: Record<string, {
    revision: string;
    manifest: PluginI18nManifestOverlay;
  }>;
}

/** Declarative localized text payload for non-React surfaces such as `StudioAttention`. */
export interface LocalizedText {
  key: string;
  params?: Readonly<Record<string, string | number>>;
  fallback: string;
}

const BCP47_LOCALE_TAG = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

/** Strict validation for locale route tokens; rejects slashes, dots, and traversal. */
export function isValidBcp47LocaleTag(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 35 && BCP47_LOCALE_TAG.test(value);
}

/** Normalize an arbitrary locale hint (e.g. `ru-RU`, `en-US`) to a supported Studio locale. */
export function normalizeStudioLocale(input: string | null | undefined): SupportedStudioLocale {
  if (!input || typeof input !== 'string') {
    return 'en';
  }
  const normalized = input.trim().toLowerCase();
  const base = normalized.split('-')[0]?.split('_')[0];
  if (base === 'ru') {
    return 'ru';
  }
  return 'en';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Validate and project an untrusted JSON payload into `PluginI18nDictionaryV1`.
 * - Rejects non-`kb.plugin-i18n/1` payloads or invalid locale tags.
 * - Keeps only allowlisted presentation fields in `manifest`.
 * - Strips non-string values in `ui`.
 * - Strips any `KB_*` error code overrides so plugins cannot hijack platform errors.
 */
export function sanitizePluginI18nDictionary(raw: unknown): PluginI18nDictionaryV1 | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (raw.schema !== 'kb.plugin-i18n/1' || !isValidBcp47LocaleTag(raw.locale)) {
    return null;
  }

  const result: PluginI18nDictionaryV1 = {
    schema: 'kb.plugin-i18n/1',
    locale: raw.locale,
  };

  if (isPlainObject(raw.manifest)) {
    const manifestOverlay: PluginI18nManifestOverlay = {};

    if (isPlainObject(raw.manifest.display)) {
      const name = optionalString(raw.manifest.display.name);
      const description = optionalString(raw.manifest.display.description);
      if (name !== undefined || description !== undefined) {
        manifestOverlay.display = {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
        };
      }
    }

    if (isPlainObject(raw.manifest.pages)) {
      const pages: Record<string, { title?: string }> = {};
      for (const [pageId, entry] of Object.entries(raw.manifest.pages)) {
        if (!pageId || !isPlainObject(entry)) { continue; }
        const title = optionalString(entry.title);
        if (title !== undefined) {
          pages[pageId] = { title };
        }
      }
      if (Object.keys(pages).length > 0) {
        manifestOverlay.pages = pages;
      }
    }

    if (isPlainObject(raw.manifest.menus)) {
      const menus: Record<string, { label?: string; shortLabel?: string; badge?: string }> = {};
      for (const [menuId, entry] of Object.entries(raw.manifest.menus)) {
        if (!menuId || !isPlainObject(entry)) { continue; }
        const label = optionalString(entry.label);
        const shortLabel = optionalString(entry.shortLabel);
        const badge = optionalString(entry.badge);
        if (label !== undefined || shortLabel !== undefined || badge !== undefined) {
          menus[menuId] = {
            ...(label !== undefined ? { label } : {}),
            ...(shortLabel !== undefined ? { shortLabel } : {}),
            ...(badge !== undefined ? { badge } : {}),
          };
        }
      }
      if (Object.keys(menus).length > 0) {
        manifestOverlay.menus = menus;
      }
    }

    if (manifestOverlay.display || manifestOverlay.pages || manifestOverlay.menus) {
      result.manifest = manifestOverlay;
    }
  }

  if (isPlainObject(raw.ui)) {
    const ui: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.ui)) {
      if (key && typeof value === 'string') {
        ui[key] = value;
      }
    }
    if (Object.keys(ui).length > 0) {
      result.ui = ui;
    }
  }

  if (isPlainObject(raw.errors)) {
    const errors: Record<string, PluginI18nErrorEntry> = {};
    for (const [code, entry] of Object.entries(raw.errors)) {
      if (!code || code.startsWith('KB_') || !isPlainObject(entry)) {
        continue;
      }
      const message = optionalString(entry.message);
      const hint = optionalString(entry.hint);
      if (message !== undefined || hint !== undefined) {
        errors[code] = {
          ...(message !== undefined ? { message } : {}),
          ...(hint !== undefined ? { hint } : {}),
        };
      }
    }
    if (Object.keys(errors).length > 0) {
      result.errors = errors;
    }
  }

  return result;
}

/**
 * Merge a plugin's bundled dictionary (`base`) with a project-scoped override
 * dictionary (`overlay`). Both inputs are sanitized so neither can inject
 * `KB_*` error overrides or non-allowlisted manifest fields.
 * Overlay wins per key and per field; un-overridden base keys are preserved.
 */
export function mergePluginI18nDictionaries(
  base: PluginI18nDictionaryV1 | null | undefined,
  overlay: PluginI18nDictionaryV1 | null | undefined,
): PluginI18nDictionaryV1 | null {
  const safeBase = base ? sanitizePluginI18nDictionary(base) : null;
  const safeOverlay = overlay ? sanitizePluginI18nDictionary(overlay) : null;

  if (!safeBase && !safeOverlay) {
    return null;
  }
  if (!safeBase) {
    return safeOverlay;
  }
  if (!safeOverlay) {
    return safeBase;
  }

  const merged: PluginI18nDictionaryV1 = {
    schema: 'kb.plugin-i18n/1',
    locale: safeOverlay.locale || safeBase.locale,
  };

  const baseManifest = safeBase.manifest;
  const overlayManifest = safeOverlay.manifest;
  if (baseManifest || overlayManifest) {
    const manifest: PluginI18nManifestOverlay = {};

    if (baseManifest?.display || overlayManifest?.display) {
      manifest.display = {
        ...(baseManifest?.display ?? {}),
        ...(overlayManifest?.display ?? {}),
      };
    }

    if (baseManifest?.pages || overlayManifest?.pages) {
      const pages: Record<string, { title?: string }> = {};
      for (const [pageId, entry] of Object.entries(baseManifest?.pages ?? {})) {
        pages[pageId] = { ...entry };
      }
      for (const [pageId, entry] of Object.entries(overlayManifest?.pages ?? {})) {
        pages[pageId] = { ...(pages[pageId] ?? {}), ...entry };
      }
      manifest.pages = pages;
    }

    if (baseManifest?.menus || overlayManifest?.menus) {
      const menus: Record<string, { label?: string; shortLabel?: string; badge?: string }> = {};
      for (const [menuId, entry] of Object.entries(baseManifest?.menus ?? {})) {
        menus[menuId] = { ...entry };
      }
      for (const [menuId, entry] of Object.entries(overlayManifest?.menus ?? {})) {
        menus[menuId] = { ...(menus[menuId] ?? {}), ...entry };
      }
      manifest.menus = menus;
    }

    if (manifest.display || manifest.pages || manifest.menus) {
      merged.manifest = manifest;
    }
  }

  if (safeBase.ui || safeOverlay.ui) {
    merged.ui = {
      ...(safeBase.ui ?? {}),
      ...(safeOverlay.ui ?? {}),
    };
  }

  if (safeBase.errors || safeOverlay.errors) {
    const errors: Record<string, PluginI18nErrorEntry> = {};
    for (const [code, entry] of Object.entries(safeBase.errors ?? {})) {
      errors[code] = { ...entry };
    }
    for (const [code, entry] of Object.entries(safeOverlay.errors ?? {})) {
      errors[code] = { ...(errors[code] ?? {}), ...entry };
    }
    if (Object.keys(errors).length > 0) {
      merged.errors = errors;
    }
  }

  return merged;
}

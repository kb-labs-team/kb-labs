/**
 * @module @kb-labs/plugin-contracts/studio
 *
 * Studio V2 types — Module Federation pages.
 * Re-exports from manifest.ts for convenience.
 */

export {
  STUDIO_NAVIGATION_SECTIONS,
  normalizeStudioNavigationSection,
} from './manifest.js';

export type {
  StudioConfig,
  StudioNavigationConfig,
  StudioNavigationSection,
  StudioPageEntry,
  StudioMenuEntry,
  StudioPanelEntry,
  StudioSettingsRef,
} from './manifest.js';

export {
  SUPPORTED_STUDIO_LOCALES,
  isValidBcp47LocaleTag,
  normalizeStudioLocale,
  sanitizePluginI18nDictionary,
  mergePluginI18nDictionaries,
} from './i18n.js';

export type {
  SupportedStudioLocale,
  LocalePreference,
  PluginI18nManifest,
  PluginI18nManifestOverlay,
  PluginI18nErrorEntry,
  PluginI18nDictionaryV1,
  StudioPluginI18nV2,
  StudioManifestI18nBundleV1,
  LocalizedText,
} from './i18n.js';

import type {
  StudioMenuEntry,
  StudioNavigationSection,
  StudioPageEntry,
  StudioPanelEntry,
  StudioSettingsRef,
} from './manifest.js';
import type { LocalizedText, StudioPluginI18nV2 } from './i18n.js';

/** Opt-in rich UI surface provider kind (ADR-0073, agent-agnostic). */
export type StudioSurfaceProvider = 'host' | 'plugin';
export type StudioSurfacePlacement = 'inline' | 'inspector' | 'both';

export interface StudioSurfaceEntry {
  id: string;
  entry: string;
  placement: StudioSurfacePlacement;
  /** Mandatory props contract version (exact major match required). */
  propsVersion: number;
  requiredPermissions?: readonly string[];
}

export interface StudioSurfaceDescriptor {
  schema: 'kb.studio-surface/1';
  instanceId: string;
  provider: StudioSurfaceProvider;
  ownerId: string;
  surfaceId: string;
  propsVersion: number;
  placement: 'inline' | 'inspector';
  props: Record<string, unknown>;
  fallback: {
    title: string;
    summary: string;
    destination?: string;
  };
}

/** One installed plugin's browser-safe Studio V2 contribution. */
export interface StudioPluginEntryV2 {
  pluginId: string;
  displayName?: string;
  pluginVersion?: string;
  remoteName: string;
  remoteEntryUrl: string;
  pages: StudioPageEntry[];
  menus: StudioMenuEntry[];
  /** Optional agent-agnostic rich UI surfaces declared by this plugin (ADR-0073). */
  surfaces?: StudioSurfaceEntry[];
  navigation?: { section: StudioNavigationSection };
  panel?: StudioPanelEntry;
  /** Custom Settings page reference validated against declared `pages` (ADR-0065). */
  settings?: StudioSettingsRef;
  /** True when the plugin declares `configSection` and `settings.schema`. */
  hasSettingsSchema?: boolean;
  /** True when the plugin explicitly opts scalar keys into `settings.userOverridable`. */
  hasUserOverridableSettings?: boolean;
  i18n?: StudioPluginI18nV2;
}

/** Registry returned by `GET /api/v1/studio/registry`. */
export interface StudioRegistryV2 {
  schema: 'kb.studio/2';
  schemaVersion: 2;
  generatedAt: string;
  plugins: StudioPluginEntryV2[];
}

export interface StudioPanelDestination {
  id: string;
  label: string;
  path: string;
  queryKeys?: readonly string[];
}

export interface StudioPanelProps {
  projectId: string | null;
  pathname: string;
  search: string;
  destinations: ReadonlyArray<StudioPanelDestination>;
  navigate: (destinationId: string, query?: Readonly<Record<string, string>>) => void;
}

export interface StudioAttention {
  label: string;
  localized?: LocalizedText;
}

export interface StudioAttentionModule {
  subscribe: (scope: { projectId: string | null }, publish: (attention: StudioAttention | null) => void) => () => void;
}

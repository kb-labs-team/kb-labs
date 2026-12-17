/**
 * @module @kb-labs/plugin-contracts/studio
 *
 * Studio V2 types — Module Federation pages.
 * Re-exports from manifest.ts for convenience.
 */

export type {
  StudioConfig,
  StudioPageEntry,
  StudioMenuEntry,
  StudioPanelEntry,
} from './manifest.js';

import type { StudioMenuEntry, StudioPageEntry, StudioPanelEntry } from './manifest.js';

/** One installed plugin's browser-safe Studio V2 contribution. */
export interface StudioPluginEntryV2 {
  pluginId: string;
  displayName?: string;
  pluginVersion?: string;
  remoteName: string;
  remoteEntryUrl: string;
  pages: StudioPageEntry[];
  menus: StudioMenuEntry[];
  panel?: StudioPanelEntry;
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
}

export interface StudioAttentionModule {
  subscribe: (scope: { projectId: string | null }, publish: (attention: StudioAttention | null) => void) => () => void;
}

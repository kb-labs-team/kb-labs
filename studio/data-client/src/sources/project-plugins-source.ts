/**
 * @module @kb-labs/studio-data-client/sources/project-plugins-source
 *
 * Per-project plugin enable/disable (stage 6, second slice) and plugin
 * settings API contracts (ADR-0064). Backed by the host's `/api/v1/plugins`
 * and `/api/v1/plugins/settings` APIs.
 */

import type { MarketplaceInstalledPackage } from './marketplace-inventory-source';

export type ProjectPluginEntry = MarketplaceInstalledPackage;

export type PluginSettingsScope = 'project' | 'user';
export type PluginSettingsSchemaMode = 'json-schema' | 'json-editor' | 'zod-json-editor';

export interface PluginSettingsProvenanceEntry {
  layer: string;
  source?: string;
}

export interface PluginSettingsDocument {
  pluginId: string;
  projectId: string;
  configSection: string;
  scope: PluginSettingsScope;
  schemaMode: PluginSettingsSchemaMode;
  schema: Record<string, unknown> | null;
  values: Record<string, unknown>;
  effectiveValues: Record<string, unknown>;
  provenance: Record<string, PluginSettingsProvenanceEntry>;
  revision: string;
  registrationId?: string;
  userOverridable: string[];
  readOnly?: boolean;
}

export interface PatchPluginSettingsInput {
  projectId: string;
  pluginId: string;
  scope: PluginSettingsScope;
  expectedRevision?: string;
  registrationId?: string;
  set?: Record<string, unknown>;
  unset?: string[];
}

export interface ProjectPluginsDataSource {
  listPlugins(projectId: string): Promise<ProjectPluginEntry[]>;
  installPlugin(projectId: string, spec: string): Promise<unknown>;
  updatePlugin(projectId: string, packageId: string): Promise<unknown>;
  uninstallPlugin(projectId: string, packageId: string): Promise<{ id: string; removed: boolean }>;
  enablePlugin(projectId: string, packageId: string): Promise<{ id: string; enabled: boolean }>;
  disablePlugin(projectId: string, packageId: string): Promise<{ id: string; enabled: boolean }>;
  getPluginSettings?(
    projectId: string,
    pluginId: string,
    scope: PluginSettingsScope,
  ): Promise<PluginSettingsDocument>;
  patchPluginSettings?(input: PatchPluginSettingsInput): Promise<PluginSettingsDocument>;
}

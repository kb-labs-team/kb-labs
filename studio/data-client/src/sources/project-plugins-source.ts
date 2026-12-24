/**
 * @module @kb-labs/studio-data-client/sources/project-plugins-source
 *
 * Per-project plugin enable/disable (stage 6, second slice). Backed by the
 * host's `/api/v1/plugins` API, which runs the same marketplace operations as
 * `kb marketplace plugins list|enable|disable`.
 *
 * Distinct from `PluginsDataSource` (`./plugins-source`), which is the
 * Marketplace browsing screen (discovered manifests, README/changelog, AI
 * assist) — that screen is not scoped to a project and does not enable or
 * disable anything.
 */

import type { MarketplaceInstalledPackage } from './marketplace-inventory-source';

export type ProjectPluginEntry = MarketplaceInstalledPackage;

export interface ProjectPluginsDataSource {
  listPlugins(projectId: string): Promise<ProjectPluginEntry[]>;
  installPlugin(projectId: string, spec: string): Promise<unknown>;
  updatePlugin(projectId: string, packageId: string): Promise<unknown>;
  uninstallPlugin(projectId: string, packageId: string): Promise<{ id: string; removed: boolean }>;
  enablePlugin(projectId: string, packageId: string): Promise<{ id: string; enabled: boolean }>;
  disablePlugin(projectId: string, packageId: string): Promise<{ id: string; enabled: boolean }>;
}

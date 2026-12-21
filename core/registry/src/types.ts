import type { ICache } from '@kb-labs/core-platform/adapters';
import type { CatalogOpenOptions, HealthContributor } from '@kb-labs/plugin-contracts';

export interface RegistryOptions {
  healthContributors?: HealthContributor[];
  root?: string;
  platformRoot?: string;
  scope?: 'project' | 'platform';
  cache?: { ttlMs?: number; adapter?: ICache; snapshotKey?: string };
  resolvePlatformVersion: () => Promise<string>;
  verifyIntegrity?: boolean;
  workspaceAdapters?: CatalogOpenOptions['workspaceAdapters'];
  persistSnapshot?: boolean;
}

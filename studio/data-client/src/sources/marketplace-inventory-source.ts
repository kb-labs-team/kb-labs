/** Metadata hint for a single adapter config option (never includes secret values or defaults). */
export interface MarketplaceAdapterConfigHint {
  key: string;
  env?: string;
  required?: boolean;
  secret?: boolean;
  description?: string;
}

/** Structured metadata extracted statically from an adapter's manifest and platform bindings. */
export interface MarketplaceAdapterMeta {
  implements?: string[];
  type?: string;
  capabilities?: Record<string, unknown>;
  activeSlots?: string[];
  configHints?: MarketplaceAdapterConfigHint[];
}

/** Per-plugin settings availability and RBAC summary returned by `/api/v1/plugins` (ADR-0065). */
export interface ProjectPluginSettingsMeta {
  mode: 'custom' | 'schema';
  pageId?: string;
  query?: Record<string, string>;
  configSection?: string;
  hasUserOverridable?: boolean;
  canEditProject: boolean;
  canEditUser: boolean;
}

/** Inventory and lifecycle operations for packages installed at platform or project scope. */
export interface MarketplaceInstalledPackage {
  id: string;
  version: string;
  source: string;
  marketplaceSource?: string;
  integrity?: string;
  pinRevision?: string;
  link?: string;
  resolvedPath?: string;
  trust?: string;
  signatureStatus?: string;
  artifactSha256?: string;
  trustApprovalRequired?: boolean;
  trustReason?: string;
  /** Linked workspace packages can omit release metadata. */
  primaryKind?: string;
  provides?: string[];
  enabled: boolean;
  permissions?: unknown;
  scope: 'platform' | 'project';
  displayName?: string;
  description?: string;
  author?: string;
  license?: string;
  adapterMeta?: MarketplaceAdapterMeta;
  settingsMeta?: ProjectPluginSettingsMeta;
}

export interface MarketplaceInventoryDataSource {
  listPlatformAdapters(): Promise<MarketplaceInstalledPackage[]>;
  listPlatformPlugins?(): Promise<MarketplaceInstalledPackage[]>;
  enablePlatformPackage?(packageId: string): Promise<{ id: string; enabled: boolean; scope: 'platform' }>;
  disablePlatformPackage?(packageId: string): Promise<{ id: string; enabled: boolean; scope: 'platform' }>;
  uninstallPlatformPackage?(packageId: string): Promise<void>;
}

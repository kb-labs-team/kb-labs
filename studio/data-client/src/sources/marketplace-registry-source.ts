export interface MarketplacePackageCompatibility {
  platformRange?: string;
  sdkRange?: string;
  compatible?: boolean;
  reason?: string;
}

export interface MarketplacePackageChannelPointer {
  version: string;
  updatedAt: string;
  revision?: number;
}

export interface MarketplacePackageSummary {
  handle: string;
  name: string;
  fullName: string;
  identity?: string;
  version: string;
  stableVersion?: string;
  channels?: Record<string, MarketplacePackageChannelPointer>;
  deprecated?: boolean;
  deprecateMessage?: string;
  description?: string;
  keywords?: string[];
  primaryKind: 'plugin' | 'adapter' | string;
  featured: boolean;
  badges: string[];
  trust: 'trusted' | 'untrusted' | string;
  installs: number;
  compatibility?: MarketplacePackageCompatibility;
  publishedAt?: string;
}

export interface MarketplaceRegistryVersion {
  version: string;
  publishedAt: string;
  integrity: string;
  primaryKind?: string;
  channel?: string;
  visibility?: string;
  yanked?: boolean;
  yankReason?: string;
  deprecated?: boolean;
  deprecateMessage?: string;
  sizeBytes?: number;
  releaseNotes?: string;
  signatureStatus?: 'verified' | 'unsigned' | 'invalid';
}

export interface MarketplaceRegistryPackage {
  name: string;
  primaryKind: string;
  authorHandle: string;
  stableVersion?: string;
  channels?: Record<string, MarketplacePackageChannelPointer>;
  deprecated?: boolean;
  deprecateMessage?: string;
  trust?: string;
  meta: {
    name: string;
    identity: string;
    version: string;
    description?: string;
    readme?: string;
    permissions?: string[];
    compatibility?: MarketplacePackageCompatibility;
  };
  versions: MarketplaceRegistryVersion[];
}

export interface MarketplaceRegistryInstallOptions {
  allowDowngrade?: boolean;
  replaceLink?: boolean;
  expectedCurrentVersion?: string;
  expectedPinRevision?: string;
}

export interface MarketplaceRegistryStatus {
  configured?: boolean;
  trustedInstallAvailable: boolean;
  platformVersion?: string;
}

export interface MarketplaceRegistryDataSource {
  listPackages(query?: string): Promise<MarketplacePackageSummary[]>;
  getPackage(handle: string, name: string): Promise<MarketplaceRegistryPackage>;
  getStatus(): Promise<MarketplaceRegistryStatus>;
  installPlugin(projectId: string, spec: string, options?: MarketplaceRegistryInstallOptions): Promise<unknown>;
  installAdapter(spec: string): Promise<unknown>;
}

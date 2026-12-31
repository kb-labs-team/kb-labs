export interface MarketplacePackageCompatibility {
  platformRange?: string;
  sdkRange?: string;
  compatible?: boolean;
  reason?: string;
}

export interface MarketplacePackageSummary {
  handle: string;
  name: string;
  fullName: string;
  identity?: string;
  version: string;
  description?: string;
  primaryKind: 'plugin' | 'adapter' | string;
  featured: boolean;
  badges: string[];
  trust: 'trusted' | 'untrusted' | string;
  installs: number;
  compatibility?: MarketplacePackageCompatibility;
}

export interface MarketplaceRegistryPackage {
  name: string;
  primaryKind: string;
  authorHandle: string;
  meta: {
    name: string;
    identity: string;
    version: string;
    description?: string;
    readme?: string;
    permissions?: string[];
    compatibility?: MarketplacePackageCompatibility;
  };
  versions: Array<{ version: string; publishedAt: string; integrity: string }>;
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
  installPlugin(projectId: string, spec: string): Promise<unknown>;
  installAdapter(spec: string): Promise<unknown>;
}

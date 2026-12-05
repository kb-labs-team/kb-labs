import type { InstalledPlatformAdapter, PackageListing } from '@kb-labs/marketplace-contracts';

/** Read-only Marketplace catalog and installed platform adapter operations. */
export interface MarketplaceDataSource {
  search(q: string): Promise<PackageListing[]>;
  listAdapters(): Promise<InstalledPlatformAdapter[]>;
}

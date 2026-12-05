import type { InstalledPlatformAdapter, PackageListing } from '@kb-labs/marketplace-contracts';
import type { MarketplaceDataSource } from '../sources/marketplace-source';

const mockPackages: PackageListing[] = [
  {
    id: '@kb-labs/commit',
    version: '2.120.1',
    description: 'AI assisted commit planning for your project.',
    primaryKind: 'plugin',
    provides: ['plugin'],
  },
];

const mockAdapters: InstalledPlatformAdapter[] = [
  {
    id: '@kb-labs/adapters-fs',
    version: '2.120.1',
    enabled: true,
    scope: 'platform',
    boundSlots: ['storage'],
  },
];

export class MockMarketplaceSource implements MarketplaceDataSource {
  async search(q: string): Promise<PackageListing[]> {
    const query = q.trim().toLocaleLowerCase();
    return mockPackages.filter((entry) =>
      !query || entry.id.toLocaleLowerCase().includes(query) || entry.description?.toLocaleLowerCase().includes(query),
    );
  }

  async listAdapters(): Promise<InstalledPlatformAdapter[]> {
    return mockAdapters.map((adapter) => ({ ...adapter, boundSlots: [...adapter.boundSlots] }));
  }
}

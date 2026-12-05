import type { HttpClient } from '../client/http-client';
import type { InstalledPlatformAdapter, PackageListing } from '@kb-labs/marketplace-contracts';
import type { MarketplaceDataSource } from './marketplace-source';

interface EntriesResponse<T> {
  entries: T[];
}

/** HTTP implementation for Marketplace catalog search and platform adapter inspection. */
export class HttpMarketplaceSource implements MarketplaceDataSource {
  constructor(private readonly client: HttpClient) {}

  async search(q: string): Promise<PackageListing[]> {
    const response = await this.client.fetch<EntriesResponse<PackageListing>>('/marketplace/catalog', {
      params: { q, kind: 'plugin' },
    });
    return response.entries;
  }

  async listAdapters(): Promise<InstalledPlatformAdapter[]> {
    const response = await this.client.fetch<EntriesResponse<InstalledPlatformAdapter>>('/marketplace/adapters/installed');
    return response.entries;
  }
}

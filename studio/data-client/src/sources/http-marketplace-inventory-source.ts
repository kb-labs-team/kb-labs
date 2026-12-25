import type { HttpClient } from '../client/http-client';
import type { MarketplaceInstalledPackage, MarketplaceInventoryDataSource } from './marketplace-inventory-source';

interface MarketplacePackagesResponse {
  entries: MarketplaceInstalledPackage[];
  total: number;
}

/** Reads installed package inventory from the Marketplace API. */
export class HttpMarketplaceInventorySource implements MarketplaceInventoryDataSource {
  constructor(private readonly client: HttpClient) {}

  async listPlatformAdapters(): Promise<MarketplaceInstalledPackage[]> {
    const result = await this.client.fetch<MarketplacePackagesResponse>('/marketplace/packages', {
      params: { scope: 'platform', kind: 'adapter' },
    });
    return result.entries;
  }

  async listPlatformPlugins(): Promise<MarketplaceInstalledPackage[]> {
    const result = await this.client.fetch<MarketplacePackagesResponse>('/marketplace/packages', {
      params: { scope: 'platform', kind: 'plugin' },
    });
    return result.entries;
  }

  async enablePlatformPackage(packageId: string): Promise<{ id: string; enabled: boolean; scope: 'platform' }> {
    return this.client.fetch<{ id: string; enabled: boolean; scope: 'platform' }>('/marketplace/packages/enable', {
      method: 'POST',
      data: { packageId, scope: 'platform' },
    });
  }

  async disablePlatformPackage(packageId: string): Promise<{ id: string; enabled: boolean; scope: 'platform' }> {
    return this.client.fetch<{ id: string; enabled: boolean; scope: 'platform' }>('/marketplace/packages/disable', {
      method: 'POST',
      data: { packageId, scope: 'platform' },
    });
  }

  async uninstallPlatformPackage(packageId: string): Promise<void> {
    await this.client.fetch<void>('/marketplace/packages/uninstall', {
      method: 'POST',
      data: { packageIds: [packageId], scope: 'platform' },
    });
  }
}

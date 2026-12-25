import type {
  MarketplaceRegistryDataSource,
  MarketplaceRegistryPackage,
} from '../sources/marketplace-registry-source';

export class MockMarketplaceRegistrySource implements MarketplaceRegistryDataSource {
  async listPackages() { return []; }
  async getPackage(handle: string, name: string): Promise<MarketplaceRegistryPackage> {
    throw new Error(`Marketplace package ${handle}/${name} was not found`);
  }
  async getStatus() { return { configured: false, trustedInstallAvailable: false }; }
  async installPlugin(projectId: string, spec: string) { return { projectId, installed: [{ id: spec }] }; }
  async installAdapter(spec: string) { return { installed: [{ id: spec }] }; }
}

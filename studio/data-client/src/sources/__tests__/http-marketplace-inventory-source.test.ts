import { describe, expect, it, vi } from 'vitest';
import type { HttpClient } from '../../client/http-client';
import { HttpMarketplaceInventorySource } from '../http-marketplace-inventory-source';

describe('HttpMarketplaceInventorySource', () => {
  // case: S-182.8
  it('lists adapters from the platform Marketplace inventory', async () => {
    const fetch = vi.fn().mockResolvedValue({ entries: [], total: 0 });
    const source = new HttpMarketplaceInventorySource({ fetch } as unknown as HttpClient);

    await expect(source.listPlatformAdapters()).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledWith('/marketplace/packages', {
      params: { scope: 'platform', kind: 'adapter' },
    });
  });

  // case: S-182.16
  it('lists plugins from the platform Marketplace inventory', async () => {
    const fetch = vi.fn().mockResolvedValue({ entries: [], total: 0 });
    const source = new HttpMarketplaceInventorySource({ fetch } as unknown as HttpClient);

    await expect(source.listPlatformPlugins()).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledWith('/marketplace/packages', {
      params: { scope: 'platform', kind: 'plugin' },
    });
  });

  // case: S-182.8, S-182.16
  it('enables, disables, and uninstalls platform-scoped packages via Marketplace API', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ id: '@kb-labs/agents', enabled: true, scope: 'platform' })
      .mockResolvedValueOnce({ id: '@kb-labs/agents', enabled: false, scope: 'platform' })
      .mockResolvedValueOnce(undefined);
    const source = new HttpMarketplaceInventorySource({ fetch } as unknown as HttpClient);

    await expect(source.enablePlatformPackage('@kb-labs/agents')).resolves.toEqual({
      id: '@kb-labs/agents',
      enabled: true,
      scope: 'platform',
    });
    expect(fetch).toHaveBeenNthCalledWith(1, '/marketplace/packages/enable', {
      method: 'POST',
      data: { packageId: '@kb-labs/agents', scope: 'platform' },
    });

    await expect(source.disablePlatformPackage('@kb-labs/agents')).resolves.toEqual({
      id: '@kb-labs/agents',
      enabled: false,
      scope: 'platform',
    });
    expect(fetch).toHaveBeenNthCalledWith(2, '/marketplace/packages/disable', {
      method: 'POST',
      data: { packageId: '@kb-labs/agents', scope: 'platform' },
    });

    await expect(source.uninstallPlatformPackage('@kb-labs/adapters-openai')).resolves.toBeUndefined();
    expect(fetch).toHaveBeenNthCalledWith(3, '/marketplace/packages/uninstall', {
      method: 'POST',
      data: { packageIds: ['@kb-labs/adapters-openai'], scope: 'platform' },
    });
  });
});

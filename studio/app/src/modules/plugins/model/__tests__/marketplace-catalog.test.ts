import { describe, expect, it } from 'vitest';
import type { MarketplacePackageSummary, PluginManifestEntry } from '@kb-labs/studio-data-client';
import { filterCatalogItems, gatewayCatalogItems, getPackageKind, registryCatalogItems, packageDisplayName } from '../marketplace-catalog';

describe('Marketplace catalog', () => {
  it('accepts only supported kinds', () => {
    expect(getPackageKind('plugin')).toBe('plugin');
    expect(getPackageKind('adapter')).toBe('adapter');
    expect(getPackageKind('unknown')).toBeNull();
  });

  it('uses a readable fallback name while retaining package identity separately', () => {
    expect(packageDisplayName('@kb-labs/adapters-vibeproxy', 'adapter')).toBe('Vibeproxy');
    expect(packageDisplayName('@kb-labs/commit-generator', 'plugin')).toBe('Commit Generator');
  });

  it('searches publisher, kind and declared tags', () => {
    const items = registryCatalogItems([{
      handle: 'example-publisher', name: 'cache', fullName: 'example/cache', identity: '@example/cache',
      version: '1', primaryKind: 'adapter', featured: false, badges: [], trust: 'trusted', installs: 0,
    }]);
    expect(filterCatalogItems(items, 'example-publisher', 'all', 'all')).toHaveLength(1);
    expect(filterCatalogItems(items, 'adapter', 'all', 'all')).toHaveLength(1);
  });

  it('keeps Registry identity separate from display and filters both sources', () => {
    const gateway = [{
      pluginId: '@kb-labs/commit',
      source: 'workspace',
      pluginRoot: '/commit',
      manifest: { id: '@kb-labs/commit', version: '1.2.0', display: { name: 'Commit Generator' } },
    }] as PluginManifestEntry[];
    const registry = [{
      handle: 'kb-labs', name: 'vibeproxy', fullName: 'Display name',
      identity: '@kb-labs/adapters-vibeproxy', version: '2.0.0', primaryKind: 'adapter',
      featured: false, badges: [], trust: 'trusted', installs: 0,
    }] satisfies MarketplacePackageSummary[];
    const items = [...gatewayCatalogItems(gateway), ...registryCatalogItems(registry)];
    expect(items[1]).toMatchObject({ kind: 'adapter', source: 'registry', identity: '@kb-labs/adapters-vibeproxy' });
    expect(filterCatalogItems(items, 'commit', 'plugin', 'gateway')).toHaveLength(1);
    expect(filterCatalogItems(items, 'vibeproxy', 'adapter', 'registry')).toHaveLength(1);
    expect(filterCatalogItems(items, 'commit', 'adapter', 'all')).toHaveLength(0);
  });
});

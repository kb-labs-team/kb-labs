import { describe, expect, it } from 'vitest';
import type { MarketplacePackageSummary, PluginManifestEntry } from '@kb-labs/studio-data-client';
import {
  filterCatalogItems,
  gatewayCatalogItems,
  getPackageKind,
  isUpdateAvailable,
  mcpDetailPath,
  registryCatalogItems,
  resolveRegistrySummaryIdentity,
  packageDisplayName,
} from '../marketplace-catalog';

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

  it('detects available SemVer updates accurately', () => {
    expect(isUpdateAvailable('1.0.0', '1.0.1')).toBe(true);
    expect(isUpdateAvailable('v1.0.0', 'v1.2.0')).toBe(true);
    expect(isUpdateAvailable('1.2.0', '2.0.0')).toBe(true);
    expect(isUpdateAvailable('1.0.0-alpha.1', '1.0.0')).toBe(true);
    expect(isUpdateAvailable('1.0.0-alpha.1', '1.0.0-alpha.2')).toBe(true);
    expect(isUpdateAvailable('1.0.0', '1.0.0')).toBe(false);
    expect(isUpdateAvailable('2.0.0', '1.9.9')).toBe(false);
    expect(isUpdateAvailable('1.0.0', '1.0.0-beta.1')).toBe(false);
    expect(isUpdateAvailable('', '1.0.0')).toBe(false);
    expect(isUpdateAvailable('invalid', '1.0.0')).toBe(false);
  });

  // case: S-432.7
  it('derives identity and readable display name when Registry summaries omit identity', () => {
    const rawSummaries: MarketplacePackageSummary[] = [
      {
        handle: 'kb-labs',
        name: '@kb-labs/agents',
        fullName: 'kb-labs/@kb-labs/agents',
        version: '2.121.0',
        primaryKind: 'plugin',
        featured: false,
        badges: [],
        trust: 'trusted',
        installs: 12,
      },
      {
        handle: 'acme',
        name: 'cache',
        fullName: 'acme/cache',
        version: '1.0.0',
        primaryKind: 'adapter',
        featured: false,
        badges: [],
        trust: 'trusted',
        installs: 3,
      },
    ];
    expect(resolveRegistrySummaryIdentity(rawSummaries[0]!)).toBe('@kb-labs/agents');
    expect(resolveRegistrySummaryIdentity(rawSummaries[1]!)).toBe('acme/cache');
    const items = registryCatalogItems(rawSummaries);
    expect(items[0]).toMatchObject({
      identity: '@kb-labs/agents',
      name: 'Agents',
      registryHandle: 'kb-labs',
      registryName: '@kb-labs/agents',
    });
    expect(items[1]).toMatchObject({
      identity: 'acme/cache',
      name: 'cache',
      registryHandle: 'acme',
      registryName: 'cache',
    });
    expect(filterCatalogItems(items, 'agents', 'plugin', 'registry')).toHaveLength(1);
    expect(filterCatalogItems(items, 'cache', 'adapter', 'registry')).toHaveLength(1);
  });

  // case: S-436.5
  it('builds canonical encoded MCP detail paths with optional returnTo', () => {
    expect(mcpDetailPath('figma')).toBe('/marketplace/mcp/figma');
    expect(mcpDetailPath('my server', '/marketplace?tab=discover&kind=mcp-server'))
      .toBe('/marketplace/mcp/my%20server?returnTo=%2Fmarketplace%3Ftab%3Ddiscover%26kind%3Dmcp-server');
  });
});

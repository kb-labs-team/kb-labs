import { describe, expect, it } from 'vitest';
import type { StudioPluginEntryV2, StudioRegistryV2 } from '@kb-labs/plugin-contracts';
import { canOpenPluginPage } from './plugin-access';
import { buildPluginNavModel } from './plugin-navigation';
import { getPluginPaletteItems } from './commands';

const plugin: StudioPluginEntryV2 = {
  pluginId: 'fixture', remoteName: 'fixture', remoteEntryUrl: '/remote.js',
  pages: [
    { id: 'first', title: 'First', route: '/p/fixture/first', entry: './First' },
    { id: 'second', title: 'Second', route: '/p/fixture/second', entry: './Second' },
    { id: 'secret', title: 'Secret', route: '/p/fixture/secret', entry: './Secret', permissions: ['secret:read'] },
    { id: 'private', title: 'Private', route: '/p/fixture/private', entry: './Private' },
  ],
  menus: [
    { id: 'group', label: 'Fixture', target: 'first' },
    { id: 'first', label: 'First', target: 'first', parentId: 'group', order: 1 },
    { id: 'second', label: 'Second', target: 'second', parentId: 'group', order: 2 },
    { id: 'secret', label: 'Secret', target: 'secret', parentId: 'group', order: 3 },
    { id: 'private', label: 'Private', target: 'private', permissions: ['private:read'], order: 4 },
  ],
};
const registry: StudioRegistryV2 = {
  schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z', plugins: [plugin],
};

describe('contributed page access', () => {
  // case: S-363.1, S-363.4, S-363.6
  it('orders accessible destinations once and enforces page and menu permissions on direct entry', () => {
    const permissions = new Set<string>();
    expect(buildPluginNavModel(registry, permissions)[0]?.routes.map(r => r.pageId)).toEqual(['first', 'second']);
    expect(canOpenPluginPage(plugin, 'first', permissions)).toBe(true);
    expect(canOpenPluginPage(plugin, 'secret', permissions)).toBe(false);
    expect(canOpenPluginPage(plugin, 'private', permissions)).toBe(false);
    expect(canOpenPluginPage(plugin, 'secret', new Set(['secret:read']))).toBe(true);
    expect(canOpenPluginPage(plugin, 'private', new Set(['private:read']))).toBe(true);
  });

  // case: S-363.4
  it('applies the same ancestor permissions to search and direct entry', () => {
    const restricted = { ...plugin, menus: plugin.menus.map(menu =>
      menu.id === 'group' ? { ...menu, permissions: ['group:read'] } : menu) };
    const registryWithRestriction = { ...registry, plugins: [restricted] };
    expect(canOpenPluginPage(restricted, 'second', new Set())).toBe(false);
    expect(getPluginPaletteItems(registryWithRestriction, new Set()).map(item => item.path)).not.toContain('/p/fixture/second');
    expect(getPluginPaletteItems(registryWithRestriction, new Set(['group:read'])).map(item => item.path)).toContain('/p/fixture/second');
  });

  // case: S-363.5, S-363.9
  it('removes unavailable contributions and revoked destinations from navigation', () => {
    expect(buildPluginNavModel({ ...registry, plugins: [] }, new Set())).toEqual([]);
    const revoked = { ...plugin, menus: plugin.menus?.filter(m => m.target !== 'second') };
    expect(buildPluginNavModel({ ...registry, plugins: [revoked] }, new Set())[0]?.routes.map(r => r.pageId)).toEqual(['first']);
  });
});

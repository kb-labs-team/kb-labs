import { describe, expect, it, vi } from 'vitest';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { getCommands, getPluginPaletteItems } from '../commands';

const config = {
  navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(), invalidateCache: vi.fn(),
  access: {
    canAdminister: false,
    canViewMarketplace: true,
    canManageMarketplaceTrust: false,
    canViewPlatform: false,
    canViewMcp: false,
    canViewUsers: false,
    canViewInvites: false,
    canViewAudit: false,
    canViewLogs: false,
    isLocal: false,
    isMachine: false,
  },
};

describe('Command palette destinations', () => {
  // case: S-120.15
  it('names the theme opposite to the displayed theme', () => {
    for (const [resolvedTheme, title] of [
      ['light', 'Switch to dark theme'],
      ['dark', 'Switch to light theme'],
    ] as const) {
      const commands = getCommands({ ...config, resolvedTheme });
      const command = commands.find(item => item.id === 'action-toggle-theme');
      expect(command?.title).toBe(title);
      expect(command?.tags).toContain('toggle dark mode');
    }
  });

  // case: S-120.14
  it('offers distinct, recognizable destinations and executable commands', () => {
    const commands = getCommands(config);
    for (const [title, path] of [['Dashboard', '/'], ['Activity', '/p/activity'], ['Projects', '/projects'], ['Marketplace', '/marketplace']]) {
      expect(commands.find(command => command.path === path)).toMatchObject({ title, icon: expect.anything() });
    }
    const paths = commands.filter(command => !command.action).map(command => command.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(commands.every(command => !command.title.startsWith('Go to '))).toBe(true);
    const shortcuts = commands.flatMap(command => command.shortcut ? [command.shortcut] : []);
    expect(shortcuts.length).toBeGreaterThan(0);
    expect(shortcuts.every(shortcut => shortcut.trim().length > 0)).toBe(true);
    expect(new Set(shortcuts).size).toBe(shortcuts.length);
    expect(commands.some(command => /open quick search/i.test(command.title))).toBe(false);
    commands.find(command => command.id === 'action-toggle-theme')?.action?.();
    expect(config.toggleTheme).toHaveBeenCalled();
  });

  // case: S-428.1
  it('hides Marketplace command when canViewMarketplace is false', () => {
    const commands = getCommands({
      ...config,
      access: { ...config.access, canViewMarketplace: false },
    });
    expect(commands.find(command => command.id === 'nav-marketplace')).toBeUndefined();
    expect(commands.find(command => command.path === '/marketplace')).toBeUndefined();
  });

  // case: S-120.14
  it('honors plugin page and menu permissions and excludes parameterized routes', () => {
    const registry: StudioRegistryV2 = {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{
        pluginId: 'example', displayName: 'Example', remoteName: 'example', remoteEntryUrl: '/remote.js',
        pages: [
          { id: 'public', title: 'Overview', route: '/p/example', entry: './Overview', icon: 'HomeOutlined' },
          { id: 'private', title: 'Private', route: '/p/example/private', entry: './Private', permissions: ['private:read'] },
          { id: 'menu', title: 'Restricted', route: '/p/example/restricted', entry: './Restricted' },
          { id: 'detail', title: 'Detail', route: '/p/example/:id', entry: './Detail' },
        ],
        menus: [{ id: 'menu', label: 'Restricted', target: 'menu', permissions: ['menu:read'] }],
      }],
    };
    const items = getPluginPaletteItems(registry, new Set());
    expect(items.map(item => item.path)).toEqual(['/p/example']);
    expect(items[0]).toMatchObject({ title: 'Overview', description: 'Example', icon: expect.anything() });
    expect(getPluginPaletteItems(registry, new Set(['private:read', 'menu:read'])).map(item => item.path))
      .toEqual(['/p/example', '/p/example/private', '/p/example/restricted']);
  });
});

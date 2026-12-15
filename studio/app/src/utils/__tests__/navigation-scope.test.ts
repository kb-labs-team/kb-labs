import { describe, expect, it, vi } from 'vitest';
import { applyNavigationCategories } from '../apply-navigation-categories';
import { getCommands } from '../commands';
import type { NavigationItem } from '@/components/ui';

const items: NavigationItem[] = [
  { key: 'dashboard', label: 'Dashboard', path: '/' },
  { key: 'admin', label: 'Administration', path: '/admin' },
  { key: 'settings', label: 'Settings', path: '/settings' },
];

describe('Studio navigation scope', () => {
  it('pins administration above personal settings outside custom categories', () => {
    const result = applyNavigationCategories(items, [
      { id: 'custom', label: 'Custom', order: 0, itemKeys: ['settings', 'admin', 'dashboard'] },
    ]);
    expect(result.map(item => item.key)).toEqual([
      'category-custom', '__settings-divider', 'admin', 'settings',
    ]);
    expect(result[0]?.children?.map(item => item.key)).toEqual(['dashboard']);
  });

  it('offers only commands available in local mode', () => {
    const commands = getCommands({
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(),
      invalidateCache: vi.fn(),
      access: { canAdminister: true, canViewPlatform: true, canViewUsers: false, canViewInvites: false, isMachine: true },
    });
    expect(commands.some(command => command.path === '/settings')).toBe(true);
    expect(commands.some(command => command.path === '/admin')).toBe(true);
    expect(commands.some(command => /users|invites/i.test(command.title))).toBe(false);
    expect(commands.some(command => command.path === '/observability')).toBe(false);
    expect(commands.some(command => command.path === '/settings?tab=developer')).toBe(false);
  });

  it('offers platform administration commands only to platform readers', () => {
    const config = {
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(),
      invalidateCache: vi.fn(),
    };
    const member = getCommands({
      ...config,
      access: { canAdminister: false, canViewPlatform: false, canViewUsers: false, canViewInvites: false, isMachine: false },
    });
    const admin = getCommands({
      ...config,
      access: { canAdminister: true, canViewPlatform: true, canViewUsers: false, canViewInvites: false, isMachine: true },
    });
    for (const path of ['/admin/platform/overview', '/admin/api-routes']) {
      expect(member.some(command => command.path === path)).toBe(false);
      expect(admin.some(command => command.path === path)).toBe(true);
    }
  });

  it('includes user management commands only with the corresponding access', () => {
    const commands = getCommands({
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(),
      invalidateCache: vi.fn(),
      access: { canAdminister: true, canViewPlatform: true, canViewUsers: true, canViewInvites: true, isMachine: false },
    });
    expect(commands.some(command => command.path === '/admin/users')).toBe(true);
    expect(commands.some(command => command.path === '/admin/invites')).toBe(true);
  });
});

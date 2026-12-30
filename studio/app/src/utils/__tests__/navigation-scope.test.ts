import { describe, expect, it, vi } from 'vitest';
import { getCommands } from '../commands';

describe('Studio navigation scope', () => {

  it('offers only commands available in local mode', () => {
    const commands = getCommands({
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(),
      invalidateCache: vi.fn(),
      access: { canAdminister: true, canViewMarketplace: true, canManageMarketplaceTrust: true, canViewPlatform: true, canViewMcp: true, canViewUsers: false, canViewInvites: false, canViewAudit: false, canViewLogs: false, isLocal: false, isMachine: true },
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
      access: { canAdminister: false, canViewMarketplace: false, canManageMarketplaceTrust: false, canViewPlatform: false, canViewMcp: false, canViewUsers: false, canViewInvites: false, canViewAudit: false, canViewLogs: false, isLocal: false, isMachine: false },
    });
    const admin = getCommands({
      ...config,
      access: { canAdminister: true, canViewMarketplace: true, canManageMarketplaceTrust: true, canViewPlatform: true, canViewMcp: true, canViewUsers: false, canViewInvites: false, canViewAudit: false, canViewLogs: false, isLocal: false, isMachine: true },
    });
    for (const path of ['/admin/platform/overview', '/admin/api-routes']) {
      expect(member.some(command => command.path === path)).toBe(false);
      expect(admin.some(command => command.path === path)).toBe(true);
    }
  });

  it('includes user management, roles, and API token commands only with the corresponding access', () => {
    const commands = getCommands({
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(),
      invalidateCache: vi.fn(),
      access: {
        canAdminister: true,
        canViewMarketplace: true,
        canManageMarketplaceTrust: true,
        canViewPlatform: true,
        canViewMcp: true,
        canViewUsers: true,
        canViewInvites: true,
        canViewRoles: true,
        canManageApiTokens: true,
        canViewAudit: true,
        canViewLogs: true,
        isLocal: false,
        isMachine: false,
      },
    });
    expect(commands.some(command => command.path === '/admin/users')).toBe(true);
    expect(commands.some(command => command.path === '/admin/invites')).toBe(true);
    expect(commands.some(command => command.path === '/admin/roles')).toBe(true);
    expect(commands.some(command => command.path === '/account/tokens')).toBe(true);

    const limited = getCommands({
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(), refreshRegistry: vi.fn(),
      invalidateCache: vi.fn(),
      access: {
        canAdminister: false,
        canViewMarketplace: false,
        canManageMarketplaceTrust: false,
        canViewPlatform: false,
        canViewMcp: false,
        canViewUsers: false,
        canViewInvites: false,
        isMachine: true,
      },
    });
    expect(limited.some(command => command.path === '/admin/roles')).toBe(false);
    expect(limited.some(command => command.path === '/account/tokens')).toBe(false);
  });
});

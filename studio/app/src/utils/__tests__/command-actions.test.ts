import { describe, expect, it, vi } from 'vitest';
import { getCommands } from '../commands';

describe('registry command access', () => {
  // case: S-120.16
  it('only offers cache invalidation when the caller can operate the selected project', () => {
    const config = {
      navigate: vi.fn(), resolvedTheme: 'light' as const, toggleTheme: vi.fn(),
      refreshRegistry: vi.fn(), invalidateCache: vi.fn(), copyRegistryUrl: vi.fn(),
      access: { canAdminister: false, canViewMarketplace: false, canManageMarketplaceTrust: false, canViewPlatform: false, canViewMcp: false, canViewUsers: false, canViewInvites: false, canViewAudit: false, canViewLogs: false, isLocal: false, isMachine: false },
    };
    expect(getCommands({ ...config, canInvalidateCache: false }).some(item => item.id === 'action-invalidate-cache')).toBe(false);
    expect(getCommands({ ...config, canInvalidateCache: true }).some(item => item.id === 'action-invalidate-cache')).toBe(true);
    const copy = getCommands({ ...config, canInvalidateCache: false }).find(item => item.id === 'action-copy-registry-url');
    copy?.action?.();
    expect(config.copyRegistryUrl).toHaveBeenCalledOnce();
  });
});

import { describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { getStudioAccess } from '../studio-access';
import type { AuthState } from '../auth-provider';

function makeAuth(permissions: string[]): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'u-1', email: 'user@example.com', tenantId: 't-1' },
    permissions: new Set(permissions),
    login: async () => undefined,
    logout: async () => undefined,
  } as unknown as AuthState;
}

describe('Marketplace RBAC access projection', () => {
  // case: S-431.1
  it('defines additive marketplace:read and marketplace:trust permissions in core-contracts', () => {
    const perms = PERMISSIONS as Record<string, string>;
    expect(perms.MARKETPLACE_READ).toBe('marketplace:read');
    expect(perms.MARKETPLACE_TRUST).toBe('marketplace:trust');
  });

  // case: S-431.1
  it('hides Marketplace from viewer and developer roles holding only plugins:read', () => {
    const access = getStudioAccess(makeAuth([PERMISSIONS.PLUGINS_READ])) as unknown as {
      canViewMarketplace?: boolean;
      canManageMarketplaceTrust?: boolean;
    };
    expect(access.canViewMarketplace).toBe(false);
    expect(access.canManageMarketplaceTrust).toBe(false);
  });

  // case: S-431.2
  it('grants Marketplace visibility for marketplace:read and trust control only for marketplace:trust or wildcard', () => {
    const auditor = getStudioAccess(makeAuth(['marketplace:read'])) as unknown as {
      canViewMarketplace?: boolean;
      canManageMarketplaceTrust?: boolean;
    };
    expect(auditor.canViewMarketplace).toBe(true);
    expect(auditor.canManageMarketplaceTrust).toBe(false);

    const trustedAdmin = getStudioAccess(makeAuth(['marketplace:read', 'marketplace:trust'])) as unknown as {
      canViewMarketplace?: boolean;
      canManageMarketplaceTrust?: boolean;
    };
    expect(trustedAdmin.canViewMarketplace).toBe(true);
    expect(trustedAdmin.canManageMarketplaceTrust).toBe(true);

    const owner = getStudioAccess(makeAuth(['*'])) as unknown as {
      canViewMarketplace?: boolean;
      canManageMarketplaceTrust?: boolean;
    };
    expect(owner.canViewMarketplace).toBe(true);
    expect(owner.canManageMarketplaceTrust).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import type { AuthState } from '../../../../auth/auth-provider';
import { canManageInstalledPackage, canManagePackage } from '../marketplace-access';

function auth(permissions: Extract<AuthState, { status: 'authenticated' }>['permissions']): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'user', email: 'user@example.com', tenantId: 'tenant' },
    permissions,
    login: async () => {},
    logout: async () => {},
  };
}

describe('Marketplace write access', () => {
  // cases: S-182.3, S-182.6, S-342.4
  it('uses the write permission for each package kind', () => {
    const pluginWriter = auth(new Set(['plugins:write']));
    const platformWriter = auth(new Set(['platform-settings:write']));
    expect(canManagePackage(pluginWriter, 'plugin')).toBe(true);
    expect(canManagePackage(pluginWriter, 'adapter')).toBe(false);
    expect(canManagePackage(platformWriter, 'plugin')).toBe(false);
    expect(canManagePackage(platformWriter, 'adapter')).toBe(true);
  });

  // cases: S-182.8, S-182.13, S-182.16
  it('checks scope-aware permissions for installed plugins and adapters', () => {
    const pluginWriter = auth(new Set(['plugins:write']));
    const platformWriter = auth(new Set(['platform-settings:write']));
    const owner = auth(new Set(['*']));
    expect(canManageInstalledPackage(pluginWriter, 'plugin', 'project')).toBe(true);
    expect(canManageInstalledPackage(pluginWriter, 'plugin', 'platform')).toBe(false);
    expect(canManageInstalledPackage(pluginWriter, 'adapter', 'platform')).toBe(false);
    expect(canManageInstalledPackage(platformWriter, 'plugin', 'project')).toBe(false);
    expect(canManageInstalledPackage(platformWriter, 'plugin', 'platform')).toBe(true);
    expect(canManageInstalledPackage(platformWriter, 'adapter', 'platform')).toBe(true);
    expect(canManageInstalledPackage(owner, 'plugin', 'project')).toBe(true);
    expect(canManageInstalledPackage(owner, 'plugin', 'platform')).toBe(true);
    expect(canManageInstalledPackage(owner, 'adapter', 'platform')).toBe(true);
  });

  it('denies access before authentication and to readers', () => {
    expect(canManagePackage({ ...auth(new Set(['plugins:write'])), status: 'loading', user: undefined }, 'plugin')).toBe(false);
    expect(canManagePackage(auth(new Set(['platform-settings:read'])), 'plugin')).toBe(false);
  });
});

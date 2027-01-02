/** @vitest-environment jsdom */
// cases: S-362.1, S-362.13, S-103.8
import { describe, expect, it } from 'vitest';
import type { StudioAccess } from '../../../auth/studio-access';
import { buildSettingsNavigation } from '../settings-navigation';

const t = (_key: string, _params?: Readonly<Record<string, string | number>>, fallback?: string) => fallback ?? _key;

function makeAccess(overrides: Partial<StudioAccess>): StudioAccess {
  return {
    canAdminister: false,
    canViewMarketplace: false,
    canManageMarketplaceTrust: false,
    canViewPlatform: false,
    canViewMcp: false,
    canViewUsers: false,
    canViewInvites: false,
    isMachine: false,
    ...overrides,
  };
}

describe('Settings & Account navigation', () => {
  it('places API tokens inside an Account group for local operators without Sessions or Password', () => {
    const nav = buildSettingsNavigation({
      access: makeAccess({ isLocalOperator: true, canManageApiTokens: true, isMachine: true }),
      canManageProjectAccess: false,
      t,
    });
    expect(nav.children?.slice(0, 2).map(c => c.path)).toEqual([
      '/settings', '/settings/navigation',
    ]);
    const account = nav.children?.find(c => c.key === 'settings-account');
    expect(account?.type).toBe('group');
    expect(account?.label).toBe('Account');
    expect(account?.children?.map(c => [c.label, c.path])).toEqual([
      ['API tokens', '/account/tokens'],
    ]);
    expect(nav.children?.find(c => c.key === 'settings-project')).toBeUndefined();
  });

  it('shows API tokens, Sessions, and Password for secured human members', () => {
    const nav = buildSettingsNavigation({
      access: makeAccess({ canManageApiTokens: true, canManagePersonalConnections: true, isMachine: false }),
      canManageProjectAccess: false,
      t,
    });
    const account = nav.children?.find(c => c.key === 'settings-account');
    expect(account?.type).toBe('group');
    expect(account?.children?.map(c => [c.label, c.path])).toEqual([
      ['API tokens', '/account/tokens'],
      ['Personal MCP servers', '/account/connections'],
      ['My usage & limits', '/account/quotas'],
      ['Sessions', '/account/sessions'],
      ['Sign-in methods', '/account/identities'],
      ['Password', '/account/password'],
    ]);
    expect(nav.children?.find(c => c.key === 'settings-project')).toBeUndefined();
  });

  it('adds Project group with Project access for secured project admins', () => {
    const nav = buildSettingsNavigation({
      access: makeAccess({ canManageApiTokens: true, isMachine: false }),
      canManageProjectAccess: true,
      t,
    });
    const project = nav.children?.find(c => c.key === 'settings-project');
    expect(project?.type).toBe('group');
    expect(project?.label).toBe('Project');
    expect(project?.children?.map(c => [c.label, c.path])).toEqual([
      ['Project access', '/settings/access'],
    ]);
  });

  it('omits Account and Project groups for nonlocal machine identities', () => {
    const nav = buildSettingsNavigation({
      access: makeAccess({ isMachine: true, isLocalOperator: false, canManageApiTokens: false }),
      canManageProjectAccess: true,
      t,
    });
    expect(nav.children?.map(c => c.path)).toEqual([
      '/settings', '/settings/navigation',
    ]);
    expect(nav.children?.find(c => c.key === 'settings-account')).toBeUndefined();
    expect(nav.children?.find(c => c.key === 'settings-project')).toBeUndefined();
  });
});

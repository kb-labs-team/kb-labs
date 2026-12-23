import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { permissionSetAllows } from '@kb-labs/plugin-contracts';
import { usePermissions } from '../use-permissions';
import { browserPermissionSetAllows } from '../permission-resolver';
import { PageContextProvider, type PageContext } from '../page-context';

function makeWrapper(permissions: string[], pluginId = '@acme/release-pro') {
  const ctx: PageContext = {
    pageId: 'release.dashboard',
    pluginId,
    config: {},
    permissions,
  };
  return ({ children }: { children: ReactNode }) => (
    <PageContextProvider value={ctx}>{children}</PageContextProvider>
  );
}

describe('usePermissions', () => {
  // case: S-403.4
  it('resolves short capability slugs against the active pluginId', () => {
    const { result } = renderHook(() => usePermissions(), {
      wrapper: makeWrapper([
        'plugin:@acme/release-pro:access',
        'plugin:@acme/release-pro:approve-prod',
        'plugin:@acme/audit-helper:force-push',
      ]),
    });

    expect(result.current.hasPermission('approve-prod')).toBe(true);
    expect(result.current.hasPermission('plugin:@acme/release-pro:approve-prod')).toBe(true);
    // Same slug granted to a different plugin must NOT satisfy @acme/release-pro
    expect(result.current.hasPermission('force-push')).toBe(false);
  });

  // case: S-403.4
  it('supports canonical platform permissions alongside plugin capabilities', () => {
    const { result } = renderHook(() => usePermissions(), {
      wrapper: makeWrapper(['workflows:read', 'projects:read']),
    });
    expect(result.current.hasPermission('workflows:read')).toBe(true);
    expect(result.current.hasPermission('workflows:write')).toBe(false);
  });

  // case: S-403.5
  it('returns true for short slugs and platform permissions when wildcard "*" is granted', () => {
    const { result } = renderHook(() => usePermissions(), {
      wrapper: makeWrapper(['*']),
    });
    expect(result.current.hasPermission('force-push')).toBe(true);
    expect(result.current.hasPermission('approve-prod')).toBe(true);
    expect(result.current.hasPermission('workflows:write')).toBe(true);
  });

  // case: S-403.3
  // case: S-403.4
  // case: S-403.5
  it('throws KB_RUNTIME_INPUT_INVALID on foreign plugin namespaces and malformed inputs even under wildcard "*"', () => {
    const { result: restricted } = renderHook(() => usePermissions(), {
      wrapper: makeWrapper(['plugin:@acme/release-pro:access']),
    });
    expect(() =>
      restricted.current.hasPermission('plugin:@acme/audit-helper:approve-prod'),
    ).toThrowError(
      expect.objectContaining({
        code: 'KB_RUNTIME_INPUT_INVALID',
      }),
    );

    const { result: wildcard } = renderHook(() => usePermissions(), {
      wrapper: makeWrapper(['*']),
    });
    expect(() =>
      wildcard.current.hasPermission('plugin:@acme/audit-helper:approve-prod'),
    ).toThrowError(
      expect.objectContaining({
        code: 'KB_RUNTIME_INPUT_INVALID',
      }),
    );
    expect(() => wildcard.current.hasPermission('*')).toThrowError(
      expect.objectContaining({
        code: 'KB_RUNTIME_INPUT_INVALID',
      }),
    );
  });

  it('exposes all raw permissions from PageContext', () => {
    const { result } = renderHook(() => usePermissions(), {
      wrapper: makeWrapper(['a', 'b', 'c']),
    });
    expect(result.current.permissions).toEqual(['a', 'b', 'c']);
  });

  // case: S-403.4
  // case: S-403.5
  it('maintains 1-to-1 parity with @kb-labs/plugin-contracts permissionSetAllows across valid and invalid inputs', () => {
    const grants = new Set(['plugin:@acme/release-pro:approve-prod', 'workflows:read']);
    for (const input of [
      'approve-prod',
      'force-push',
      'plugin:@acme/release-pro:approve-prod',
      'workflows:read',
      'workflows:write',
      'iam:roles:manage',
      'project:members:manage',
    ]) {
      expect(browserPermissionSetAllows(grants, input, '@acme/release-pro')).toBe(
        permissionSetAllows(grants, input, '@acme/release-pro'),
      );
    }

    for (const badInput of [
      '*',
      '',
      'plugin:@acme/audit-helper:approve-prod',
      'unknown-ns:read',
    ]) {
      expect(() => browserPermissionSetAllows(new Set(['*']), badInput, '@acme/release-pro')).toThrow();
      expect(() => permissionSetAllows(new Set(['*']), badInput, '@acme/release-pro')).toThrow();
    }
  });
});

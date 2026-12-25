import { describe, expect, it } from 'vitest';
import { PluginError, type PluginContextV3 } from '@kb-labs/sdk';
import { assertProjectPluginsWrite } from '../rest/handlers/operator-gate.js';

function makeCtx(options: {
  securedMode: boolean;
  permissions?: string[];
  authenticated?: boolean;
}): PluginContextV3 {
  const permissions = options.permissions ?? [];
  return {
    host: 'rest',
    hostContext: { host: 'rest', method: 'GET', path: '/settings', securedMode: options.securedMode },
    caller: {
      authenticated: options.authenticated ?? true,
      principalId: 'u-1',
      principalType: 'user',
      tenantId: 'default',
      permissions,
      hasPermission: (perm: string) => permissions.includes('*') || permissions.includes(perm),
      requirePermission: (perm: string) => {
        if (!permissions.includes('*') && !permissions.includes(perm)) {
          throw new PluginError(`Missing ${perm}`, 'KB_AUTH_FORBIDDEN', { permission: perm });
        }
      },
    },
  } as unknown as PluginContextV3;
}

describe('agents shared project settings RBAC (ADR-0065)', () => {
  // case: S-417.6
  it('denies developer lacking plugins:write in secured mode and allows project-admin and local mode', () => {
    expect(() =>
      assertProjectPluginsWrite(makeCtx({ securedMode: true, permissions: ['projects:read', 'plugins:read', 'activity:answer'] })),
    ).toThrow(PluginError);

    expect(() =>
      assertProjectPluginsWrite(makeCtx({ securedMode: true, permissions: ['projects:read', 'plugins:read', 'plugins:write'] })),
    ).not.toThrow();

    expect(() =>
      assertProjectPluginsWrite(makeCtx({ securedMode: false, permissions: [] })),
    ).not.toThrow();
  });
});

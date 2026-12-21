import { describe, expect, it } from 'vitest';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { resolveActivityIdentity, isLocalActivityMode } from '../activity-identity.js';

describe('Activity identity resolution', () => {
  it('requires explicit local configuration or a verified forwarded identity', () => {
    expect(isLocalActivityMode({ access: { mode: 'local' } })).toBe(true);
    expect(isLocalActivityMode(undefined)).toBe(false);
    expect(resolveActivityIdentity({}, 'project', false, undefined)).toBeUndefined();
    expect(resolveActivityIdentity({}, 'project', true, undefined)).toMatchObject({ tenantId: 'local', permissions: ['*'] });
    const headers = forwardedIdentityHeaders({ type: 'machine', userId: 'publisher', namespaceId: 'tenant', tier: 'free', permissions: ['activity:read'] }, 'secret');
    expect(resolveActivityIdentity(headers, 'project', false, 'wrong')).toBeUndefined();
    expect(resolveActivityIdentity(headers, 'project', false, 'secret')).toEqual({
      projectId: 'project',
      tenantId: 'tenant',
      userId: 'publisher',
      mode: 'secured',
      securedMode: true,
      permissions: ['activity:read'],
    });
    expect(resolveActivityIdentity(headers, undefined, true, 'secret')).toEqual({
      projectId: '_platform',
      tenantId: 'tenant',
      userId: 'publisher',
      mode: 'local',
      securedMode: false,
      permissions: ['activity:read'],
    });
  });
});

// case: S-369.10
it('grants operator decisions only to authenticated sessions with answer permission', () => {
  const user = { type: 'user' as const, userId: 'a', namespaceId: 'tenant', tier: 'pro' as const, permissions: ['activity:answer'] };
  const resolve = (auth: Parameters<typeof forwardedIdentityHeaders>[0]) =>
    resolveActivityIdentity(forwardedIdentityHeaders(auth, 'secret'), 'project', false, 'secret')?.canApprove;
  expect(resolve(user)).toBeFalsy();
  expect(resolve({ ...user, source: 'browser-session' })).toBe(true);
  expect(resolve({ ...user, source: 'browser-session', permissions: [] })).toBeFalsy();
  expect(resolveActivityIdentity({}, 'project', true, undefined)?.canApprove).toBe(true);
});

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
      projectId: 'project', tenantId: 'tenant', permissions: ['activity:read'],
    });
    expect(resolveActivityIdentity(headers, undefined, true, 'secret')).toBeUndefined();
  });
});

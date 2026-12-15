import { describe, expect, it } from 'vitest';
import { activityIdentity, localActivityIdentity } from '../activity-identity.js';

describe('Activity identity', () => {
  it('preserves verified permissions and project scope', () => {
    const identity = activityIdentity({
      type: 'machine', userId: 'agent', tokenId: 'token', namespaceId: 'tenant',
      tier: 'free', permissions: ['activity:read'],
    }, 'project');
    expect(identity).toEqual({ tenantId: 'tenant', projectId: 'project', actorId: 'agent',
      actorType: 'machine', permissions: ['activity.read'] });
  });

  it('does not elevate a token impersonating the local operator or a user token to human', () => {
    const auth = { type: 'machine' as const, userId: 'local-admin', tokenId: 'token',
      namespaceId: 'local', tier: 'free' as const, permissions: [] };
    expect(activityIdentity(auth, 'project').permissions).toEqual([]);
    expect(activityIdentity({ ...auth, type: 'user' }, 'project').actorType).toBe('shared');
    expect(localActivityIdentity('project')).toMatchObject({ actorId: 'local-admin', permissions: ['*'] });
  });
});

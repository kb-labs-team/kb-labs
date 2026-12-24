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

it('recognizes only a verified browser user session as human', () => {
  const auth = { type: 'user' as const, userId: 'u', namespaceId: 'tenant',
    tier: 'free' as const, permissions: ['activity:approve'] };
  expect(activityIdentity({ ...auth, source: 'browser-session' }, 'project')).toMatchObject({
    actorType: 'human', permissions: ['activity.approve'],
  });
  expect(activityIdentity(auth, 'project').actorType).toBe('shared');
  expect(activityIdentity({ ...auth, type: 'machine', source: 'browser-session' }, 'project').actorType).toBe('machine');
});

it('marks only the explicitly verified local operator', () => {
  const local = { type: 'machine' as const, userId: 'local-admin', namespaceId: 'local',
    tier: 'enterprise' as const, permissions: [] };
  expect(activityIdentity({ ...local, source: 'local-studio' }, 'project')).toMatchObject({
    actorType: 'machine', localOperator: true,
  });
  expect(activityIdentity(local, 'project')).not.toHaveProperty('localOperator');
  expect(activityIdentity({ ...local, tokenId: 'token', source: 'local-studio' }, 'project'))
    .not.toHaveProperty('localOperator');
  expect(activityIdentity({ ...local, userId: 'other', source: 'local-studio' }, 'project'))
    .not.toHaveProperty('localOperator');
});

it('preserves wildcard permission for a verified admin principal without elevating empty permissions', () => {
  expect(activityIdentity({
    type: 'user',
    userId: 'admin',
    namespaceId: 'tenant',
    tier: 'enterprise',
    source: 'browser-session',
    permissions: ['*'],
  }, 'project')).toMatchObject({
    actorType: 'human',
    permissions: ['*'],
  });
  expect(activityIdentity({
    type: 'user',
    userId: 'viewer',
    namespaceId: 'tenant',
    tier: 'free',
    source: 'browser-session',
    permissions: [],
  }, 'project')).toMatchObject({
    actorType: 'human',
    permissions: [],
  });
});

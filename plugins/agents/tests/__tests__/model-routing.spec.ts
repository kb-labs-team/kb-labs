import { describe, expect, it } from 'vitest';
import { resolveModelSettings, selectInitialTier } from '../../src/model-routing.js';
import { planRevision, isApprovedRevision } from '../../src/rest/plan-revision.js';
import type { TaskPlan } from '../../src/contracts/index.js';

describe('model routing and approval', () => {
  // case: S-368.6
  // case: S-368.1
  it('rejects unsupported effort and selects an initial tier with a reason', () => {
    expect(() => resolveModelSettings({ tier: 'small', effort: 'extreme' })).toThrow(/effort/i);
    expect(resolveModelSettings({ tier: 'small', effort: 'high' })).toEqual({ tier: 'small', effort: 'high' });
    expect(selectInitialTier('auto', 'small').tier).toBe('small');
    expect(resolveModelSettings({ tier: 'large', effort: 'default' })).toEqual({ tier: 'large', effort: 'default' });
    expect(selectInitialTier('auto')).toMatchObject({ tier: 'medium', reason: expect.any(String) });
    expect(() => selectInitialTier('large', 'medium')).toThrow(/maximum/);
    expect(selectInitialTier('large')).toMatchObject({ tier: 'large', reason: expect.any(String) });
  });
  // case: S-368.4
  it('rejects approval of a changed plan', () => {
    const plan = {
      id: 'p', sessionId: 's', task: 'task', mode: 'plan', phases: [], complexity: 'simple',
      createdAt: '2026-01-01', updatedAt: '2026-01-01', status: 'draft',
    } satisfies TaskPlan;
    const revision = planRevision(plan);
    const approved = { ...plan, status: 'approved' as const, approvedAt: 'now', approvalRevision: revision };
    expect(isApprovedRevision(approved, revision)).toBe(true);
    expect(isApprovedRevision({ ...approved, task: 'changed' }, revision)).toBe(false);
    expect(isApprovedRevision({ ...approved, status: 'spec_ready' }, revision)).toBe(false);
  });
});

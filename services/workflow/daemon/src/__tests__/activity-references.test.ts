import { describe, expect, it, vi } from 'vitest';
import { resolveWorkflowActivityReference } from '../activity-references.js';

describe('workflow activity references', () => {
  // case: S-361.5
  it('resolves an existing schedule only within its project namespace', async () => {
    const getCron = (id: string) => id === 'nightly' ? { id } : undefined;
    const reference = { label: 'Nightly', entityRef: { kind: 'workflow-cron', id: 'nightly' } };
    await expect(resolveWorkflowActivityReference(reference, { tenantId: 'tenant' }, async () => null, getCron))
      .resolves.toMatchObject({ available: true, href: '/p/workflows/crons' });
    await expect(resolveWorkflowActivityReference(reference, { tenantId: 'tenant' }, async () => null, () => undefined))
      .resolves.toMatchObject({ available: false });
  });
  // case: S-354.7
  it('resolves only project-tenant owned run and step references', async () => {
    const getRun = vi.fn(async (id: string) => id === 'run-1' ? {
      id, activityTenantId: 'tenant', jobs: [{ steps: [{ id: 'run-1:job:0' }] }],
    } : null);
    const context = { tenantId: 'tenant' };
    await expect(resolveWorkflowActivityReference({ label: 'Run', entityRef: { kind: 'workflow-run', id: 'run-1' } }, context, getRun))
      .resolves.toMatchObject({ available: true, href: '/p/workflows/runs/run-1' });
    await expect(resolveWorkflowActivityReference({ label: 'Step', entityRef: { kind: 'workflow-step', id: 'run-1:job:0' } }, context, getRun))
      .resolves.toMatchObject({ available: true, href: '/p/workflows/runs/run-1?stepId=run-1%3Ajob%3A0' });
    await expect(resolveWorkflowActivityReference({ label: 'Run', entityRef: { kind: 'workflow-run', id: 'run-1' } }, { tenantId: 'other' }, getRun))
      .resolves.toMatchObject({ available: false });
    await expect(resolveWorkflowActivityReference({ label: 'Step', entityRef: { kind: 'workflow-step', id: 'run-1:job:99' } }, context, getRun))
      .resolves.toMatchObject({ available: false });
  });
});

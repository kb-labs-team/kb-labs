import type { ActivityContext, ActivityReference } from '@kb-labs/core-platform';

interface ReferencedRun {
  id: string;
  activityTenantId?: string;
  jobs: Array<{ steps: Array<{ id: string }> }>;
}

/** Resolve a reference only after the caller has verified the project permission. */
export async function resolveWorkflowActivityReference(
  reference: ActivityReference,
  context: Pick<ActivityContext, 'tenantId'>,
  getRun: (id: string) => Promise<ReferencedRun | null>,
  getCron?: (id: string) => { id: string } | undefined,
): Promise<{ available: boolean; href?: string; reason?: string }> {
  const entity = reference.entityRef;
  const unavailable = () => ({ available: false, reason: 'Workflow reference is unavailable in this project.' });
  if (entity?.kind === 'workflow-cron') {
    return getCron?.(entity.id) ? { available: true, href: '/p/workflows/crons' } : unavailable();
  }
  if (!entity || !['workflow-run', 'workflow-step'].includes(entity.kind)) { return unavailable(); }
  const runId = entity.kind === 'workflow-run' ? entity.id : entity.id.split(':')[0];
  if (!runId) { return unavailable(); }
  const run = await getRun(runId);
  if (!run || run.id !== runId || (run.activityTenantId ?? 'local') !== context.tenantId) { return unavailable(); }
  if (entity.kind === 'workflow-step' && !run.jobs.some(job => job.steps.some(step => step.id === entity.id))) { return unavailable(); }
  const href = '/p/workflows/runs/' + encodeURIComponent(run.id);
  return { available: true, href: entity.kind === 'workflow-step' ? href + '?stepId=' + encodeURIComponent(entity.id) : href };
}

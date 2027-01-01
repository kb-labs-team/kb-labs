import { continuesAfterFailure } from '../step-failure.js';
import type { WorkflowExecutionSummary } from '@kb-labs/workflow-contracts';

const MAX_JOBS = 32;
const MAX_STEPS = 32;
const MAX_NEEDS = 32;
const MAX_LABEL = 160;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function label(value: string): string {
  return value.slice(0, MAX_LABEL);
}

/** Project only scheduling metadata. Never expose commands, inputs, or environment. */
export function summarizeWorkflowExecution(spec: unknown): WorkflowExecutionSummary | undefined {
  if (!record(spec) || !record(spec.jobs)) { return undefined; }
  let truncated = false;
  const entries = Object.entries(spec.jobs);
  if (entries.length > MAX_JOBS) { truncated = true; }
  const jobs: WorkflowExecutionSummary['jobs'] = [];
  for (const [id, job] of entries.slice(0, MAX_JOBS)) {
    if (!record(job) || !Array.isArray(job.steps) || (job.runsOn !== 'local' && job.runsOn !== 'sandbox')) {
      truncated = true;
      continue;
    }
    const needs = Array.isArray(job.needs) ? job.needs.filter((item): item is string => typeof item === 'string') : [];
    if (needs.length > MAX_NEEDS || job.steps.length > MAX_STEPS || id.length > MAX_LABEL ||
      needs.some((item) => item.length > MAX_LABEL)) { truncated = true; }
    const steps: WorkflowExecutionSummary['jobs'][number]['steps'] = [];
    for (const step of job.steps.slice(0, MAX_STEPS)) {
      if (!record(step) || typeof step.name !== 'string') {
        truncated = true;
        continue;
      }
      const uses = typeof step.uses === 'string' ? step.uses :
        typeof step.run === 'string' ? 'builtin:shell' : undefined;
      if (step.name.length > MAX_LABEL || (uses?.length ?? 0) > MAX_LABEL) { truncated = true; }
      steps.push({
        name: label(step.name),
        ...(uses !== undefined ? { uses: label(uses) } : {}),
        continueOnError: continuesAfterFailure(uses, step.continueOnError === true),
        ...(typeof step.if === 'string' ? { conditional: true } : {}),
      });
    }
    jobs.push({
      id: label(id),
      runsOn: job.runsOn,
      needs: needs.slice(0, MAX_NEEDS).map(label),
      steps,
      ...(typeof job.if === 'string' ? { conditional: true } : {}),
    });
  }
  return { implementation: {
    worker: 'services/workflow/daemon/src/worker.ts',
    coordinator: 'services/workflow/engine/src/run-coordinator.ts',
  }, scheduling: { steps: 'sequential', jobs: 'dependencies' }, jobs, truncated };
}

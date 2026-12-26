import { describe, expect, it } from 'vitest';
import {
  computeRunDurationMs,
  deriveEffectiveJobStatus,
  deriveEffectiveRunStatus,
  deriveEffectiveStepDisplayStatus,
  deriveEffectiveStepStatus,
  formatShortRunId,
  presentWorkflowIdentity,
  translateWorkflowStatus,
  type JobStatusInput,
  type RunDurationInput,
  type RunStatusInput,
} from '../components/shared/workflow-presentation';

const identityT = (_key: string, _params?: Record<string, string | number>, fallback?: string) =>
  fallback ?? _key;

describe('workflow-presentation', () => {
  it('formats short run IDs consistently with first 8 chars', () => {
    expect(formatShortRunId('a44ca89e-9812-446d-aa0c-d7c05201f409')).toBe('#a44ca89e');
    expect(formatShortRunId('d4fa165f-ce4c-411f-82ab-688aae57eae1')).toBe('#d4fa165f');
    expect(formatShortRunId('')).toBe('');
  });

  it('humanizes plugin background jobs and extracts source badge and version', () => {
    const id = presentWorkflowIdentity({ name: 'job-@kb-labs/ops:ops-fast-collect@1.0.0' });
    expect(id.title).toBe('Ops Fast Collect');
    expect(id.sourceBadge).toBe('Ops');
    expect(id.version).toBe('1.0.0');
    expect(id.isSystemJob).toBe(true);
    expect(id.technicalId).toBe('job-@kb-labs/ops:ops-fast-collect@1.0.0');
  });

  it('demotes long English sentence names into subtitle for catalog entries', () => {
    const id = presentWorkflowIdentity({
      id: '@kb-labs/finops:job:finops-sync',
      name: 'Collects GitHub Actions cost snapshots and evaluates FinOps anomalies every 2 hours',
      source: 'plugin',
      pluginId: '@kb-labs/finops',
    });
    expect(id.title).toBe('FinOps Sync');
    expect(id.subtitle).toContain('Collects GitHub Actions');
    expect(id.sourceBadge).toBe('FinOps');
    expect(id.isSystemJob).toBe(true);
  });

  it('keeps standalone project YAML workflows clean', () => {
    const id = presentWorkflowIdentity({
      id: 'diamond-release-pipeline',
      name: 'diamond-release-pipeline',
      description: 'Build once and deploy safely.',
      source: 'standalone',
    });
    expect(id.title).toBe('diamond-release-pipeline');
    expect(id.subtitle).toBe('Build once and deploy safely.');
    expect(id.isSystemJob).toBe(false);
  });

  it('promotes waiting_approval from nested steps onto effective run status', () => {
    const run = {
      status: 'running',
      jobs: [
        { status: 'running', steps: [{ status: 'success' }] },
        { status: 'running', steps: [{ status: 'waiting_approval' }] },
      ],
    } satisfies RunStatusInput;
    expect(deriveEffectiveRunStatus(run)).toBe('waiting_approval');
  });

  it('derives waiting_event from metadata.waitReason === "wait-event" across step, job, and run', () => {
    const waitingEventStep = {
      status: 'waiting_child',
      metadata: { waitReason: 'wait-event' },
    } as const;
    expect(deriveEffectiveStepStatus(waitingEventStep, 'running')).toBe('waiting_child');
    expect(deriveEffectiveStepDisplayStatus(waitingEventStep, 'running')).toBe('waiting_event');

    const job = {
      status: 'running',
      steps: [waitingEventStep],
    } satisfies JobStatusInput;
    expect(deriveEffectiveJobStatus(job, 'running')).toBe('waiting_event');

    const run = {
      status: 'running',
      jobs: [job],
    } satisfies RunStatusInput;
    expect(deriveEffectiveRunStatus(run)).toBe('waiting_event');

    // waiting_approval takes precedence over waiting_event
    const mixedRun = {
      status: 'running',
      jobs: [
        job,
        { status: 'running', steps: [{ status: 'waiting_approval' }] },
      ],
    } satisfies RunStatusInput;
    expect(deriveEffectiveRunStatus(mixedRun)).toBe('waiting_approval');
  });

  it('keeps waiting_child distinct when metadata.waitReason is absent', () => {
    const childStep = { status: 'waiting_child' } as const;
    expect(deriveEffectiveStepDisplayStatus(childStep, 'running')).toBe('waiting_child');
    expect(
      deriveEffectiveJobStatus(
        { status: 'running', steps: [childStep] } satisfies JobStatusInput,
        'running',
      ),
    ).toBe('waiting_child');
    expect(
      deriveEffectiveRunStatus({
        status: 'running',
        jobs: [{ status: 'running', steps: [childStep] }],
      } satisfies RunStatusInput),
    ).toBe('waiting_child');
  });

  it('reconciles job status to failed when a child step failed', () => {
    const job = {
      status: 'running',
      steps: [{ status: 'failed' }, { status: 'queued' }],
    } satisfies JobStatusInput;
    expect(deriveEffectiveJobStatus(job, 'failed')).toBe('failed');
  });

  it('marks queued steps of failed runs as cancelled', () => {
    expect(deriveEffectiveStepStatus({ status: 'queued' }, 'failed')).toBe('cancelled');
    expect(deriveEffectiveStepStatus({ status: 'success' }, 'failed')).toBe('success');
    expect(deriveEffectiveStepStatus({ status: 'queued' }, 'running')).toBe('queued');
  });

  it('measures active waiting_approval duration from start to now instead of jobs[0].finishedAt', () => {
    const startIso = '2026-12-26T17:00:00.000Z';
    const now = Date.parse('2026-12-26T17:02:16.000Z');
    const run = {
      status: 'running',
      startedAt: startIso,
      finishedAt: undefined,
      durationMs: undefined,
      jobs: [
        {
          status: 'success',
          startedAt: startIso,
          finishedAt: '2026-12-26T17:00:00.420Z',
          steps: [{ status: 'waiting_approval' }],
        },
      ],
    } satisfies RunDurationInput;
    const ms = computeRunDurationMs(run, now);
    expect(ms).toBe(136_000);
  });

  it('translates status labels with fallback', () => {
    expect(translateWorkflowStatus('waiting_approval', identityT)).toBe('Waiting for approval');
    expect(translateWorkflowStatus('cancelled', identityT)).toBe('Cancelled');
  });
});

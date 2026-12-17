/**
 * A compact, keyboard accessible workflow run row used by triage and board views.
 */

import { UITag } from '@kb-labs/studio-ui-kit';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { formatDuration } from '../pipeline/shared';
import { PhaseProgressBar } from '../shared/PhaseProgressBar';
import { usePipelineModel } from '../../hooks/use-pipeline-graph';
import type { PhaseStatus } from '../shared/PhaseProgressBar';
import styles from './run-card.module.css';

function timeAgo(iso: string): string {
  const timestamp = new Date(iso).getTime();
  if (!Number.isFinite(timestamp)) return iso;
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const STATUS_TAG: Record<string, { color: string; label: string }> = {
  failed: { color: 'error', label: 'Failed' },
  dlq: { color: 'error', label: 'Dead letter' },
  waiting_approval: { color: 'warning', label: 'Waiting for approval' },
  waiting_child: { color: 'warning', label: 'Waiting for child' },
  running: { color: 'processing', label: 'Running' },
  queued: { color: 'default', label: 'Queued' },
  success: { color: 'success', label: 'Success' },
  cancelled: { color: 'default', label: 'Cancelled' },
  skipped: { color: 'default', label: 'Skipped' },
  interrupted: { color: 'warning', label: 'Interrupted' },
};

function getCurrentStepInfo(run: WorkflowRun): { name: string; summary?: string; status: string } | null {
  for (const job of run.jobs) {
    for (const step of job.steps) {
      if (step.status === 'running' || step.status === 'waiting_approval') {
        return { name: step.name, summary: step.spec?.summary, status: step.status };
      }
    }
  }
  return null;
}

function getTaskDescription(run: WorkflowRun): string {
  const task = run.trigger?.payload?.task;
  return typeof task === 'string' ? task : '';
}

interface RunCardProps {
  run: WorkflowRun;
  onClick: () => void;
  variant?: 'triage' | 'board';
  showStatus?: boolean;
}

export function RunCard({ run, onClick, variant = 'triage', showStatus = false }: RunCardProps) {
  const model = usePipelineModel(run);
  const phases: PhaseStatus[] = model.phases.map((phase) => {
    const allDone = phase.steps.every((step) => step.stepRun.status === 'success');
    const anyActive = phase.steps.some((step) => step.stepRun.status === 'running' || step.stepRun.status === 'waiting_approval');
    return { label: phase.label, status: allDone ? 'done' : anyActive ? 'active' : 'pending' };
  });
  const currentStep = getCurrentStepInfo(run);
  const task = getTaskDescription(run);
  const startedAt = run.startedAt ?? run.jobs[0]?.startedAt ?? run.queuedAt ?? null;
  const finishedAt = run.finishedAt ?? run.jobs[0]?.finishedAt ?? null;
  const duration = startedAt ? formatDuration((finishedAt ? new Date(finishedAt).getTime() : Date.now()) - new Date(startedAt).getTime()) : null;
  const statusTag = STATUS_TAG[run.status] ?? { color: 'default', label: run.status };
  const error = run.status === 'failed' ? run.result?.error?.message : undefined;

  return (
    <button type="button" className={`${styles.runRow} ${variant === 'board' ? styles.boardCard : ''}`}
      aria-label={`Open ${run.name}, ${statusTag.label}, run ${run.id}`} onClick={onClick}>
      <span className={styles.runSummary}>
        <span className={styles.runName}>{run.name}</span>
        {variant === 'triage' && <span className={styles.runId} title={run.id}>#{run.id.slice(-8)}</span>}
        {task && <span className={styles.runTask}>{task}</span>}
      </span>
      <span className={styles.runProgress}>
        {showStatus && <UITag color={statusTag.color}>{statusTag.label}</UITag>}
        {currentStep && <span className={styles.runStep}>{currentStep.summary ?? currentStep.name}</span>}
        {phases.length > 1 && <span className={styles.progressBar}><PhaseProgressBar phases={phases} compact /></span>}
      </span>
      <span className={styles.runTiming}>
        {variant === 'board' && <span className={styles.runId} title={run.id}>#{run.id.slice(-8)}</span>}
        {startedAt && <time dateTime={startedAt} title={new Date(startedAt).toLocaleString()}>{timeAgo(startedAt)}</time>}
        {duration && <span>{duration}</span>}
      </span>
      {error && <span className={styles.runError}>{error}</span>}
    </button>
  );
}

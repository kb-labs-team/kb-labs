/**
 * A compact, keyboard accessible workflow run row used by triage and board views.
 */

import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { UITag, UITooltip } from '@kb-labs/studio-ui-kit';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { StatusDot } from '../pipeline/shared';
import { formatWorkflowDate } from '../shared/format-date';
import { formatWorkflowDuration } from '../shared/format-duration';
import { PhaseProgressBar } from '../shared/PhaseProgressBar';
import { usePipelineModel } from '../../hooks/use-pipeline-graph';
import type { PhaseStatus } from '../shared/PhaseProgressBar';
import styles from './run-card.module.css';

function timeAgo(iso: string, t: (key: string, params?: Record<string, string | number>, fallback?: string) => string): string {
  const timestamp = new Date(iso).getTime();
  if (!Number.isFinite(timestamp)) return iso;
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return t('workflow.runs.timeAgo.justNow', undefined, 'just now');
  if (minutes < 60) return t('workflow.runs.timeAgo.minutesAgo', { count: minutes }, `${minutes}m ago`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('workflow.runs.timeAgo.hoursAgo', { count: hours }, `${hours}h ago`);
  const days = Math.floor(hours / 24);
  return t('workflow.runs.timeAgo.daysAgo', { count: days }, `${days}d ago`);
}

const STATUS_TAG: Record<string, { color: string; labelKey: string; label: string }> = {
  failed: { color: 'error', labelKey: 'workflow.status.failed', label: 'Failed' },
  dlq: { color: 'error', labelKey: 'workflow.status.dlqSentence', label: 'Dead letter' },
  waiting_approval: { color: 'warning', labelKey: 'workflow.status.waitingForApproval', label: 'Waiting for approval' },
  waiting_child: { color: 'warning', labelKey: 'workflow.status.waitingChild', label: 'Waiting for child' },
  running: { color: 'processing', labelKey: 'workflow.status.running', label: 'Running' },
  queued: { color: 'default', labelKey: 'workflow.status.queued', label: 'Queued' },
  success: { color: 'success', labelKey: 'workflow.status.success', label: 'Success' },
  cancelled: { color: 'default', labelKey: 'workflow.status.cancelled', label: 'Cancelled' },
  skipped: { color: 'default', labelKey: 'workflow.status.skipped', label: 'Skipped' },
  interrupted: { color: 'warning', labelKey: 'workflow.status.interrupted', label: 'Interrupted' },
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
  const { locale, t } = useLocale();
  const { formatDate } = useFormatters();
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
  const duration = startedAt ? formatWorkflowDuration((finishedAt ? new Date(finishedAt).getTime() : Date.now()) - new Date(startedAt).getTime(), locale, { decimals: true }) : null;
  const rawStatusTag = STATUS_TAG[run.status];
  const statusTag = rawStatusTag
    ? { color: rawStatusTag.color, label: t(rawStatusTag.labelKey, undefined, rawStatusTag.label) }
    : { color: 'default', label: run.status };
  const error = run.status === 'failed' ? run.result?.error?.message : undefined;

  return (
    <button type="button" className={`${styles.runRow} ${variant === 'board' ? styles.boardCard : ''}`}
      aria-label={t('workflow.runs.cardAria', { name: run.name, status: statusTag.label, id: run.id }, `Open ${run.name}, ${statusTag.label}, run ${run.id}`)} onClick={onClick}>
      <span className={styles.runSummary}>
        <span className={styles.runNameRow}>
          <StatusDot status={run.status} />
          <span className={styles.runName}>{run.name}</span>
        </span>
        {variant === 'triage' && (
          <UITooltip title={run.id}>
            <span className={styles.runId}>#{run.id.slice(-8)}</span>
          </UITooltip>
        )}
        {task && <span className={styles.runTask}>{task}</span>}
      </span>
      <span className={styles.runProgress}>
        {showStatus && <UITag color={statusTag.color}>{statusTag.label}</UITag>}
        {currentStep && <span className={styles.runStep}>{currentStep.summary ?? currentStep.name}</span>}
        {phases.length > 1 && <span className={styles.progressBar}><PhaseProgressBar phases={phases} compact /></span>}
      </span>
      <span className={styles.runTiming}>
        {variant === 'board' && (
          <UITooltip title={run.id}>
            <span className={styles.runId}>#{run.id.slice(-8)}</span>
          </UITooltip>
        )}
        {startedAt && (
          <UITooltip title={formatWorkflowDate(formatDate, startedAt)}>
            <time dateTime={startedAt}>{timeAgo(startedAt, t)}</time>
          </UITooltip>
        )}
        {duration && <span>{duration}</span>}
      </span>
      {error && <span className={styles.runError}>{error}</span>}
    </button>
  );
}

import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * A compact, keyboard accessible workflow run row used by triage and board views.
 */

import { useFormatters } from '@kb-labs/sdk/studio';
import { UIButton, UITag } from '@kb-labs/sdk/studio';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { StatusDot } from '../pipeline/shared';
import { formatWorkflowDate } from '../shared/format-date';
import { formatWorkflowDuration } from '../shared/format-duration';
import { PhaseProgressBar } from '../shared/PhaseProgressBar';
import { usePipelineModel } from '../../hooks/use-pipeline-graph';
import type { PhaseStatus } from '../shared/PhaseProgressBar';
import {
  computeRunDurationMs,
  deriveEffectiveRunStatus,
  formatShortRunId,
  presentWorkflowIdentity,
  translateWorkflowStatus,
} from '../shared/workflow-presentation';
import styles from './run-card.module.css';

function timeAgo(iso: string, t: (key: string, params?: Record<string, string | number>, fallback?: string) => string): string {
  const timestamp = new Date(iso).getTime();
  if (!Number.isFinite(timestamp)) {return iso;}
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) {return t('workflow.runs.timeAgo.justNow', undefined, 'just now');}
  if (minutes < 60) {return t('workflow.runs.timeAgo.minutesAgo', { count: minutes }, `${minutes}m ago`);}
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {return t('workflow.runs.timeAgo.hoursAgo', { count: hours }, `${hours}h ago`);}
  const days = Math.floor(hours / 24);
  return t('workflow.runs.timeAgo.daysAgo', { count: days }, `${days}d ago`);
}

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
  const { locale, t } = useWorkflowStudioI18n();
  const { formatDate } = useFormatters();
  const model = usePipelineModel(run);
  const effectiveStatus = deriveEffectiveRunStatus(run);
  const identity = presentWorkflowIdentity({ name: run.name, id: run.name });
  const shortId = formatShortRunId(run.id);
  const phases: PhaseStatus[] = model.phases.map((phase) => {
    const allDone = phase.steps.every((step) => step.stepRun.status === 'success');
    const anyActive = phase.steps.some((step) => step.stepRun.status === 'running' || step.stepRun.status === 'waiting_approval');
    return { label: phase.label, status: allDone ? 'done' : anyActive ? 'active' : 'pending' };
  });
  const currentStep = getCurrentStepInfo(run);
  const task = getTaskDescription(run);
  const startedAt = run.startedAt ?? run.jobs[0]?.startedAt ?? run.queuedAt ?? null;
  const durationMs = computeRunDurationMs(run);
  const duration = durationMs != null ? formatWorkflowDuration(durationMs, locale, { decimals: true }) : null;
  const statusLabel = translateWorkflowStatus(effectiveStatus, t);
  const showStatusText = showStatus && effectiveStatus !== 'failed';
  const error = effectiveStatus === 'failed' ? run.result?.error?.message : undefined;

  return (
    <UIButton variant="text" htmlType="button" className={`${styles.runRow} ${variant === 'board' ? styles.boardCard : ''}`}
      aria-label={t('workflow.runs.cardAria', { name: identity.title, status: statusLabel, id: run.id }, `Open ${identity.title}, ${statusLabel}, run ${run.id}`)} onClick={onClick}>
      <span className={styles.runSummary}>
        <span className={styles.runNameRow}>
          <StatusDot status={effectiveStatus} />
          <span className={styles.runName}>{identity.title}</span>
          {identity.sourceBadge && <UITag variant="neutral">{identity.sourceBadge}</UITag>}
        </span>
        {variant === 'triage' && <span className={styles.runId} title={run.id}>{shortId}</span>}
        {task && <span className={styles.runTask}>{task}</span>}
      </span>
      <span className={styles.runProgress}>
        {showStatusText && (
          <UITag color={effectiveStatus === 'waiting_approval' ? 'warning' : effectiveStatus === 'running' ? 'processing' : effectiveStatus === 'success' ? 'success' : 'default'}>
            {statusLabel}
          </UITag>
        )}
        {currentStep && <span className={styles.runStep}>{currentStep.summary ?? currentStep.name}</span>}
        {phases.length > 1 && <span className={styles.progressBar}><PhaseProgressBar phases={phases} compact /></span>}
      </span>
      <span className={styles.runTiming}>
        {variant === 'board' && <span className={styles.runId} title={run.id}>{shortId}</span>}
        {startedAt && <time dateTime={startedAt} title={formatWorkflowDate(formatDate, startedAt)}>{timeAgo(startedAt, t)}</time>}
        {duration && <span className={styles.runDuration}>{duration}</span>}
      </span>
      {error && <span className={styles.runError}>{error}</span>}
    </UIButton>
  );
}

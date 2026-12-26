import { useWorkflowStudioI18n } from '../../i18n/messages';
/** Manager-facing workflow result overview with a selectable step timeline. */
import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { UIButton, UITag, UIJsonViewer, UITypographyText } from '@kb-labs/sdk/studio';
import type { WorkflowRun, StepRun } from '@kb-labs/workflow-contracts';
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api';
import { ArtifactViewer } from '../artifacts/ArtifactViewer';
import { resolveArtifactData } from '../artifacts/resolveArtifactData';
import { formatWorkflowDuration } from '../shared/format-duration';
import styles from './dashboard.module.css';

interface DashboardViewProps {
  run: WorkflowRun;
  events: WorkflowLogEvent[];
  onApprove?: (step: StepRun) => void;
}

const STEP_STATUS_KEYS: Record<string, string> = {
  queued: 'workflow.status.queued',
  running: 'workflow.status.running',
  success: 'workflow.status.success',
  failed: 'workflow.status.failed',
  cancelled: 'workflow.status.cancelled',
  skipped: 'workflow.status.skipped',
  waiting_approval: 'workflow.status.waitingApproval',
  waiting_child: 'workflow.status.waitingChild',
  interrupted: 'workflow.status.interrupted' };

function translateStepStatus(
  status: string,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  const key = STEP_STATUS_KEYS[status];
  return key ? t(key, undefined, status) : status;
}

export function DashboardView({ run, events, onApprove }: DashboardViewProps) {
  const { locale, t } = useWorkflowStudioI18n();
  const steps = run.jobs.flatMap(job => job.steps);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const [params, setParams] = useSearchParams();
  const requestedStep = steps.find(step => step.id === params.get('stepId'));
  const live = !['success', 'failed', 'cancelled', 'skipped', 'dlq'].includes(run.status);
  const observedLive = useRef(live);
  if (live) { observedLive.current = true; }
  const isCompactValue = (value: unknown) => {
    try { return JSON.stringify(value).length <= 700; } catch { return false; }
  };
  const hasUsefulOutput = (step: StepRun) => {
    if (step.status === 'failed' || step.status === 'waiting_approval' || step.status === 'running') return true;
    if (step.spec?.artifacts && Object.values(step.spec.artifacts).some(artifact => resolveArtifactData(artifact.source, step.outputs, step.spec?.id) != null)) return true;
    const outputs = step.outputs;
    return Boolean(outputs && (typeof outputs.stdout === 'string' && outputs.stdout.trim() || typeof outputs.stderr === 'string' && outputs.stderr.trim()));
  };
  const canShowAll = steps.length > 1 && steps.length <= 4 && steps.every(step => isCompactValue(step.outputs ?? step.error ?? null));
  const current = steps.find(step => step.status === 'failed') ?? steps.find(step => ['waiting_approval', 'running', 'waiting_child'].includes(step.status));
  const followingStep = current ?? (!live && observedLive.current ? [...steps].reverse().find(step => step.status === 'success') : undefined) ?? steps.find(hasUsefulOutput) ?? steps[0];
  const selected = requestedStep ?? (selectedId === '__all__' ? undefined : !following ? steps.find(step => step.id === selectedId) ?? followingStep : followingStep);
  const selectStep = (id: string) => {
    setSelectedId(id); setFollowing(false);
    if (params.has('stepId')) {
      setParams(previous => { const next = new URLSearchParams(previous); next.delete('stepId'); return next; }, { replace: true });
    }
  };
  const shownSteps = !requestedStep && selectedId === '__all__' ? steps : selected ? [selected] : [];
  const isWaiting = selected?.status === 'waiting_approval';
  const isFailed = selected?.status === 'failed';
  return <div className={styles.overview}>
    <nav className={styles.timeline} aria-label={t('workflow.dashboard.runStepsAria', undefined, 'Run steps')}>
      <div className={styles.timelineHeader}><UITypographyText className="typo-label text-secondary">{t('workflow.dashboard.steps', undefined, 'Steps')} <span aria-label={t('workflow.dashboard.stepCountAria', undefined, 'step count')}>({steps.length})</span></UITypographyText>
        {live && !following && <UIButton size="small" onClick={() => { setSelectedId(null); setFollowing(true); }}>{t('workflow.actions.followLive', undefined, 'Follow live')}</UIButton>}
      </div>
      {canShowAll && <button type="button" className={`${styles.timelineStep} ${selectedId === '__all__' ? styles.selected : ''}`} onClick={() => selectStep('__all__')}><span className={styles.stepMarker} aria-hidden="true">Σ</span><span className={styles.stepCopy}><span className={styles.stepName}>{t('workflow.dashboard.allSteps', undefined, 'All steps')}</span><span className={styles.stepMeta}>{t('workflow.dashboard.resultsSummary', undefined, 'Results summary')}</span></span></button>}
      {steps.map((step, index) => {
        const active = selected?.id === step.id;
        return <button key={step.id} type="button" className={`${styles.timelineStep} ${active ? styles.selected : ''} ${step.status === 'failed' ? styles.failed : ''}`} aria-current={active ? 'step' : undefined} onClick={() => selectStep(step.id)}>
          <span className={styles.stepMarker} aria-hidden="true">{step.status === 'success' ? '✓' : step.status === 'failed' ? '!' : step.status === 'running' ? '●' : String(index + 1)}</span>
          <span className={styles.stepCopy}><span className={styles.stepName}>{step.spec?.summary ?? step.name}</span><span className={styles.stepMeta}>{translateStepStatus(step.status, t)}{step.durationMs ? ` · ${formatWorkflowDuration(step.durationMs, locale, { decimals: true })}` : ''}</span></span>
        </button>;
      })}
    </nav>
    <section className={`${styles.result} ${isFailed ? styles.resultFailed : ''} ${isWaiting ? styles.resultWaiting : ''}`} aria-label={t('workflow.dashboard.selectedStepResultAria', undefined, 'Selected step result')}>
      {shownSteps.length ? shownSteps.map(step => <StepResult key={step.id} step={step} events={events} onApprove={onApprove} />)
        : <UITypographyText className="text-secondary">{t('workflow.dashboard.noExecutionData', undefined, 'No execution data.')}</UITypographyText>}

    </section>
  </div>;
}

const ANSI = /\x1b\[[0-9;]*[A-Za-z]|\x1b\].*?\x07/g;

function StepResult({ step, events, onApprove }: { step: StepRun; events: WorkflowLogEvent[]; onApprove?: (step: StepRun) => void }) {
  const { t } = useWorkflowStudioI18n();
  const artifacts = Object.values(step.spec?.artifacts ?? {}).map(artifact => ({
    artifact, data: resolveArtifactData(artifact.source, step.outputs, step.spec?.id) })).filter(item => item.data != null);
  const saved = step.outputs && Object.keys(step.outputs).length > 0 ? step.outputs : null;
  const liveLines = events.filter(event => event.type === 'log.appended' && event.stepId === step.id && (!event.jobId || !step.jobId || event.jobId === step.jobId))
    .flatMap(event => typeof event.payload?.message === 'string' && event.payload.message.trim() ? [event.payload.message.replace(ANSI, '')] : []);
  const stdout = typeof saved?.stdout === 'string' ? saved.stdout : '';
  const stderr = typeof saved?.stderr === 'string' ? saved.stderr : '';
  const structured = saved ? Object.fromEntries(Object.entries(saved).filter(([key]) => key !== 'stdout' && key !== 'stderr')) : {};
  const hasSavedText = Boolean(stdout.trim() || stderr.trim());
  const hasOutput = artifacts.length > 0 || Boolean(saved) || liveLines.length > 0;
  const waiting = step.status === 'waiting_approval';
  const failed = step.status === 'failed';
  return <div className={styles.stepResult}>
    <header className={styles.resultHeader}><h2>{step.spec?.summary ?? step.name}</h2><UITag>{translateStepStatus(step.status, t)}</UITag></header>
    {step.activityId && <Link to={'/p/activity?record=' + encodeURIComponent(step.activityId)}>{t('workflow.actions.openActivity', undefined, 'Open activity')}</Link>}
    {failed && step.error?.message && <div role="alert" className={styles.failureMessage}>{step.error.message}</div>}
    {failed && step.error && !step.error.message && <UIJsonViewer data={step.error} />}
    {waiting && onApprove && <UIButton variant="primary" onClick={() => onApprove(step)}>{t('workflow.actions.reviewAndDecide', undefined, 'Review & Decide')}</UIButton>}
    {artifacts.length > 0 ? artifacts.map(({ artifact, data }) => <div key={artifact.label} className={styles.outputBlock}>
      <UITypographyText className="typo-label text-secondary">{artifact.label}</UITypographyText>
      <ArtifactViewer type={artifact.type} data={data} label={artifact.label} />
    </div>) : hasOutput ? <div className={styles.outputBlock}>
      <UITypographyText className="typo-label text-secondary">{t('workflow.runDetail.stepPanel.capturedOutput', undefined, 'Captured output')}</UITypographyText>
      {saved ? <>
        {hasSavedText && <pre className={styles.outputText}>{[stdout, stderr].filter(Boolean).join('\n')}</pre>}
        {Object.keys(structured).length > 0 && <UIJsonViewer data={structured} />}
        {!hasSavedText && Object.keys(structured).length === 0 && <UIJsonViewer data={saved} />}
      </> : <pre className={styles.outputText}>{liveLines.join('\n')}</pre>}
    </div> : !failed && <p className="text-secondary">{step.status === 'running' ? t('workflow.runDetail.stepPanel.waitingForOutputEllipsis', undefined, 'Waiting for output…') : step.status === 'queued' ? t('workflow.runDetail.stepPanel.stepNotStarted', undefined, 'This step has not started yet.') : t('workflow.runDetail.stepPanel.noOutputRecorded', undefined, 'No output recorded.')}</p>}
  </div>;
}

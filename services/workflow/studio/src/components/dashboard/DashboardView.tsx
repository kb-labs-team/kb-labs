import { useWorkflowStudioI18n } from '../../i18n/messages';
/** Manager-facing workflow result overview with a selectable step timeline. */
import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { UIAccordion, UIAlert, UIButton, UICard, UICodeBlock, UIJsonViewer, UITag, UITypographyText } from '@kb-labs/sdk/studio';
import type { WorkflowRun, StepRun } from '@kb-labs/workflow-contracts';
import type { WorkflowLogEvent } from '@kb-labs/workflow-contracts/rest-api';
import { ArtifactViewer } from '../artifacts/ArtifactViewer';
import { resolveArtifactData } from '../artifacts/resolveArtifactData';
import { formatWorkflowDuration } from '../shared/format-duration';
import { deriveEffectiveStepStatus, translateWorkflowStatus } from '../shared/workflow-presentation';
import styles from './dashboard.module.css';

interface DashboardViewProps {
  run: WorkflowRun;
  events: WorkflowLogEvent[];
  onApprove?: (step: StepRun) => void;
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
    const status = deriveEffectiveStepStatus(step, run.status);
    if (status === 'failed' || status === 'waiting_approval' || status === 'running') {return true;}
    if (step.spec?.artifacts && Object.values(step.spec.artifacts).some(artifact => resolveArtifactData(artifact.source, step.outputs, step.spec?.id) != null)) {return true;}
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
  const selectedStatus = selected ? deriveEffectiveStepStatus(selected, run.status) : null;
  const isWaiting = selectedStatus === 'waiting_approval';
  const isFailed = selectedStatus === 'failed';
  return <div className={styles.overview}>
    <nav className={styles.timeline} aria-label={t('workflow.dashboard.runStepsAria', undefined, 'Run steps')}>
      <div className={styles.timelineHeader}><UITypographyText className="typo-label text-secondary">{t('workflow.dashboard.steps', undefined, 'Steps')} <span aria-label={t('workflow.dashboard.stepCountAria', undefined, 'step count')}>({steps.length})</span></UITypographyText>
        {live && !following && <UIButton size="small" onClick={() => { setSelectedId(null); setFollowing(true); }}>{t('workflow.actions.followLive', undefined, 'Follow live')}</UIButton>}
      </div>
      {canShowAll && <UIButton variant="text" htmlType="button" className={`${styles.timelineStep} ${selectedId === '__all__' ? styles.selected : ''}`} onClick={() => selectStep('__all__')}><span className={styles.stepMarker} aria-hidden="true">Σ</span><span className={styles.stepCopy}><span className={styles.stepName}>{t('workflow.dashboard.allSteps', undefined, 'All steps')}</span><span className={styles.stepMeta}>{t('workflow.dashboard.resultsSummary', undefined, 'Results summary')}</span></span></UIButton>}
      {steps.map((step, index) => {
        const active = selected?.id === step.id;
        const effectiveStatus = deriveEffectiveStepStatus(step, run.status);
        return <UIButton key={step.id} variant="text" htmlType="button" className={`${styles.timelineStep} ${active ? styles.selected : ''} ${effectiveStatus === 'failed' ? styles.failed : ''}`} aria-current={active ? 'step' : undefined} onClick={() => selectStep(step.id)}>
          <span className={styles.stepMarker} aria-hidden="true">{effectiveStatus === 'success' ? '✓' : effectiveStatus === 'failed' ? '!' : effectiveStatus === 'running' ? '●' : effectiveStatus === 'cancelled' || effectiveStatus === 'skipped' ? '—' : effectiveStatus === 'waiting_approval' ? 'Ⅱ' : String(index + 1)}</span>
          <span className={styles.stepCopy}><span className={styles.stepName}>{step.spec?.summary ?? step.name}</span><span className={styles.stepMeta}>{translateWorkflowStatus(effectiveStatus, t)}{step.durationMs ? ` · ${formatWorkflowDuration(step.durationMs, locale, { decimals: true })}` : ''}</span></span>
        </UIButton>;
      })}
    </nav>
    <UICard size="sm" status={isFailed ? 'error' : isWaiting ? 'warning' : 'default'} className={`${styles.result} ${isFailed ? styles.resultFailed : ''} ${isWaiting ? styles.resultWaiting : ''}`} aria-label={t('workflow.dashboard.selectedStepResultAria', undefined, 'Selected step result')}>
      {shownSteps.length ? shownSteps.map(step => <StepResult key={step.id} step={step} runStatus={run.status} events={events} onApprove={onApprove} />)
        : <UITypographyText className="text-secondary">{t('workflow.dashboard.noExecutionData', undefined, 'No execution data.')}</UITypographyText>}
    </UICard>
  </div>;
}

const ANSI = /\x1b\[[0-9;]*[A-Za-z]|\x1b\].*?\x07/g;

function StepResult({ step, runStatus, events, onApprove }: { step: StepRun; runStatus: WorkflowRun['status']; events: WorkflowLogEvent[]; onApprove?: (step: StepRun) => void }) {
  const { t } = useWorkflowStudioI18n();
  const effectiveStatus = deriveEffectiveStepStatus(step, runStatus);
  const artifacts = Object.values(step.spec?.artifacts ?? {}).map(artifact => ({
    artifact, data: resolveArtifactData(artifact.source, step.outputs, step.spec?.id) })).filter(item => item.data != null);
  const saved = step.outputs && Object.keys(step.outputs).length > 0 ? step.outputs : null;
  const liveLines = events.filter(event => event.type === 'log.appended' && event.stepId === step.id && (!event.jobId || !step.jobId || event.jobId === step.jobId))
    .flatMap(event => typeof event.payload?.message === 'string' && event.payload.message.trim() ? [event.payload.message.replace(ANSI, '')] : []);
  const stdout = typeof saved?.stdout === 'string' ? saved.stdout : '';
  const stderr = typeof saved?.stderr === 'string' ? saved.stderr : '';
  const structured = saved ? Object.fromEntries(Object.entries(saved).filter(([key]) => key !== 'stdout' && key !== 'stderr')) : {};
  const structuredKeys = Object.keys(structured);
  const onlyExitMeta = structuredKeys.length > 0 && structuredKeys.every((key) => key === 'exitCode' || key === 'ok');
  const exitCode = typeof structured.exitCode === 'number' ? structured.exitCode : undefined;
  const hasSavedText = Boolean(stdout.trim() || stderr.trim());
  const hasOutput = artifacts.length > 0 || Boolean(saved) || liveLines.length > 0;
  const waiting = effectiveStatus === 'waiting_approval';
  const failed = effectiveStatus === 'failed';
  const showActionRow = Boolean(step.activityId || (waiting && onApprove));
  return <div className={styles.stepResult}>
    <header className={styles.resultHeader}><h2>{step.spec?.summary ?? step.name}</h2><UITag>{translateWorkflowStatus(effectiveStatus, t)}</UITag></header>
    {failed && step.error?.message && <UIAlert variant="error" showIcon message={step.error.message} className={styles.stepAlert} />}
    {failed && step.error && !step.error.message && <UIJsonViewer data={step.error} />}
    {showActionRow && (
      <div className={styles.actionRow}>
        {waiting && onApprove && <UIButton variant="primary" onClick={() => onApprove(step)}>{t('workflow.actions.reviewAndDecide', undefined, 'Review & Decide')}</UIButton>}
        {step.activityId && <Link className={styles.activityLink} to={'/p/activity?record=' + encodeURIComponent(step.activityId)}>{t('workflow.actions.openActivity', undefined, 'Open activity')}</Link>}
      </div>
    )}
    {artifacts.length > 0 ? artifacts.map(({ artifact, data }) => <div key={artifact.label} className={styles.outputBlock}>
      <UITypographyText className="typo-label text-secondary">{artifact.label}</UITypographyText>
      <ArtifactViewer type={artifact.type} data={data} label={artifact.label} />
    </div>) : hasOutput ? <div className={styles.outputBlock}>
      <UITypographyText className="typo-label text-secondary">{t('workflow.runDetail.stepPanel.capturedOutput', undefined, 'Captured output')}</UITypographyText>
      {saved ? <>
        {hasSavedText && <UICodeBlock code={[stdout, stderr].filter(Boolean).join('\n')} wrappable defaultWrap copyable maxHeight={420} />}
        {onlyExitMeta ? (
          <>
            {exitCode !== undefined && (
              <div className={styles.exitChip}>{t('workflow.runDetail.stepPanel.exitCode', { code: exitCode }, `Exit code ${exitCode}`)}</div>
            )}
            <UIAccordion
              ghost
              size="small"
              items={[{
                key: 'tech',
                label: t('workflow.common.technicalDetails', undefined, 'Technical details'),
                children: <UIJsonViewer data={structured} />,
              }]}
            />
          </>
        ) : structuredKeys.length > 0 ? (
          <UIJsonViewer data={structured} />
        ) : !hasSavedText ? (
          <UIJsonViewer data={saved} />
        ) : null}
      </> : <UICodeBlock code={liveLines.join('\n')} wrappable defaultWrap copyable maxHeight={420} />}
    </div> : !failed && <p className="text-secondary">{effectiveStatus === 'running' ? t('workflow.runDetail.stepPanel.waitingForOutputEllipsis', undefined, 'Waiting for output…') : effectiveStatus === 'queued' ? t('workflow.runDetail.stepPanel.stepNotStarted', undefined, 'This step has not started yet.') : effectiveStatus === 'cancelled' ? t('workflow.runDetail.stepPanel.stepCancelled', undefined, 'This step was not run.') : t('workflow.runDetail.stepPanel.noOutputRecorded', undefined, 'No output recorded.')}</p>}
  </div>;
}

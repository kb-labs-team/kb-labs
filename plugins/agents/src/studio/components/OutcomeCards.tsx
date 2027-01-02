import React from 'react';
import { useNavigate } from 'react-router-dom';
import { UIButton, UIIcon, UITag, UITypographyText, usePluginI18n, useUITheme } from '@kb-labs/sdk/studio';
import { isSafeStudioRelativePath } from '../../mcp/client/surface-guard.js';
import { formatDockDuration } from './ComposerDock';
import styles from './OutcomeCards.module.css';

function formatLogWindow(startIso: string, endIso: string, locale: string): string {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return `${startIso} → ${endIso}`;
  }
  const start = new Date(startMs);
  const end = new Date(endMs);
  const sameYear = start.getFullYear() === end.getFullYear();
  const fmt = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${fmt.format(start)} → ${fmt.format(end)}`;
}

function localizedWorkflowStatus(status: string, t: ReturnType<typeof usePluginI18n>['t']): string {
  switch (status.toLowerCase()) {
    case 'running': return t('workflow.status.running', undefined, 'Running');
    case 'completed':
    case 'success': return t('workflow.status.completed', undefined, 'Completed');
    case 'failed':
    case 'error': return t('workflow.status.failed', undefined, 'Failed');
    case 'cancelled':
    case 'canceled': return t('workflow.status.cancelled', undefined, 'Cancelled');
    case 'pending': return t('workflow.status.pending', undefined, 'Pending');
    default: return status;
  }
}

export interface WorkflowDraftCardProps {
  title: string;
  destination?: string;
  baseDocumentHash: string;
  finalDigest: string;
  approvedDigest?: string;
  steps: ReadonlyArray<{ id: string; label: string; needs?: readonly string[] }>;
  validationErrors?: readonly string[];
  addedPermissions?: readonly string[];
  onApproveDigest?: (digest: string) => void;
  onInspectYaml?: () => void;
}

/**
 * Lightweight step-spine WorkflowDraftCard (`S-496.1–4`, `ADR-0072:152–158, 218–229`).
 * No duplicate reactflow canvas. Material edits invalidate `approvedDigest`.
 * Never hardcodes sibling plugin routes; renders navigation only from a validated tool-provided `destination`.
 */
export function WorkflowDraftCard({
  title,
  destination,
  baseDocumentHash,
  finalDigest,
  approvedDigest,
  steps,
  validationErrors = [],
  addedPermissions = [],
  onApproveDigest,
  onInspectYaml,
}: WorkflowDraftCardProps) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const navigate = useNavigate();
  const valid = validationErrors.length === 0;
  const approved = Boolean(approvedDigest && approvedDigest === finalDigest);
  const safeDestination = destination && isSafeStudioRelativePath(destination) ? destination : null;

  return (
    <section className={styles.card} style={{ background: token.colorBgElevated, borderColor: token.colorBorderSecondary }}>
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <UIIcon name="workflow" size="sm" color="secondary" />
          <UITypographyText strong>{title}</UITypographyText>
        </div>
        <UITag color={approved ? 'success' : undefined}>{approved ? t('workflow.approved', undefined, 'Approved digest') : t('workflow.draft', undefined, 'Draft')}</UITag>
      </div>
      <ol className={styles.spine}>
        {steps.map((step) => (
          <li key={step.id} className={styles.spineStep}>
            <span className={styles.stepId}>{step.id}</span>
            <span>{step.label}</span>
          </li>
        ))}
      </ol>
      {validationErrors.length > 0 && (
        <ul className={styles.errorList} role="alert">
          {validationErrors.map((err, i) => <li key={i}>{err}</li>)}
        </ul>
      )}
      {addedPermissions.length > 0 && (
        <UITypographyText type="secondary" className={styles.meta}>
          {t('workflow.addedPermissions', { perms: addedPermissions.join(', ') }, `New permissions: ${addedPermissions.join(', ')}`)}
        </UITypographyText>
      )}
      <UITypographyText type="secondary" className={styles.hashLine}>
        {t(
          'workflow.hashLine',
          { base: baseDocumentHash.slice(0, 8), digest: finalDigest.slice(0, 8) },
          `base ${baseDocumentHash.slice(0, 8)} · digest ${finalDigest.slice(0, 8)}`,
        )}
      </UITypographyText>
      <div className={styles.actions}>
        {onApproveDigest && valid && !approved && (
          <UIButton
            size="small"
            variant="primary"
            onClick={() => onApproveDigest(finalDigest)}
          >
            {t('workflow.approveDigest', undefined, 'Approve digest')}
          </UIButton>
        )}
        {safeDestination && (
          <UIButton size="small" onClick={() => navigate(safeDestination)}>
            {t('workflow.openInStudio', undefined, 'Open in Studio')}
          </UIButton>
        )}
        {onInspectYaml && (
          <UIButton size="small" variant="text" onClick={onInspectYaml}>
            {t('workflow.inspectYaml', undefined, 'Open YAML / diff')}
          </UIButton>
        )}
      </div>
    </section>
  );
}

export interface WorkflowRunCardProps {
  runId: string;
  workflowName: string;
  status: string;
  destination?: string;
  durationMs?: number;
  failedStep?: string;
  onReplayOriginal?: () => void;
  onRunAgain?: () => void;
  onRerunFromHere?: () => void;
}

/**
 * Distinct ADR-0072 replay semantics (`S-496.4`, `S-496.8`).
 * Never hardcodes sibling plugin routes; renders navigation only from a validated tool-provided `destination`.
 */
export function WorkflowRunCard({
  runId,
  workflowName,
  status,
  destination,
  durationMs,
  failedStep,
  onReplayOriginal,
  onRunAgain,
  onRerunFromHere,
}: WorkflowRunCardProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const navigate = useNavigate();
  const safeDestination = destination && isSafeStudioRelativePath(destination) ? destination : null;
  const formattedDuration = typeof durationMs === 'number' ? formatDockDuration(durationMs, locale) : null;

  return (
    <section className={styles.card} style={{ background: token.colorBgElevated, borderColor: token.colorBorderSecondary }}>
      <div className={styles.header}>
        <UITypographyText strong>{workflowName}</UITypographyText>
        <UITag color={status === 'failed' || status === 'error' ? 'error' : status === 'completed' || status === 'success' ? 'success' : undefined}>
          {localizedWorkflowStatus(status, t)}
        </UITag>
      </div>
      <UITypographyText type="secondary" className={styles.meta}>
        {runId}
        {formattedDuration ? ` · ${formattedDuration}` : ''}
        {failedStep ? ` · ${failedStep}` : ''}
      </UITypographyText>
      <div className={styles.actions}>
        {safeDestination && (
          <UIButton size="small" onClick={() => navigate(safeDestination)}>
            {t('workflow.openRun', undefined, 'Open run')}
          </UIButton>
        )}
        {onReplayOriginal && (
          <UIButton size="small" variant="text" onClick={onReplayOriginal}>
            {t('workflow.replayOriginal', undefined, 'Replay original')}
          </UIButton>
        )}
        {onRunAgain && (
          <UIButton size="small" variant="text" onClick={onRunAgain}>
            {t('workflow.runAgain', undefined, 'Run again')}
          </UIButton>
        )}
        {onRerunFromHere && failedStep && (
          <UIButton size="small" variant="text" onClick={onRerunFromHere}>
            {t('workflow.rerunFromHere', undefined, 'Rerun from here')}
          </UIButton>
        )}
      </div>
    </section>
  );
}

export interface LogSummaryCardProps {
  denied?: boolean;
  windowStartUtc?: string;
  windowEndUtc?: string;
  counts?: { warn: number; error: number; fatal: number };
  topSources?: readonly string[];
  truncated?: boolean;
  logsHref?: string;
}

/**
 * Scoped log evidence card (`S-498.1–2`, `S-498.5`).
 * Renders strictly data-free on `denied: true`.
 */
export function LogSummaryCard({
  denied,
  windowStartUtc,
  windowEndUtc,
  counts,
  topSources = [],
  truncated,
  logsHref,
}: LogSummaryCardProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const navigate = useNavigate();

  if (denied) {
    return (
      <section role="alert" className={styles.card} style={{ background: token.colorBgElevated, borderColor: token.colorBorderSecondary }}>
        <UITypographyText type="secondary">
          {t('logs.deniedDataFree', undefined, 'Insufficient permissions to view log summaries for this project.')}
        </UITypographyText>
      </section>
    );
  }

  const total = (counts?.warn ?? 0) + (counts?.error ?? 0) + (counts?.fatal ?? 0);
  const safeHref = logsHref && isSafeStudioRelativePath(logsHref) ? logsHref : null;

  return (
    <section className={styles.card} style={{ background: token.colorBgElevated, borderColor: token.colorBorderSecondary }}>
      <div className={styles.header}>
        <UITypographyText strong>{t('logs.summaryTitle', undefined, 'Log summary')}</UITypographyText>
        {truncated && <UITag color="warning">{t('logs.truncated', undefined, 'Partial window')}</UITag>}
      </div>
      {windowStartUtc && windowEndUtc && (
        <UITypographyText type="secondary" className={styles.hashLine} title={`${windowStartUtc} → ${windowEndUtc}`}>
          {formatLogWindow(windowStartUtc, windowEndUtc, locale)}
        </UITypographyText>
      )}
      {total === 0 ? (
        <UITypographyText type="secondary">
          {t('logs.emptyWindow', undefined, 'No matching errors in this time window.')}
        </UITypographyText>
      ) : (
        <div className={styles.countsRow}>
          <span>{t('logs.severityWarn', { count: counts?.warn ?? 0 }, `warn: ${counts?.warn ?? 0}`)}</span>
          <span>{t('logs.severityError', { count: counts?.error ?? 0 }, `error: ${counts?.error ?? 0}`)}</span>
          <span>{t('logs.severityFatal', { count: counts?.fatal ?? 0 }, `fatal: ${counts?.fatal ?? 0}`)}</span>
        </div>
      )}
      {topSources.length > 0 && (
        <UITypographyText type="secondary" className={styles.meta}>
          {topSources.join(', ')}
        </UITypographyText>
      )}
      {safeHref && (
        <div className={styles.actions}>
          <UIButton size="small" onClick={() => navigate(safeHref)}>
            {t('logs.openInLogs', undefined, 'Open in Logs')}
          </UIButton>
        </div>
      )}
    </section>
  );
}

export interface AdapterSetupCardProps {
  adapterName: string;
  stage: 'staged' | 'active';
  consumerVerified?: boolean;
  onBind?: () => void;
  onDecline?: () => void;
}

/**
 * Staged vs active adapter configuration boundary (`S-497.4`, `ADR-0066:41–46`).
 */
export function AdapterSetupCard({ adapterName, stage, consumerVerified, onBind, onDecline }: AdapterSetupCardProps) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  return (
    <section className={styles.card} style={{ background: token.colorBgElevated, borderColor: token.colorBorderSecondary }}>
      <div className={styles.header}>
        <UITypographyText strong>{adapterName}</UITypographyText>
        <UITag color={stage === 'active' ? 'success' : 'warning'}>{stage === 'active' ? t('adapter.active', undefined, 'Active') : t('adapter.staged', undefined, 'Staged')}</UITag>
      </div>
      <UITypographyText type="secondary" className={styles.meta}>
        {stage === 'staged'
          ? t('adapter.stagedHint', undefined, 'Staged only. No implicit host restart was triggered.')
          : consumerVerified
            ? t('adapter.verifiedHint', undefined, 'Active and verified by a real consumer.')
            : t('adapter.activeHint', undefined, 'Active in project configuration.')}
      </UITypographyText>
      {(onBind || onDecline) && (
        <div className={styles.actions}>
          {onDecline && <UIButton size="small" onClick={onDecline}>{t('gate.decline', undefined, 'Decline')}</UIButton>}
          {onBind && (
            <UIButton
              size="small"
              variant="primary"
              onClick={onBind}
            >
              {t('adapter.bind', undefined, 'Bind adapter')}
            </UIButton>
          )}
        </div>
      )}
    </section>
  );
}

import * as React from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { UIAlert, UIButton, UIProgress, UITag } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { authClient } from '@/auth/shared-client';
import styles from './AsyncEvidencePanel.module.css';

export interface EvidenceArtifactChip {
  id: string;
  label: string;
  kind?: string;
  showInSummary?: boolean;
}

export interface AsyncDecisionCard {
  proposalId: string;
  title?: string;
  name?: string;
  source?: string;
  event?: string;
  workflowRef?: string;
  reason?: string;
  status?: string;
  pausedByBudgetGuard?: boolean;
  previewUrl?: string;
  costUsd?: number;
  tokensUsed?: number;
  artifacts?: EvidenceArtifactChip[];
  requestedPermissions?: string[];
  requiredPermissions?: string[];
  derivedPermissions?: string[];
}

function collectProposalPermissions(card: AsyncDecisionCard): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [
    card.requiredPermissions,
    card.derivedPermissions,
    card.requestedPermissions,
  ]) {
    if (!list) {
      continue;
    }
    for (const perm of list) {
      const trimmed = perm.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export interface CampaignRunItem {
  runId: string;
  workflowId: string;
  status: string;
  summary?: string;
  costUsd?: number;
  tokensUsed?: number;
}

export interface CampaignRollupItem {
  correlationId: string;
  title?: string;
  totalRuns: number;
  succeeded: number;
  failed: number;
  running: number;
  waitingApproval?: number;
  totalCostUsd?: number;
  totalTokens?: number;
  runs: CampaignRunItem[];
}

interface GatewayCorrelationRun {
  runId: string;
  workflowId: string;
  status: string;
  summary?: string;
  costUsd?: number;
  tokensUsed?: number;
  startedAt?: string;
}

interface GatewayCorrelationRollup {
  correlationId: string;
  title?: string;
  totalRuns: number;
  succeeded: number;
  failed: number;
  running: number;
  waitingApproval?: number;
  totalTokens?: number;
  totalCostUsd?: number;
  runs?: GatewayCorrelationRun[];
}

interface CorrelationsResponse {
  correlations?: GatewayCorrelationRollup[];
  rollups?: CampaignRollupItem[];
}

function normalizeCorrelationRollup(item: GatewayCorrelationRollup): CampaignRollupItem {
  return {
    correlationId: item.correlationId,
    title: item.title,
    totalRuns: item.totalRuns,
    succeeded: item.succeeded,
    failed: item.failed,
    running: item.running,
    waitingApproval: item.waitingApproval,
    totalTokens: item.totalTokens,
    totalCostUsd: item.totalCostUsd,
    runs: (item.runs ?? []).map((run) => ({
      runId: run.runId,
      workflowId: run.workflowId,
      status: run.status,
      summary: run.summary,
      costUsd: run.costUsd,
      tokensUsed: run.tokensUsed,
    })),
  };
}

function extractRollups(response: CorrelationsResponse): CampaignRollupItem[] {
  if (Array.isArray(response.correlations) && response.correlations.length > 0) {
    return response.correlations.map(normalizeCorrelationRollup);
  }
  if (Array.isArray(response.rollups)) {
    return response.rollups;
  }
  if (Array.isArray(response.correlations)) {
    return response.correlations.map(normalizeCorrelationRollup);
  }
  return [];
}

export interface AsyncEvidencePanelProps {
  projectId: string;
}

function formatCostPill(costUsd?: number, tokensUsed?: number): string | null {
  const parts: string[] = [];
  if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
    parts.push(`$${costUsd.toFixed(2)}`);
  }
  if (typeof tokensUsed === 'number' && Number.isFinite(tokensUsed)) {
    const formatted =
      tokensUsed >= 1000
        ? `${(tokensUsed / 1000).toFixed(1)}k tokens`
        : `${Math.round(tokensUsed)} tokens`;
    parts.push(formatted);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function runStatusVariant(status: string): 'success' | 'warning' | 'error' | 'info' | 'default' {
  switch (status.toLowerCase()) {
    case 'succeeded':
    case 'completed':
      return 'success';
    case 'failed':
      return 'error';
    case 'waiting_approval':
    case 'waiting_event':
      return 'warning';
    case 'running':
      return 'info';
    default:
      return 'default';
  }
}

type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

function runStatusLabel(status: string, t: TranslateFn): string {
  switch (status.toLowerCase()) {
    case 'succeeded':
    case 'completed':
      return t('activity.asyncEvidence.statusSucceeded', undefined, 'Succeeded');
    case 'failed':
      return t('activity.asyncEvidence.statusFailed', undefined, 'Failed');
    case 'running':
      return t('activity.asyncEvidence.statusRunning', undefined, 'Running');
    case 'waiting_approval':
      return t('activity.asyncEvidence.statusWaitingApproval', undefined, 'Waiting approval');
    case 'waiting_event':
      return t('activity.asyncEvidence.statusWaitingEvent', undefined, 'Waiting event');
    case 'cancelled':
      return t('activity.asyncEvidence.statusCancelled', undefined, 'Cancelled');
    default:
      return t('activity.asyncEvidence.statusQueued', undefined, 'Queued');
  }
}

function readApiError(err: unknown, fallback: string): string {
  const body = (err as { body?: { error?: string | { message?: string } } } | undefined)?.body;
  if (typeof body?.error === 'string' && body.error.trim()) {
    return body.error;
  }
  if (body?.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
    return body.error.message;
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return fallback;
}

export function AsyncEvidencePanel({ projectId }: AsyncEvidencePanelProps) {
  const { t } = useLocale();

  const [cards, setCards] = React.useState<AsyncDecisionCard[]>([]);
  const [rollups, setRollups] = React.useState<CampaignRollupItem[]>([]);
  const [expandedRollups, setExpandedRollups] = React.useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const inflightRef = React.useRef<{
    projectId: string;
    promise: Promise<
      [
        PromiseSettledResult<{ proposals?: AsyncDecisionCard[] }>,
        PromiseSettledResult<CorrelationsResponse>,
      ]
    >;
  } | null>(null);

  React.useEffect(() => {
    if (!projectId) {
      inflightRef.current = null;
      setCards([]);
      setRollups([]);
      return;
    }
    let active = true;
    const encoded = encodeURIComponent(projectId);
    if (!inflightRef.current || inflightRef.current.projectId !== projectId) {
      const promise = Promise.allSettled([
        authClient.fetch<{ proposals?: AsyncDecisionCard[] }>(`/v1/projects/${encoded}/trigger-proposals`),
        authClient.fetch<CorrelationsResponse>(`/v1/projects/${encoded}/correlations`).catch((err: unknown) => {
          const status = (err as { status?: number } | undefined)?.status;
          if (status === 404) {
            return { correlations: [], rollups: [] };
          }
          throw err;
        }),
      ]);
      inflightRef.current = { projectId, promise };
    }
    void inflightRef.current.promise.then(([proposalsRes, rollupsRes]) => {
      if (!active) {
        return;
      }
      if (proposalsRes.status === 'fulfilled') {
        const list = (proposalsRes.value.proposals ?? []).filter(
          (item) => !item.status || item.status === 'pending',
        );
        setCards(list);
      } else {
        setCards([]);
      }
      if (rollupsRes.status === 'fulfilled') {
        setRollups(extractRollups(rollupsRes.value));
      } else {
        setRollups([]);
      }
    });
    return () => {
      active = false;
    };
  }, [projectId]);

  const handleDecision = async (proposalId: string, decision: 'approve' | 'reject') => {
    setBusyId(proposalId);
    setError(null);
    try {
      await authClient.fetch(
        `/v1/projects/${encodeURIComponent(projectId)}/trigger-proposals/${encodeURIComponent(proposalId)}/${decision}`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setCards((prev) => prev.filter((item) => item.proposalId !== proposalId));
    } catch (err) {
      setError(
        readApiError(
          err,
          t('activity.asyncEvidence.decisionError', undefined, 'Could not complete decision.'),
        ),
      );
    } finally {
      setBusyId(null);
    }
  };

  const toggleRollup = (correlationId: string) => {
    setExpandedRollups((prev) => {
      const next = new Set(prev);
      if (next.has(correlationId)) {
        next.delete(correlationId);
      } else {
        next.add(correlationId);
      }
      return next;
    });
  };

  if (cards.length === 0 && rollups.length === 0) {
    return null;
  }

  return (
    <div className={styles.panel} data-testid="async-evidence-panel">
      {error && (
        <UIAlert
          variant="error"
          showIcon
          closable
          onClose={() => setError(null)}
          message={error}
        />
      )}

      {cards.length > 0 && (
        <section className={styles.section} aria-label={t('activity.asyncEvidence.needsDecisionHeading', undefined, 'Needs decision')}>
          <h2 className={styles.sectionHeading}>{t('activity.asyncEvidence.needsDecisionHeading', undefined, 'Needs decision')}</h2>
          <div className={styles.cardGrid}>
            {cards.map((card) => {
              const summaryChips = (card.artifacts ?? []).filter((artifact) => artifact.showInSummary !== false);
              const costPill = formatCostPill(card.costUsd, card.tokensUsed);
              const permissions = collectProposalPermissions(card);
              const hasRouteMeta = Boolean(card.source || card.event || card.workflowRef);
              const isBusy = busyId === card.proposalId;

              return (
                <article key={card.proposalId} className={styles.card} data-testid="evidence-decision-card">
                  <div className={styles.cardHeader}>
                    <h3 className={styles.cardTitle}>
                      {card.title || card.name || card.workflowRef || t('activity.asyncEvidence.defaultProposalTitle', undefined, 'Automation proposal')}
                    </h3>
                    {card.pausedByBudgetGuard && (
                      <UITag variant="warning">
                        {t('activity.asyncEvidence.pausedBudgetGuard', undefined, 'Paused by budget guard')}
                      </UITag>
                    )}
                  </div>

                  {card.reason && <p className={styles.cardSummary}>{card.reason}</p>}

                  {hasRouteMeta && (
                    <div className={styles.metaRow}>
                      {card.source && (
                        <UITag variant="neutral">
                          <code>{card.source}</code>
                        </UITag>
                      )}
                      {card.event && (
                        <UITag variant="info">
                          <code>{card.event}</code>
                        </UITag>
                      )}
                      {card.workflowRef && (
                        <UITag variant="neutral">
                          <code>{`→ ${card.workflowRef}`}</code>
                        </UITag>
                      )}
                    </div>
                  )}

                  {(summaryChips.length > 0 || costPill || card.previewUrl) && (
                    <div className={styles.metaRow}>
                      {summaryChips.map((chip) => (
                        <UITag key={chip.id} variant="neutral">
                          {chip.label}
                        </UITag>
                      ))}
                      {costPill && <span className={styles.costPill}>{costPill}</span>}
                      {card.previewUrl && (
                        <a
                          href={card.previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={styles.previewLink}
                        >
                          {t('activity.asyncEvidence.openPreview', undefined, 'Open Preview')}
                          <ExternalLink size={13} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  )}

                  {permissions.length > 0 && (
                    <div className={styles.metaRow}>
                      <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {t('activity.asyncEvidence.permissionsLabel', undefined, 'Permissions:')}
                      </span>
                      {permissions.map((perm) => (
                        <UITag key={perm} variant="neutral">
                          <code>{perm}</code>
                        </UITag>
                      ))}
                    </div>
                  )}

                  <div className={styles.actions}>
                    <UIButton
                      variant="primary"
                      loading={isBusy}
                      onClick={() => void handleDecision(card.proposalId, 'approve')}
                    >
                      {t('activity.asyncEvidence.approve', undefined, 'Approve')}
                    </UIButton>
                    <UIButton
                      disabled={isBusy}
                      onClick={() => void handleDecision(card.proposalId, 'reject')}
                    >
                      {t('activity.asyncEvidence.reject', undefined, 'Reject')}
                    </UIButton>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {rollups.length > 0 && (
        <section className={styles.section} aria-label={t('activity.asyncEvidence.resolvedOvernightHeading', undefined, 'Resolved overnight')}>
          <h2 className={styles.sectionHeading}>{t('activity.asyncEvidence.resolvedOvernightHeading', undefined, 'Resolved overnight')}</h2>
          <div className={styles.rollupList}>
            {rollups.map((rollup) => {
              const expanded = expandedRollups.has(rollup.correlationId);
              const percent = rollup.totalRuns > 0
                ? Math.min(100, Math.round((rollup.succeeded / rollup.totalRuns) * 100))
                : 0;
              const costPill = formatCostPill(rollup.totalCostUsd, rollup.totalTokens);

              return (
                <div key={rollup.correlationId} className={styles.rollupCard} data-testid="campaign-rollup-card">
                  <button
                    type="button"
                    className={styles.rollupHeader}
                    aria-expanded={expanded}
                    onClick={() => toggleRollup(rollup.correlationId)}
                  >
                    {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                    <div className={styles.rollupMain}>
                      <div className={styles.rollupTitleRow}>
                        <span className={styles.cardTitle}>
                          {rollup.title || rollup.correlationId}
                        </span>
                        <UITag variant={rollup.failed > 0 ? 'warning' : 'success'}>
                          {`${rollup.succeeded} / ${rollup.totalRuns}`}
                        </UITag>
                        {costPill && <span className={styles.costPill}>{costPill}</span>}
                      </div>
                      <div className={styles.rollupStats}>
                        <span>
                          {t(
                            'activity.asyncEvidence.rollupSucceeded',
                            { succeeded: rollup.succeeded, total: rollup.totalRuns },
                            `${rollup.succeeded} / ${rollup.totalRuns} succeeded`,
                          )}
                        </span>
                        {rollup.failed > 0 && (
                          <span>
                            {t(
                              'activity.asyncEvidence.rollupFailed',
                              { failed: rollup.failed },
                              `${rollup.failed} failed`,
                            )}
                          </span>
                        )}
                      </div>
                      <UIProgress
                        aria-label={t('activity.asyncEvidence.campaignProgressAria', undefined, 'Campaign progress')}
                        percent={percent}
                        showInfo={false}
                        status={
                          rollup.failed > 0 && rollup.succeeded === 0
                            ? 'exception'
                            : rollup.failed > 0
                              ? 'normal'
                              : rollup.running > 0
                                ? 'active'
                                : 'success'
                        }
                      />
                    </div>
                  </button>

                  {expanded && rollup.runs.length > 0 && (
                    <ul className={styles.rollupRuns}>
                      {rollup.runs.map((run) => {
                        const runCost = formatCostPill(run.costUsd, run.tokensUsed);
                        return (
                          <li key={run.runId} className={styles.rollupRunRow}>
                            <Link
                              to={`/p/workflows/runs/${encodeURIComponent(run.runId)}`}
                              className={styles.runLink}
                            >
                              {run.summary || run.workflowId}
                            </Link>
                            <div className={styles.metaRow}>
                              {runCost && <span className={styles.costPill}>{runCost}</span>}
                              <UITag variant={runStatusVariant(run.status)}>
                                {runStatusLabel(run.status, t)}
                              </UITag>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

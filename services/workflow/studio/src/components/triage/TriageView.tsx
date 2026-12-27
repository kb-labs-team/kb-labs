import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * Workflow run triage feed, grouped by the next useful action.
 */

import * as React from 'react';
import { UIAlert, UIBox, UIButton, UICard, UISkeleton, UITag, UITypographyText } from '@kb-labs/sdk/studio';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { StatusDot } from '../pipeline/shared';
import {
  deriveEffectiveRunStatus,
  formatShortRunId,
  presentWorkflowIdentity,
} from '../shared/workflow-presentation';
import { RunCard } from './RunCard';
import styles from './run-card.module.css';

const GROUPS: { key: string; labelKey: string; label: string; statuses: string[] }[] = [
  { key: 'attention', labelKey: 'workflow.runs.groups.attention', label: 'Needs Attention', statuses: ['waiting_approval'] },
  { key: 'running', labelKey: 'workflow.runs.groups.running', label: 'In progress', statuses: ['running', 'queued', 'waiting_child', 'waiting_event'] },
  { key: 'success', labelKey: 'workflow.runs.groups.success', label: 'Succeeded', statuses: ['success'] },
  { key: 'failed', labelKey: 'workflow.runs.groups.failed', label: 'Failed', statuses: ['failed', 'dlq'] },
  { key: 'other', labelKey: 'workflow.runs.groups.other', label: 'Other', statuses: ['cancelled', 'skipped'] },
];

type FailureCluster =
  | { kind: 'single'; run: WorkflowRun }
  | { kind: 'cluster'; key: string; runs: WorkflowRun[]; error?: string };

function clusterRepeatedFailures(runs: WorkflowRun[]): FailureCluster[] {
  const counts = new Map<string, WorkflowRun[]>();
  const order: string[] = [];
  for (const run of runs) {
    const error = (run.result?.error?.message ?? '').trim();
    const key = `${run.name}::${error}`;
    if (!counts.has(key)) {
      counts.set(key, []);
      order.push(key);
    }
    counts.get(key)!.push(run);
  }
  const out: FailureCluster[] = [];
  for (const key of order) {
    const items = counts.get(key)!;
    if (items.length >= 3) {
      out.push({ kind: 'cluster', key, runs: items, error: items[0]?.result?.error?.message });
    } else {
      for (const run of items) {
        out.push({ kind: 'single', run });
      }
    }
  }
  return out;
}

interface TriageViewProps {
  runs: WorkflowRun[];
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  onRunClick: (runId: string) => void;
}

export function TriageView({ runs, loading = false, error = null, onRetry, onRunClick }: TriageViewProps) {
  const { t } = useWorkflowStudioI18n();
  const [expandedClusters, setExpandedClusters] = React.useState<Set<string>>(() => new Set());

  const grouped = React.useMemo(() => {
    const result: Record<string, WorkflowRun[]> = {};
    for (const group of GROUPS) {
      result[group.key] = runs.filter((run) => group.statuses.includes(deriveEffectiveRunStatus(run)));
    }
    return result;
  }, [runs]);
  const nonEmptyGroups = GROUPS.filter((group) => (grouped[group.key]?.length ?? 0) > 0);

  if (loading && runs.length === 0) {
    return <UISkeleton active lines={5} />;
  }

  if (error && runs.length === 0) {
    return (
      <UIAlert
        variant="error"
        message={t('workflow.runs.loadError', undefined, 'Failed to load workflow runs')}
        description={error.message}
        showIcon
        action={onRetry ? (
          <UIButton size="small" onClick={onRetry}>
            {t('workflow.actions.retry', undefined, 'Retry')}
          </UIButton>
        ) : undefined}
      />
    );
  }

  if (runs.length === 0) {
    return <UIBox pt={8} pb={8} style={{ color: 'var(--text-secondary)' }}><UITypographyText className="typo-description text-secondary">{t('workflow.runs.noRunsFound', undefined, 'No runs found')}</UITypographyText></UIBox>;
  }

  const toggleCluster = (key: string) => {
    setExpandedClusters((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {nonEmptyGroups.map((group) => {
        const label = t(group.labelKey, undefined, group.label);
        const groupRuns = grouped[group.key]!;
        const failureEntries = group.key === 'failed' ? clusterRepeatedFailures(groupRuns) : null;
        return (
          <section key={group.key} aria-label={label}>
            <UIBox pl={1} pr={1} pb={2} style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <UITypographyText className="typo-label" style={{ color: 'var(--text-secondary)' }}>{label}</UITypographyText>
              <UITypographyText className="typo-caption text-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>{groupRuns.length}</UITypographyText>
            </UIBox>
            <UICard size="sm" className={styles.groupCard}>
              {failureEntries ? failureEntries.map((entry) => {
                if (entry.kind === 'single') {
                  return <RunCard key={entry.run.id} run={entry.run} showStatus={false} onClick={() => onRunClick(entry.run.id)} />;
                }
                const latest = entry.runs[0]!;
                const identity = presentWorkflowIdentity({ name: latest.name, id: latest.name });
                const expanded = expandedClusters.has(entry.key);
                return (
                  <div key={entry.key} className={styles.cluster}>
                    <div className={styles.clusterHeader}>
                      <button
                        type="button"
                        className={styles.clusterSummaryBtn}
                        onClick={() => toggleCluster(entry.key)}
                        aria-expanded={expanded}
                      >
                        <span className={styles.runNameRow}>
                          <StatusDot status="failed" />
                          <span className={styles.runName}>{identity.title}</span>
                          {identity.sourceBadge && <UITag variant="neutral">{identity.sourceBadge}</UITag>}
                          <span className={styles.clusterCount}>
                            {t('workflow.runs.repeatedFailures', { count: entry.runs.length }, `${entry.runs.length} runs`)}
                          </span>
                        </span>
                        {entry.error && <span className={styles.clusterError}>{entry.error}</span>}
                      </button>
                      <div className={styles.clusterActions}>
                        <UIButton size="small" onClick={() => onRunClick(latest.id)}>
                          {t('workflow.runs.openLatest', { id: formatShortRunId(latest.id) }, `Latest ${formatShortRunId(latest.id)}`)}
                        </UIButton>
                        <UIButton size="small" variant="default" onClick={() => toggleCluster(entry.key)}>
                          {expanded
                            ? t('workflow.runs.hideGroup', undefined, 'Hide')
                            : t('workflow.runs.showGroup', undefined, 'Show all')}
                        </UIButton>
                      </div>
                    </div>
                    {expanded && (
                      <div className={styles.clusterItems}>
                        {entry.runs.map((run) => (
                          <RunCard key={run.id} run={run} showStatus={false} onClick={() => onRunClick(run.id)} />
                        ))}
                      </div>
                    )}
                  </div>
                );
              }) : groupRuns.map((run) => (
                <RunCard key={run.id} run={run} showStatus={group.statuses.length > 1} onClick={() => onRunClick(run.id)} />
              ))}
            </UICard>
          </section>
        );
      })}
    </div>
  );
}

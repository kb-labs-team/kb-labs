import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * Workflow run triage feed, grouped by the next useful action.
 */

import * as React from 'react';
import { UITypographyText } from '@kb-labs/sdk/studio';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { RunCard } from './RunCard';

const GROUPS: { key: string; labelKey: string; label: string; statuses: string[] }[] = [
  { key: 'attention', labelKey: 'workflow.runs.groups.attention', label: 'Needs Attention', statuses: ['waiting_approval'] },
  { key: 'running', labelKey: 'workflow.runs.groups.running', label: 'In progress', statuses: ['running', 'queued', 'waiting_child'] },
  { key: 'success', labelKey: 'workflow.runs.groups.success', label: 'Succeeded', statuses: ['success'] },
  { key: 'failed', labelKey: 'workflow.runs.groups.failed', label: 'Failed', statuses: ['failed', 'dlq'] },
  { key: 'other', labelKey: 'workflow.runs.groups.other', label: 'Other', statuses: ['cancelled', 'skipped'] },
];

interface TriageViewProps {
  runs: WorkflowRun[];
  onRunClick: (runId: string) => void;
}

export function TriageView({ runs, onRunClick }: TriageViewProps) {
  const { t } = useWorkflowStudioI18n();
  const grouped = React.useMemo(() => {
    const result: Record<string, WorkflowRun[]> = {};
    for (const group of GROUPS) result[group.key] = runs.filter((run) => group.statuses.includes(run.status));
    return result;
  }, [runs]);
  const nonEmptyGroups = GROUPS.filter((group) => (grouped[group.key]?.length ?? 0) > 0);

  if (runs.length === 0) {
    return <div style={{ padding: '32px 0', color: 'var(--text-secondary)' }}><UITypographyText className="typo-description text-secondary">{t('workflow.runs.noRunsFound', undefined, 'No runs found')}</UITypographyText></div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {nonEmptyGroups.map((group) => {
        const label = t(group.labelKey, undefined, group.label);
        return (
        <section key={group.key} aria-label={label}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '0 12px 6px' }}>
            <UITypographyText className="typo-label" style={{ color: 'var(--text-secondary)' }}>{label}</UITypographyText>
            <UITypographyText className="typo-caption text-tertiary">{grouped[group.key]!.length}</UITypographyText>
          </div>
          {grouped[group.key]!.map((run) => <RunCard key={run.id} run={run} showStatus={group.statuses.length > 1} onClick={() => onRunClick(run.id)} />)}
        </section>
        );
      })}
    </div>
  );
}

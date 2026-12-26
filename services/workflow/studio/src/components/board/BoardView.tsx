import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * Board (kanban) view for workflow runs.
 * Columns: Queued → Running → Waiting Approval → Success → Failed → Cancelled
 */

import { UITypographyText } from '@kb-labs/sdk/studio';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { deriveEffectiveRunStatus, type EffectiveRunStatus } from '../shared/workflow-presentation';
import { RunCard } from '../triage/RunCard';

const COLUMNS: { status: EffectiveRunStatus; labelKey: string; label: string; color: string }[] = [
  { status: 'queued',           labelKey: 'workflow.status.queued',          label: 'Queued',            color: 'var(--text-tertiary)' },
  { status: 'running',          labelKey: 'workflow.status.running',         label: 'Running',           color: 'var(--info)' },
  { status: 'waiting_approval', labelKey: 'workflow.status.waitingApproval', label: 'Waiting Approval',  color: 'var(--warning)' },
  { status: 'waiting_event',    labelKey: 'workflow.status.waitingEvent',    label: 'Waiting for event', color: 'var(--info)' },
  { status: 'waiting_child',    labelKey: 'workflow.status.waitingChild',    label: 'Waiting for child', color: 'var(--info)' },
  { status: 'success',          labelKey: 'workflow.status.success',         label: 'Success',           color: 'var(--success)' },
  { status: 'failed',           labelKey: 'workflow.status.failed',          label: 'Failed',            color: 'var(--error)' },
  { status: 'dlq',              labelKey: 'workflow.status.dlq',             label: 'Dead Letter',       color: 'var(--error)' },
  { status: 'cancelled',        labelKey: 'workflow.status.cancelled',       label: 'Cancelled',         color: 'var(--text-tertiary)' },
  { status: 'skipped',          labelKey: 'workflow.status.skipped',         label: 'Skipped',           color: 'var(--text-tertiary)' },
];

interface BoardViewProps {
  runs: WorkflowRun[];
  onRunClick: (runId: string) => void;
}

export function BoardView({ runs, onRunClick }: BoardViewProps) {
  const { t } = useWorkflowStudioI18n();
  const byStatus = new Map<EffectiveRunStatus, WorkflowRun[]>();
  for (const col of COLUMNS) {
    byStatus.set(col.status, []);
  }
  for (const run of runs) {
    const effective = deriveEffectiveRunStatus(run);
    const bucket = byStatus.get(effective);
    if (bucket) {
      bucket.push(run);
    }
  }

  const activeCols = COLUMNS.filter((col) => (byStatus.get(col.status)?.length ?? 0) > 0);

  if (activeCols.length === 0) {
    return (
      <div style={{ textAlign: 'center', padding: '48px 0' }}>
        <UITypographyText className="typo-description text-secondary">{t('workflow.runs.noRunsFound', undefined, 'No runs found')}</UITypographyText>
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        gap: 16,
        overflowX: 'auto',
        paddingBottom: 8,
        scrollSnapType: 'x mandatory',
        WebkitOverflowScrolling: 'touch' }}
    >
      {activeCols.map((col) => (
        <div
          key={col.status}
          style={{ width: 'min(300px, 84vw)', minWidth: 0, flex: '0 0 min(300px, 84vw)', scrollSnapAlign: 'start' }}
        >
          {/* Column header */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 6,
            marginBottom: 10, padding: '0 4px' }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: col.color, display: 'inline-block' }} />
            <UITypographyText className="typo-label" style={{ color: 'var(--text-secondary)' }}>
              {t(col.labelKey, undefined, col.label)}
            </UITypographyText>
            <UITypographyText className="typo-caption text-tertiary">
              {byStatus.get(col.status)!.length}
            </UITypographyText>
          </div>

          {/* Cards */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {byStatus.get(col.status)!.map((run) => (
              <RunCard key={run.id} run={run} variant="board" onClick={() => onRunClick(run.id)} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

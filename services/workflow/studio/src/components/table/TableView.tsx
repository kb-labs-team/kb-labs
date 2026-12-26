import { useWorkflowStudioI18n } from '../../i18n/messages';
/**
 * Table view for workflow runs — sortable, filterable list.
 * Extracted from WorkflowsRuns.tsx to be used as one of the view modes.
 */

import { useMemo } from 'react';
import { useFormatters } from '@kb-labs/sdk/studio';
import {
  UITable, UITypographyText } from '@kb-labs/sdk/studio';
import type { UITableColumn } from '@kb-labs/sdk/studio';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { WorkflowStatusBadge } from '../shared/WorkflowStatusBadge';
import { formatWorkflowDate } from '../shared/format-date';
import { formatWorkflowDuration } from '../shared/format-duration';
import { resolveRunTrigger } from '../shared/run-trigger';
import {
  computeRunDurationMs,
  deriveEffectiveRunStatus,
  formatShortRunId,
  presentWorkflowIdentity,
} from '../shared/workflow-presentation';
import styles from '../../pages/workflow-collections.module.css';

function formatDuration(run: WorkflowRun, locale: string) {
  const ms = computeRunDurationMs(run);
  return ms != null ? (formatWorkflowDuration(ms, locale, { decimals: true }) ?? '—') : '—';
}

interface TableViewProps {
  runs: WorkflowRun[];
  loading: boolean;
  onRunClick: (runId: string) => void;
}

export function TableView({ runs, loading, onRunClick }: TableViewProps) {
  const { locale, t } = useWorkflowStudioI18n();
  const { formatDate } = useFormatters();
  const columns = useMemo<UITableColumn<WorkflowRun>[]>(
    () => [
      {
        title: t('workflow.runs.columns.workflow', undefined, 'Workflow'),
        dataIndex: 'name',
        key: 'name',
        ellipsis: true,
        render: (_value: unknown, record: WorkflowRun) => {
          const identity = presentWorkflowIdentity({ name: record.name, id: record.name });
          const shortId = formatShortRunId(record.id);
          return (
            <div style={{ minWidth: 0 }}>
              <UITypographyText className="typo-body" strong ellipsis={{ tooltip: identity.technicalId ?? identity.title }}>
                {identity.title}
              </UITypographyText>
              <div className={styles.cellMonoMuted} title={record.id}>
                {shortId}
                {identity.sourceBadge ? ` · ${identity.sourceBadge}` : record.version ? ` · v${record.version}` : ''}
              </div>
            </div>
          );
        } },
      {
        title: t('workflow.runs.columns.status', undefined, 'Status'),
        dataIndex: 'status',
        key: 'status',
        width: 196,
        render: (_status: WorkflowRun['status'], record: WorkflowRun) => (
          <WorkflowStatusBadge status={deriveEffectiveRunStatus(record)} />
        ) },
      {
        title: t('workflow.runs.columns.triggeredBy', undefined, 'Triggered By'),
        key: 'actor',
        width: 180,
        responsive: ['lg'],
        ellipsis: true,
        render: (_value: unknown, record: WorkflowRun) => {
          const trigger = resolveRunTrigger(record, t);
          return (
            <UITypographyText className="typo-caption text-secondary" ellipsis={{ tooltip: trigger.triggeredByLabel }}>
              {trigger.triggeredByLabel}
            </UITypographyText>
          );
        } },
      {
        title: t('workflow.runs.columns.startedAt', undefined, 'Started At'),
        dataIndex: 'startedAt',
        key: 'startedAt',
        width: 152,
        render: (val: string) => (
          <UITypographyText className="typo-caption" style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {val ? formatWorkflowDate(formatDate, val) : '—'}
          </UITypographyText>
        ) },
      {
        title: t('workflow.runs.columns.duration', undefined, 'Duration'),
        key: 'duration',
        width: 100,
        align: 'right' as const,
        render: (_value: unknown, record: WorkflowRun) => (
          <UITypographyText className="typo-caption" style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {formatDuration(record, locale)}
          </UITypographyText>
        ) },
    ],
    [formatDate, locale, t],
  );

  return (
    <UITable
      rowKey="id"
      columns={columns}
      dataSource={runs}
      loading={loading}
      pagination={{ pageSize: 20 }}
      mobileCardRender={(record) => {
        const trigger = resolveRunTrigger(record, t);
        const identity = presentWorkflowIdentity({ name: record.name, id: record.name });
        const effectiveStatus = deriveEffectiveRunStatus(record);
        return (
          <div
            className={styles.mobileCard}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onRunClick(record.id);
              }
            }}
          >
            <div className={styles.mobileCardHeader}>
              <span className={styles.mobileCardTitle}>
                {identity.title}
              </span>
              <WorkflowStatusBadge status={effectiveStatus} />
            </div>
            <div className={styles.mobileCardCode}>{formatShortRunId(record.id)}</div>
            <div className={styles.mobileCardMeta}>
              <span>{trigger.triggeredByLabel}</span>
              <span>·</span>
              <span>{formatDuration(record, locale)}</span>
              {record.startedAt && (
                <>
                  <span>·</span>
                  <span>{formatWorkflowDate(formatDate, record.startedAt)}</span>
                </>
              )}
            </div>
          </div>
        );
      }}
      onRow={(record) => ({
        style: { cursor: 'pointer' },
        onClick: () => onRunClick(record.id) })}
    />
  );
}

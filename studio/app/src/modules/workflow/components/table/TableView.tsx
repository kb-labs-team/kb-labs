/**
 * Table view for workflow runs — sortable, filterable list.
 * Extracted from WorkflowsRuns.tsx to be used as one of the view modes.
 */

import { useMemo } from 'react';
import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import {
  UITable, UITypographyText } from '@kb-labs/studio-ui-kit';
import type { UITableColumn } from '@kb-labs/studio-ui-kit';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { WorkflowStatusBadge } from '../shared/WorkflowStatusBadge';
import { formatWorkflowDate } from '../shared/format-date';
import { formatWorkflowDuration } from '../shared/format-duration';
import { resolveRunTrigger } from '../shared/run-trigger';
import styles from '../../pages/workflow-collections.module.css';

function formatDuration(run: WorkflowRun, locale: string) {
  if (!run.startedAt) { return '-'; }
  const start = new Date(run.startedAt).getTime();
  const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
  return formatWorkflowDuration(end - start, locale) ?? '-';
}

interface TableViewProps {
  runs: WorkflowRun[];
  loading: boolean;
  onRunClick: (runId: string) => void;
}

export function TableView({ runs, loading, onRunClick }: TableViewProps) {
  const { locale, t } = useLocale();
  const { formatDate } = useFormatters();
  const columns = useMemo<UITableColumn<WorkflowRun>[]>(
    () => [
      {
        title: t('workflow.runs.columns.runId', undefined, 'Run ID'),
        dataIndex: 'id',
        key: 'id',
        width: 148,
        ellipsis: true,
        render: (value: string) => (
          <UITypographyText className="typo-caption" code ellipsis={{ tooltip: value }}>
            {value.slice(0, 14)}…
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.workflow', undefined, 'Workflow'),
        dataIndex: 'name',
        key: 'name',
        width: 180,
        ellipsis: true,
        render: (_value: unknown, record: WorkflowRun) => (
          <UITypographyText className="typo-body" strong ellipsis={{ tooltip: `${record.name}@${record.version}` }}>
            {record.name}@{record.version}
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.status', undefined, 'Status'),
        dataIndex: 'status',
        key: 'status',
        width: 116,
        render: (status: WorkflowRun['status']) => <WorkflowStatusBadge status={status} />,
      },
      {
        title: t('workflow.runs.columns.triggeredBy', undefined, 'Triggered By'),
        key: 'actor',
        width: 120,
        ellipsis: true,
        render: (_value: unknown, record: WorkflowRun) => {
          const trigger = resolveRunTrigger(record, t);
          return (
            <UITypographyText className="typo-caption text-secondary" ellipsis={{ tooltip: trigger.triggeredByLabel }}>
              {trigger.triggeredByLabel}
            </UITypographyText>
          );
        },
      },
      {
        title: t('workflow.runs.columns.startedAt', undefined, 'Started At'),
        dataIndex: 'startedAt',
        key: 'startedAt',
        width: 156,
        render: (val: string) => (
          <UITypographyText className="typo-caption" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {val ? formatWorkflowDate(formatDate, val) : '-'}
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.finishedAt', undefined, 'Finished At'),
        dataIndex: 'finishedAt',
        key: 'finishedAt',
        width: 156,
        render: (value?: string) => (
          <UITypographyText className="typo-caption" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {value ? <time dateTime={value}>{formatWorkflowDate(formatDate, value)}</time> : '-'}
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.duration', undefined, 'Duration'),
        key: 'duration',
        width: 84,
        render: (_value: unknown, record: WorkflowRun) => (
          <UITypographyText className="typo-caption" style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {formatDuration(record, locale)}
          </UITypographyText>
        ),
      },
    ],
    [formatDate, locale, t],
  );

  return (
    <UITable
      rowKey="id"
      columns={columns}
      dataSource={runs}
      loading={loading}
      scroll={{ x: 'max-content' }}
      pagination={{ pageSize: 20 }}
      mobileCardRender={(record) => {
        const trigger = resolveRunTrigger(record, t);
        return (
          <div
            className={`${styles.mobileCard} ${styles.mobileCardClickable}`}
            role="button"
            tabIndex={0}
            onClick={() => onRunClick(record.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onRunClick(record.id);
              }
            }}
          >
            <div className={styles.mobileCardHeader}>
              <span className={styles.mobileCardTitle}>
                {record.name}@{record.version}
              </span>
              <WorkflowStatusBadge status={record.status} />
            </div>
            <div className={styles.mobileCardCode}>{record.id.slice(0, 16)}…</div>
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
        onClick: () => onRunClick(record.id),
      })}
    />
  );
}

/**
 * Table view for workflow runs — sortable, filterable list.
 * Extracted from WorkflowsRuns.tsx to be used as one of the view modes.
 */

import { useMemo } from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UITable, UITypographyText } from '@kb-labs/studio-ui-kit';
import type { UITableColumn } from '@kb-labs/studio-ui-kit';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { WorkflowStatusBadge } from '../shared/WorkflowStatusBadge';
import styles from '../../pages/workflow-collections.module.css';

function formatDate(dateStr: string | undefined, locale: string) {
  if (!dateStr) { return '-'; }
  return new Date(dateStr).toLocaleString(locale);
}

function formatDuration(run: WorkflowRun) {
  if (!run.startedAt) { return '-'; }
  const start = new Date(run.startedAt).getTime();
  const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
  const ms = end - start;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) { return `${seconds}s`; }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) { return `${minutes}m ${seconds % 60}s`; }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

interface TableViewProps {
  runs: WorkflowRun[];
  loading: boolean;
  onRunClick: (runId: string) => void;
}

export function TableView({ runs, loading, onRunClick }: TableViewProps) {
  const { locale, t } = useLocale();
  const columns = useMemo<UITableColumn<WorkflowRun>[]>(
    () => [
      {
        title: t('workflow.runs.columns.runId', undefined, 'Run ID'),
        dataIndex: 'id',
        key: 'id',
        width: 180,
        render: (value: string) => (
          <UITypographyText className="typo-caption" code ellipsis={{ tooltip: value }}>
            {value.slice(0, 16)}...
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.workflow', undefined, 'Workflow'),
        dataIndex: 'name',
        key: 'name',
        width: 220,
        render: (_value: unknown, record: WorkflowRun) => (
          <UITypographyText className="typo-body" strong>
            {record.name}@{record.version}
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.status', undefined, 'Status'),
        dataIndex: 'status',
        key: 'status',
        width: 140,
        render: (status: WorkflowRun['status']) => <WorkflowStatusBadge status={status} />,
      },
      {
        title: t('workflow.runs.columns.triggeredBy', undefined, 'Triggered By'),
        key: 'actor',
        width: 140,
        render: (_value: unknown, record: WorkflowRun) => (
          <UITypographyText className="typo-caption text-secondary">
            {record.trigger.actor ?? t('workflow.runs.unknownActor', undefined, 'unknown')}
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.startedAt', undefined, 'Started At'),
        dataIndex: 'startedAt',
        key: 'startedAt',
        width: 180,
        render: (val: string) => (
          <UITypographyText className="typo-caption">{formatDate(val, locale)}</UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.finishedAt', undefined, 'Finished At'),
        dataIndex: 'finishedAt',
        key: 'finishedAt',
        width: 200,
        render: (value?: string) => (
          <UITypographyText className="typo-caption">
            {value ? <time dateTime={value}>{formatDate(value, locale)}</time> : '-'}
          </UITypographyText>
        ),
      },
      {
        title: t('workflow.runs.columns.duration', undefined, 'Duration'),
        key: 'duration',
        width: 100,
        render: (_value: unknown, record: WorkflowRun) => (
          <UITypographyText className="typo-caption">{formatDuration(record)}</UITypographyText>
        ),
      },
    ],
    [locale, t],
  );

  return (
    <UITable
      rowKey="id"
      columns={columns}
      dataSource={runs}
      loading={loading}
      scroll={{ x: 1160 }}
      pagination={{ pageSize: 20 }}
      mobileCardRender={(record) => (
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
            <span>{record.trigger.actor ?? t('workflow.runs.unknownActor', undefined, 'unknown')}</span>
            <span>·</span>
            <span>{formatDuration(record)}</span>
            {record.startedAt && (
              <>
                <span>·</span>
                <span>{formatDate(record.startedAt, locale)}</span>
              </>
            )}
          </div>
        </div>
      )}
      onRow={(record) => ({
        style: { cursor: 'pointer' },
        onClick: () => onRunClick(record.id),
      })}
    />
  );
}

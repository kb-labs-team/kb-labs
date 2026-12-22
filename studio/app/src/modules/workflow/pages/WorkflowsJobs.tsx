/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-jobs-page
 * Background job monitor.
 */

import * as React from 'react';
import { formatCompactDateTime, formatDuration, UITable, UISpace, UITypographyText, UISelect, UIPage, UIPageHeader, UIStatusMark, type UIStatusMarkTone } from '@kb-labs/studio-ui-kit';
import { useData, useLocale } from '@kb-labs/studio-hooks';
import type { JobStatusInfo, JobListFilter } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

function statusTone(status: string): UIStatusMarkTone {
  if (status === 'success' || status === 'completed') return 'success';
  if (status === 'failed' || status === 'dlq') return 'error';
  if (status === 'running' || status === 'cancelled') return 'warning';
  return 'default';
}

const STATUS_LABEL_KEYS: Record<string, string> = {
  pending: 'workflow.status.pending',
  queued: 'workflow.status.queued',
  running: 'workflow.status.running',
  success: 'workflow.status.success',
  completed: 'workflow.status.completed',
  failed: 'workflow.status.failed',
  cancelled: 'workflow.status.cancelled',
  dlq: 'workflow.status.dlq',
};

function capitalize(status: string): string {
  return status ? status.charAt(0).toUpperCase() + status.slice(1).toLowerCase() : status;
}

function shortId(id: string): string {
  return id.length > 10 ? `#${id.slice(-8)}` : `#${id}`;
}

function formatElapsed(start?: Date | string, end?: Date | string) {
  if (!start) return '—';
  const elapsedMs = new Date(end ?? Date.now()).getTime() - new Date(start).getTime();
  return formatDuration(elapsedMs >= 0 ? elapsedMs : 0);
}

export default function WorkflowsJobs() {
  const { t } = useLocale();
  const [filters, setFilters] = React.useState<JobListFilter>({ limit: 50 });
  const translateStatus = (status: string) => {
    const key = STATUS_LABEL_KEYS[status];
    const fallback = capitalize(status);
    return key ? t(key, undefined, fallback) : fallback;
  };
  const { projectId: selectedProjectId } = useProjectContext();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  const { data: jobsData, isLoading } = useData<{ jobs: JobStatusInfo[] }>(projectWorkflowEndpoint(projectId, 'jobs'), {
    params: filters as Record<string, string | number | boolean>, enabled: hasProjects,
  });
  const jobs = jobsData?.jobs ?? [];
  const types = [...new Set(jobs.map((job) => job.type))];
  const columns = [
    {
      title: t('workflow.jobs.columns.job', undefined, 'Job'), dataIndex: 'type', key: 'type', width: 280,
      render: (type: string, job: JobStatusInfo) => (
        <div className={styles.cellInlineMeta} title={job.id}>
          <span className={styles.cellPrimary}>{type}</span>
          <span className={styles.cellMonoMuted}>{shortId(job.id)}</span>
        </div>
      ),
    },
    {
      title: t('workflow.jobs.columns.status', undefined, 'Status'), dataIndex: 'status', key: 'status', width: 280,
      render: (status: string, job: JobStatusInfo) => (
        <UISpace direction="vertical" className="gap-tight">
          <UIStatusMark tone={statusTone(status)} label={translateStatus(status)} />
          {job.progress !== undefined && status === 'running' && (
            <UITypographyText className="typo-caption text-secondary" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {job.progress}%{job.progressMessage ? ` · ${job.progressMessage}` : ''}
            </UITypographyText>
          )}
          {job.error && (
            <details className={styles.errorDisclosure}>
              <summary>{job.error}</summary>
              <pre>{job.error}</pre>
            </details>
          )}
        </UISpace>
      ),
    },
    {
      title: t('workflow.jobs.columns.created', undefined, 'Created'), dataIndex: 'createdAt', key: 'createdAt', width: 150,
      render: (date?: Date | string) => (
        <span className={styles.cellTabular} title={date ? new Date(date).toISOString() : undefined}>
          {formatCompactDateTime(date)}
        </span>
      ),
    },
    {
      title: t('workflow.jobs.columns.duration', undefined, 'Duration'), key: 'duration', width: 100,
      render: (_: unknown, job: JobStatusInfo) => (
        <span className={styles.cellTabular}>{formatElapsed(job.startedAt, job.finishedAt)}</span>
      ),
    },
    {
      title: t('workflow.jobs.columns.attempts', undefined, 'Attempts'), key: 'attempts', width: 96,
      render: (_: unknown, job: JobStatusInfo) => (
        <span className={styles.cellTabular}>{job.attempt ?? 0} / {job.maxRetries ?? 3}</span>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader title={t('workflow.jobs.title', undefined, 'Background Jobs')} description={t('workflow.jobs.description', undefined, 'Monitor background work for the selected project')}
        breadcrumbs={[
          { title: t('workflow.breadcrumbs.home', undefined, 'Home'), href: '/' },
          { title: t('workflow.breadcrumbs.workflows', undefined, 'Workflows'), href: '/p/workflows/runs' },
          { title: t('workflow.breadcrumbs.jobs', undefined, 'Jobs') },
        ]} />
      <div className={styles.toolbar}>
        <UISelect className={styles.toolbarSelect} aria-label={t('workflow.jobs.filterByStatus', undefined, 'Filter jobs by status')} placeholder={t('workflow.status.allStatuses', undefined, 'All statuses')} allowClear value={filters.status}
          onChange={(status) => setFilters({ ...filters, status: status as JobListFilter['status'] })}
          options={[
            { label: t('workflow.status.pending', undefined, 'Pending'), value: 'pending' },
            { label: t('workflow.status.running', undefined, 'Running'), value: 'running' },
            { label: t('workflow.status.completed', undefined, 'Completed'), value: 'completed' },
            { label: t('workflow.status.failed', undefined, 'Failed'), value: 'failed' },
            { label: t('workflow.status.cancelled', undefined, 'Cancelled'), value: 'cancelled' },
          ]} />
        <UISelect className={styles.toolbarSelect} aria-label={t('workflow.jobs.filterByType', undefined, 'Filter jobs by type')} placeholder={t('workflow.jobs.allTypes', undefined, 'All types')} allowClear showSearch value={filters.type}
          onChange={(type) => setFilters({ ...filters, type: type as string | undefined })}
          options={types.map((type) => ({ label: type, value: type }))} />
        <UISelect aria-label={t('workflow.jobs.perPage', undefined, 'Jobs per page')} style={{ width: 96 }} value={filters.limit || 50}
          onChange={(limit) => setFilters({ ...filters, limit: limit as number })}
          options={[{ label: '25', value: 25 }, { label: '50', value: 50 }, { label: '100', value: 100 }, { label: '200', value: 200 }]} />
      </div>
      <UITable
        dataSource={jobs}
        columns={columns}
        loading={isLoading}
        rowKey="id"
        pagination={false}
        mobileCardRender={(job: JobStatusInfo) => (
          <div className={styles.mobileCard}>
            <div className={styles.mobileCardHeader}>
              <span className={styles.mobileCardTitle}>{job.type}</span>
              <UIStatusMark tone={statusTone(job.status)} label={translateStatus(job.status)} />
            </div>
            {job.progress !== undefined && job.status === 'running' && (
              <div className={styles.mobileCardDesc}>
                {job.progress}%{job.progressMessage ? ` · ${job.progressMessage}` : ''}
              </div>
            )}
            <div className={styles.mobileCardMeta}>
              <span className={styles.cellMonoMuted}>{shortId(job.id)}</span>
              <span>· {formatCompactDateTime(job.createdAt)}</span>
              <span>· {formatElapsed(job.startedAt, job.finishedAt)}</span>
              <span>· {job.attempt ?? 0}/{job.maxRetries ?? 3}</span>
            </div>
            {job.error && (
              <details className={styles.errorDisclosure} style={{ minWidth: 0 }}>
                <summary>{job.error}</summary>
                <pre style={{ maxWidth: '100%' }}>{job.error}</pre>
              </details>
            )}
          </div>
        )}
      />
    </UIPage>
  );
}

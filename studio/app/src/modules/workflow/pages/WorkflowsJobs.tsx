/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-jobs-page
 * Background job monitor.
 */

import * as React from 'react';
import { UITable, UITag, UISpace, UITypographyText, UISelect, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { useData } from '@kb-labs/studio-hooks';
import type { JobStatusInfo, JobListFilter } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './workflow-collections.module.css';

const STATUS_COLORS: Record<string, string> = {
  queued: 'default', pending: 'default', running: 'processing', success: 'success', completed: 'success',
  failed: 'error', cancelled: 'warning', skipped: 'default', dlq: 'error',
};

function formatDate(date?: Date | string) {
  if (!date) return '—';
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? String(date) : parsed.toLocaleString();
}

function formatDuration(start?: Date | string, end?: Date | string) {
  if (!start) return '—';
  const elapsedMs = new Date(end ?? Date.now()).getTime() - new Date(start).getTime();
  if (!Number.isFinite(elapsedMs)) return '—';
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export default function WorkflowsJobs() {
  const [filters, setFilters] = React.useState<JobListFilter>({ limit: 50 });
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
      title: 'Job', dataIndex: 'type', key: 'type', width: 280,
      render: (type: string, job: JobStatusInfo) => (
        <div>
          <UITypographyText className="typo-body" strong style={{ display: 'block' }}>{type}</UITypographyText>
          <UITypographyText className="typo-caption text-tertiary" code title={job.id}>{job.id}</UITypographyText>
        </div>
      ),
    },
    {
      title: 'Status & diagnostic', dataIndex: 'status', key: 'status', width: 290,
      render: (status: string, job: JobStatusInfo) => (
        <UISpace direction="vertical" className="gap-tight">
          <UITag color={STATUS_COLORS[status] ?? 'default'}>{status.toUpperCase()}</UITag>
          {job.progress !== undefined && status === 'running' && <UITypographyText className="typo-caption text-secondary">{job.progress}%{job.progressMessage ? ` · ${job.progressMessage}` : ''}</UITypographyText>}
          {job.error && <details className={styles.errorDisclosure}>
            <summary>{job.error}</summary>
            <pre>{job.error}</pre>
          </details>}
        </UISpace>
      ),
    },
    { title: 'Created', dataIndex: 'createdAt', key: 'createdAt', width: 190, render: formatDate },
    { title: 'Duration', key: 'duration', width: 100, render: (_: unknown, job: JobStatusInfo) => formatDuration(job.startedAt, job.finishedAt) },
    { title: 'Attempts', key: 'attempts', width: 100, render: (_: unknown, job: JobStatusInfo) => `${job.attempt ?? 0} / ${job.maxRetries ?? 3}` },
  ];

  return (
    <UIPage width="full">
      <UIPageHeader title="Background Jobs" description="Monitor background work for the selected project"
        breadcrumbs={[{ title: 'Home', href: '/' }, { title: 'Workflows', href: '/p/workflows/runs' }, { title: 'Jobs' }]} />
      <div className={styles.toolbar}>
        <UISelect aria-label="Filter jobs by status" style={{ width: 160 }} placeholder="All statuses" allowClear value={filters.status}
          onChange={(status) => setFilters({ ...filters, status: status as JobListFilter['status'] })}
          options={[{ label: 'Pending', value: 'pending' }, { label: 'Running', value: 'running' }, { label: 'Completed', value: 'completed' }, { label: 'Failed', value: 'failed' }, { label: 'Cancelled', value: 'cancelled' }]} />
        <UISelect aria-label="Filter jobs by type" style={{ width: 220 }} placeholder="All types" allowClear showSearch value={filters.type}
          onChange={(type) => setFilters({ ...filters, type: type as string | undefined })}
          options={types.map((type) => ({ label: type, value: type }))} />
        <UISelect aria-label="Jobs per page" style={{ width: 100 }} value={filters.limit || 50}
          onChange={(limit) => setFilters({ ...filters, limit: limit as number })}
          options={[{ label: '25', value: 25 }, { label: '50', value: 50 }, { label: '100', value: 100 }, { label: '200', value: 200 }]} />
      </div>
      <UITable dataSource={jobs} columns={columns} loading={isLoading} rowKey="id" pagination={false} />
    </UIPage>
  );
}

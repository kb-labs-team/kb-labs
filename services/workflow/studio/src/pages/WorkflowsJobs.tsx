import { useWorkflowStudioI18n } from '../i18n/messages';
/**
 * @module @kb-labs/studio-app/modules/workflows/pages/workflows-jobs-page
 * Background job monitor.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICodeBlock,
  UIDrawer,
  UIEmptyState,
  UIKeyValueList,
  UIPage,
  UIPageHeader,
  UISelect,
  UISpace,
  UIStatusMark,
  UITable,
  UIText,
  UITypographyText,
  type UIKeyValueItem,
  type UIStatusMarkTone,
} from '@kb-labs/sdk/studio';
import { useData, useFormatters } from '@kb-labs/sdk/studio';
import type { JobStatusInfo, JobListFilter } from '@kb-labs/workflow-contracts';
import { projectWorkflowEndpoint } from '@kb-labs/workflow-contracts/routes';
import { useProjectScope } from '@kb-labs/sdk/studio';
import { formatWorkflowDate } from '../components/shared/format-date';
import { formatWorkflowDuration } from '../components/shared/format-duration';
import { formatShortRunId, presentWorkflowIdentity } from '../components/shared/workflow-presentation';
import styles from './workflow-collections.module.css';

function statusTone(status: string): UIStatusMarkTone {
  if (status === 'success' || status === 'completed') {return 'success';}
  if (status === 'failed' || status === 'dlq') {return 'error';}
  if (status === 'running' || status === 'cancelled') {return 'warning';}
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
  dlq: 'workflow.status.dlq' };

function capitalize(status: string): string {
  return status ? status.charAt(0).toUpperCase() + status.slice(1).toLowerCase() : status;
}

function formatElapsed(start?: Date | string, end?: Date | string, locale?: string) {
  if (!start) {return '—';}
  const elapsedMs = new Date(end ?? Date.now()).getTime() - new Date(start).getTime();
  return formatWorkflowDuration(elapsedMs >= 0 ? elapsedMs : 0, locale, { decimals: true }) ?? '—';
}

export default function WorkflowsJobs() {
  const { locale, t } = useWorkflowStudioI18n();
  const { formatDate } = useFormatters();
  const [filters, setFilters] = React.useState<JobListFilter>({ limit: 50 });
  const [selectedJobId, setSelectedJobId] = React.useState<string | null>(null);
  const translateStatus = (status: string) => {
    const key = STATUS_LABEL_KEYS[status];
    const fallback = capitalize(status);
    return key ? t(key, undefined, fallback) : fallback;
  };
  const selectedProjectId = useProjectScope();
  const projectId = selectedProjectId ?? '';
  const hasProjects = Boolean(selectedProjectId);
  React.useEffect(() => {
    setSelectedJobId(null);
  }, [projectId]);
  const { data: jobsData, isLoading, error, refetch } = useData<{ jobs: JobStatusInfo[] }>(projectWorkflowEndpoint(projectId, 'jobs'), {
    params: filters as Record<string, string | number | boolean>, enabled: hasProjects });
  const jobs = jobsData?.jobs ?? [];
  const selectedJob = React.useMemo(
    () => (selectedJobId ? jobs.find((job) => job.id === selectedJobId) ?? null : null),
    [jobs, selectedJobId],
  );
  const types = [...new Set(jobs.map((job) => job.type))];
  const columns = [
    {
      title: t('workflow.jobs.columns.job', undefined, 'Job'), dataIndex: 'type', key: 'type',
      render: (type: string, job: JobStatusInfo) => {
        const identity = presentWorkflowIdentity({ name: type, id: type });
        return (
          <div style={{ minWidth: 0 }}>
            <button
              type="button"
              className={styles.cellTitleButton}
              onClick={(event) => {
                event.stopPropagation();
                setSelectedJobId(job.id);
              }}
            >
              {identity.title}
            </button>
            <div className={styles.cellMonoMuted} title={job.id}>
              {formatShortRunId(job.id)}{identity.sourceBadge ? ` · ${identity.sourceBadge}` : ''}
            </div>
            {job.error && (
              <div className={styles.cellErrorPreview} title={job.error}>
                {job.error}
              </div>
            )}
          </div>
        );
      } },
    {
      title: t('workflow.jobs.columns.status', undefined, 'Status'), dataIndex: 'status', key: 'status', width: 148,
      render: (status: string, job: JobStatusInfo) => (
        <UISpace direction="vertical" className="gap-tight" style={{ minWidth: 0 }}>
          <UIStatusMark tone={statusTone(status)} label={translateStatus(status)} />
          {job.progress !== undefined && status === 'running' && (
            <UITypographyText className="typo-caption text-secondary" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {job.progress}%{job.progressMessage ? ` · ${job.progressMessage}` : ''}
            </UITypographyText>
          )}
        </UISpace>
      ) },
    {
      title: t('workflow.jobs.columns.created', undefined, 'Created'), dataIndex: 'createdAt', key: 'createdAt', width: 136,
      render: (date?: Date | string) => (
        <span className={styles.cellTabular} style={{ whiteSpace: 'nowrap' }} title={date ? new Date(date).toISOString() : undefined}>
          {formatWorkflowDate(formatDate, date)}
        </span>
      ) },
    {
      title: t('workflow.jobs.columns.duration', undefined, 'Duration'), key: 'duration', width: 92,
      render: (_: unknown, job: JobStatusInfo) => (
        <span className={styles.cellTabular} style={{ whiteSpace: 'nowrap' }}>{formatElapsed(job.startedAt, job.finishedAt, locale)}</span>
      ) },
    {
      title: t('workflow.jobs.columns.attempts', undefined, 'Attempts'), key: 'attempts', width: 76,
      render: (_: unknown, job: JobStatusInfo) => (
        <span className={styles.cellTabular} style={{ whiteSpace: 'nowrap' }}>{job.attempt ?? 0} / {job.maxRetries ?? 3}</span>
      ) },
  ];

  const selectedIdentity = selectedJob
    ? presentWorkflowIdentity({ name: selectedJob.type, id: selectedJob.type })
    : null;
  const drawerItems: UIKeyValueItem[] = selectedJob
    ? [
        {
          key: 'id',
          label: t('workflow.jobs.drawer.id', undefined, 'Job ID'),
          value: selectedJob.id,
          mono: true,
          copyText: selectedJob.id,
        },
        {
          key: 'type',
          label: t('workflow.jobs.drawer.type', undefined, 'Type'),
          value: selectedJob.type,
          mono: true,
        },
        {
          key: 'status',
          label: t('workflow.jobs.columns.status', undefined, 'Status'),
          value: <UIStatusMark tone={statusTone(selectedJob.status)} label={translateStatus(selectedJob.status)} />,
        },
        {
          key: 'created',
          label: t('workflow.jobs.columns.created', undefined, 'Created'),
          value: formatWorkflowDate(formatDate, selectedJob.createdAt),
        },
        {
          key: 'duration',
          label: t('workflow.jobs.columns.duration', undefined, 'Duration'),
          value: formatElapsed(selectedJob.startedAt, selectedJob.finishedAt, locale),
        },
        {
          key: 'attempts',
          label: t('workflow.jobs.columns.attempts', undefined, 'Attempts'),
          value: `${selectedJob.attempt ?? 0} / ${selectedJob.maxRetries ?? 3}`,
        },
        {
          key: 'progress',
          label: t('workflow.jobs.drawer.progress', undefined, 'Progress'),
          value: selectedJob.progress !== undefined
            ? `${selectedJob.progress}%${selectedJob.progressMessage ? ` · ${selectedJob.progressMessage}` : ''}`
            : null,
          hidden: selectedJob.progress === undefined,
        },
      ]
    : [];

  return (
    <UIPage>
      <UIPageHeader
        title={t('workflow.jobs.title', undefined, 'Background Jobs')}
        description={t('workflow.jobs.description', undefined, 'Monitor background work for the selected project')}
      />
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
          options={types.map((type) => ({ label: presentWorkflowIdentity({ name: type, id: type }).title, value: type }))} />
        <UISelect aria-label={t('workflow.jobs.perPage', undefined, 'Jobs per page')} style={{ width: 96 }} value={filters.limit || 50}
          onChange={(limit) => setFilters({ ...filters, limit: limit as number })}
          options={[{ label: '25', value: 25 }, { label: '50', value: 50 }, { label: '100', value: 100 }, { label: '200', value: 200 }]} />
      </div>
      {!hasProjects && (
        <UIEmptyState
          description={t('workflow.jobs.descriptionEmpty', undefined, 'Select a project to view background jobs')}
        />
      )}
      {hasProjects && error && (
        <UIAlert
          variant="error"
          message={t('workflow.jobs.loadError', undefined, 'Failed to load background jobs')}
          description={error.message}
          showIcon
          style={jobsData ? { marginBottom: 'var(--spacing-3, 12px)' } : undefined}
          action={
            <UIButton size="small" onClick={() => void refetch()}>
              {t('workflow.actions.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      )}
      {hasProjects && !(error && !jobsData) && (
        <UITable
          dataSource={jobs}
          columns={columns}
          loading={isLoading}
          rowKey="id"
          pagination={false}
          onRow={(job: JobStatusInfo) => ({
            style: { cursor: 'pointer' },
            onClick: () => setSelectedJobId(job.id),
          })}
          mobileCardRender={(job: JobStatusInfo) => {
            const identity = presentWorkflowIdentity({ name: job.type, id: job.type });
            return (
              <div
                className={styles.mobileCard}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelectedJobId(job.id);
                  }
                }}
              >
                <div className={styles.mobileCardHeader}>
                  <span className={styles.mobileCardTitle}>{identity.title}</span>
                  <UIStatusMark tone={statusTone(job.status)} label={translateStatus(job.status)} />
                </div>
                {job.progress !== undefined && job.status === 'running' && (
                  <div className={styles.mobileCardDesc}>
                    {job.progress}%{job.progressMessage ? ` · ${job.progressMessage}` : ''}
                  </div>
                )}
                <div className={styles.mobileCardCode}>
                  {formatShortRunId(job.id)}{identity.sourceBadge ? ` · ${identity.sourceBadge}` : ''}
                </div>
                {job.error && (
                  <div className={styles.mobileCardError}>{job.error}</div>
                )}
                <div className={styles.mobileCardMeta}>
                  <span>{formatWorkflowDate(formatDate, job.createdAt)}</span>
                  <span>· {formatElapsed(job.startedAt, job.finishedAt, locale)}</span>
                  <span>· {job.attempt ?? 0}/{job.maxRetries ?? 3}</span>
                </div>
              </div>
            );
          }}
        />
      )}
      <UIDrawer
        open={selectedJob !== null}
        onClose={() => setSelectedJobId(null)}
        placement="right"
        width={520}
        height="85dvh"
        mobileBottomSheet
        title={selectedJob && selectedIdentity ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <UIText size="sm" weight="semibold">{selectedIdentity.title}</UIText>
            <UIStatusMark tone={statusTone(selectedJob.status)} label={translateStatus(selectedJob.status)} />
          </div>
        ) : undefined}
      >
        {selectedJob && (
          <>
            <UIKeyValueList columns={1} layout="horizontal" items={drawerItems} />
            {selectedJob.error && (
              <div className={styles.jobDrawerError}>
                <UITypographyText className="typo-label text-secondary">
                  {t('workflow.runDetail.stepPanel.errorTab', undefined, 'Error')}
                </UITypographyText>
                <UICodeBlock
                  code={selectedJob.error}
                  copyable
                  wrappable
                  defaultWrap
                  maxHeight={320}
                />
              </div>
            )}
          </>
        )}
      </UIDrawer>
    </UIPage>
  );
}

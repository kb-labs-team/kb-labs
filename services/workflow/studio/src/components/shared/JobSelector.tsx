import { useWorkflowStudioI18n } from '../../i18n/messages';
import { UICard, UIIcon } from '@kb-labs/sdk/studio';
import type { JobRun, WorkflowRun } from '@kb-labs/workflow-contracts';
import { StatusDot } from '../pipeline/shared';
import { formatWorkflowDuration } from './format-duration';
import { deriveEffectiveJobStatus, translateWorkflowStatus } from './workflow-presentation';
import styles from './job-selector.module.css';

export function JobSelector({
  jobs,
  selectedJobId,
  onSelect,
  runStatus = 'running',
  showAllOption = false,
  allLabel,
}: {
  jobs: JobRun[];
  selectedJobId: string;
  onSelect: (jobId: string) => void;
  runStatus?: WorkflowRun['status'];
  showAllOption?: boolean;
  allLabel?: string;
}) {
  const { locale, t } = useWorkflowStudioI18n();
  if (jobs.length < 2) {return null;}
  const allSelected = selectedJobId === '__all__';
  const handleKeyDown = (event: React.KeyboardEvent, jobId: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(jobId);
    }
  };
  return (
    <div className={styles.jobsWrap}>
      <nav className={styles.jobs} aria-label={t('workflow.jobs.selector.ariaLabel', undefined, 'Run jobs')}>
        {showAllOption && (
          <UICard
            size="sm"
            hoverable
            role="button"
            tabIndex={0}
            aria-pressed={allSelected}
            className={`${styles.job} ${allSelected ? styles.jobSelected : ''}`}
            onClick={() => onSelect('__all__')}
            onKeyDown={(event) => handleKeyDown(event, '__all__')}
          >
            <span className={styles.mark} aria-hidden="true">
              <UIIcon name="AppstoreOutlined" style={{ fontSize: 13 }} />
            </span>
            <span className={styles.copy}>
              <span className={styles.name}>{allLabel ?? t('workflow.jobs.selector.allJobs', undefined, 'All jobs')}</span>
              <span className={styles.meta}>{t('workflow.jobs.selector.jobCount', { count: jobs.length }, `${jobs.length} jobs`)}</span>
            </span>
          </UICard>
        )}
        {jobs.map((job) => {
          const selected = job.id === selectedJobId;
          const effectiveStatus = deriveEffectiveJobStatus(job, runStatus);
          const statusLabel = translateWorkflowStatus(effectiveStatus, t);
          const duration = job.durationMs ? formatWorkflowDuration(job.durationMs, locale, { decimals: true }) : null;
          const stepCountText = t('workflow.jobs.selector.stepCount', { count: job.steps.length }, `${job.steps.length} steps`);
          return (
            <UICard
              key={job.id}
              size="sm"
              hoverable
              role="button"
              tabIndex={0}
              aria-pressed={selected}
              aria-label={t('workflow.jobs.selector.jobAria', { name: job.jobName, status: statusLabel, count: job.steps.length }, `${job.jobName}, ${statusLabel}, ${job.steps.length} steps`)}
              className={`${styles.job} ${selected ? styles.jobSelected : ''}`}
              onClick={() => onSelect(job.id)}
              onKeyDown={(event) => handleKeyDown(event, job.id)}
            >
              <span className={styles.mark} aria-hidden="true">
                <StatusDot status={effectiveStatus} />
              </span>
              <span className={styles.copy}>
                <span className={styles.name}>{job.jobName}</span>
                <span className={styles.meta}>{stepCountText} · {statusLabel}{duration ? ` · ${duration}` : ''}</span>
              </span>
            </UICard>
          );
        })}
      </nav>
    </div>
  );
}

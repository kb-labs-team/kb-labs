import { useWorkflowStudioI18n } from '../../i18n/messages';
import { UIButton } from '@kb-labs/sdk/studio'
import type { JobRun } from '@kb-labs/workflow-contracts'
import styles from './job-selector.module.css'

const STATUS_MARK: Record<string, string> = {
  success: '✓', failed: '×', running: '●', waiting_approval: 'Ⅱ', waiting_child: 'Ⅱ',
  skipped: '—', cancelled: '—', queued: '○', interrupted: 'Ⅱ' }

function duration(ms?: number): string | undefined {
  if (ms == null) return undefined
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`
}

export function JobSelector({ jobs, selectedJobId, onSelect }: {
  jobs: JobRun[]
  selectedJobId: string
  onSelect: (jobId: string) => void
}) {
  const { t } = useWorkflowStudioI18n();
  if (jobs.length < 2) return null
  return (
    <nav className={styles.jobs} aria-label={t('workflow.jobs.selector.ariaLabel', undefined, 'Run jobs')}>
      {jobs.map((job) => {
        const selected = job.id === selectedJobId
        const failed = job.status === 'failed'
        const status = job.status.replaceAll('_', ' ')
        const stepCountText = t('workflow.jobs.selector.stepCount', { count: job.steps.length }, `${job.steps.length} steps`)
        return (
          <UIButton
            key={job.id}
            variant={selected ? 'primary' : 'default'}
            className={styles.job}
            aria-pressed={selected}
            aria-label={t('workflow.jobs.selector.jobAria', { name: job.jobName, status, count: job.steps.length }, `${job.jobName}, ${status}, ${job.steps.length} steps`)}
            onClick={() => onSelect(job.id)}
          >
            <span className={`${styles.mark} ${failed ? styles.failedMark : ''}`} aria-hidden="true">{STATUS_MARK[job.status] ?? '○'}</span>
            <span className={styles.copy}>
              <span className={styles.name}>{job.jobName}</span>
              <span className={styles.meta}>{stepCountText} · {status}{duration(job.durationMs) ? ` · ${duration(job.durationMs)}` : ''}</span>
            </span>
          </UIButton>
        )
      })}
    </nav>
  )
}

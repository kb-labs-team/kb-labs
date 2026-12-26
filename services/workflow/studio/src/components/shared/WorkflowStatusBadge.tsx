import { useWorkflowStudioI18n } from '../../i18n/messages';
import { UIBadge } from '@kb-labs/sdk/studio';
import type { WorkflowRun, JobRun, StepRun } from '@kb-labs/workflow-contracts'

type WorkflowLikeStatus = WorkflowRun['status'] | JobRun['status'] | StepRun['status']

const STATUS_VARIANTS: Partial<Record<WorkflowLikeStatus, 'info' | 'success' | 'warning' | 'error'>> = {
  queued: 'info',
  running: 'warning',
  success: 'success',
  failed: 'error',
  cancelled: 'warning',
  skipped: 'info',
  waiting_approval: 'warning',
  // Jobs (not just steps) can now carry this status too — a job parked while
  // its step invokes a nested workflow.
  waiting_child: 'warning',
  interrupted: 'warning' }

const STATUS_LABELS: Partial<Record<WorkflowLikeStatus, string>> = {
  waiting_approval: 'WAITING APPROVAL',
  waiting_child: 'WAITING FOR CHILD' }

const STATUS_LABEL_KEYS: Partial<Record<WorkflowLikeStatus, string>> = {
  queued: 'workflow.status.badge.queued',
  running: 'workflow.status.badge.running',
  success: 'workflow.status.badge.success',
  failed: 'workflow.status.badge.failed',
  cancelled: 'workflow.status.badge.cancelled',
  skipped: 'workflow.status.badge.skipped',
  waiting_approval: 'workflow.status.badge.waiting_approval',
  waiting_child: 'workflow.status.badge.waiting_child',
  interrupted: 'workflow.status.badge.interrupted',
  dlq: 'workflow.status.badge.dlq' }

export function WorkflowStatusBadge({ status }: { status: WorkflowLikeStatus }) {
  const { t } = useWorkflowStudioI18n();
  const variant = (STATUS_VARIANTS as Record<string, 'info' | 'success' | 'warning' | 'error'>)[status] ?? 'info'
  const fallback = STATUS_LABELS[status] ?? status.toUpperCase()
  const key = STATUS_LABEL_KEYS[status]
  const label = key ? t(key, undefined, fallback) : fallback
  return <UIBadge variant={variant}>{label}</UIBadge>
}

/**
 * @module @kb-labs/workflow-contracts/authoring/status-presentation
 *
 * Canonical status presentation metadata for workflow runs, jobs, and steps.
 * Single source of truth owned by `services/workflow` — consumed by both
 * workflow Studio pages and diagnostics surfaces.
 */

import type { JobState, RunState, StepState } from '@kb-labs/workflow-constants'

export type WorkflowLifecycleStatus = RunState | JobState | StepState

export type WorkflowDisplayStatus =
  | WorkflowLifecycleStatus
  | 'pending'
  | 'timed_out'
  | 'waiting_event'

export type WorkflowStatusTone =
  | 'neutral'
  | 'active'
  | 'info'
  | 'warning'
  | 'success'
  | 'error'

export type WorkflowStatusCssVar =
  | '--text-tertiary'
  | '--link'
  | '--info'
  | '--warning'
  | '--success'
  | '--error'

export type WorkflowStatusIcon =
  | 'clock'
  | 'loader'
  | 'pause'
  | 'git-branch'
  | 'radio'
  | 'check'
  | 'x'
  | 'timer-off'
  | 'ban'
  | 'skip-forward'
  | 'alert-triangle'
  | 'inbox'

export interface WorkflowStatusPresentation {
  /** Normalized display status (e.g. `waiting_event` when `waitReason === 'wait-event'`). */
  readonly status: WorkflowDisplayStatus
  readonly tone: WorkflowStatusTone
  /** Semantic CSS custom property name (without `var(...)`). */
  readonly cssVar: WorkflowStatusCssVar
  /** Ready-to-use CSS color value (`var(--token)`). */
  readonly color: `var(${WorkflowStatusCssVar})`
  readonly icon: WorkflowStatusIcon
  readonly labelKey: string
  readonly fallbackLabel: string
  readonly isTerminal: boolean
  readonly isActive: boolean
  readonly isParked: boolean
}

export interface WorkflowStatusMetadata {
  readonly waitReason?: unknown
  readonly [key: string]: unknown
}

const STATUS_PRESENTATION_MAP: Record<WorkflowDisplayStatus, WorkflowStatusPresentation> = {
  queued: {
    status: 'queued',
    tone: 'neutral',
    cssVar: '--text-tertiary',
    color: 'var(--text-tertiary)',
    icon: 'clock',
    labelKey: 'workflow.status.queued',
    fallbackLabel: 'Queued',
    isTerminal: false,
    isActive: false,
    isParked: false,
  },
  pending: {
    status: 'pending',
    tone: 'neutral',
    cssVar: '--text-tertiary',
    color: 'var(--text-tertiary)',
    icon: 'clock',
    labelKey: 'workflow.status.pending',
    fallbackLabel: 'Pending',
    isTerminal: false,
    isActive: false,
    isParked: false,
  },
  running: {
    status: 'running',
    tone: 'active',
    cssVar: '--link',
    color: 'var(--link)',
    icon: 'loader',
    labelKey: 'workflow.status.running',
    fallbackLabel: 'Running',
    isTerminal: false,
    isActive: true,
    isParked: false,
  },
  waiting_approval: {
    status: 'waiting_approval',
    tone: 'warning',
    cssVar: '--warning',
    color: 'var(--warning)',
    icon: 'pause',
    labelKey: 'workflow.status.waitingForApproval',
    fallbackLabel: 'Needs approval',
    isTerminal: false,
    isActive: false,
    isParked: true,
  },
  waiting_child: {
    status: 'waiting_child',
    tone: 'info',
    cssVar: '--info',
    color: 'var(--info)',
    icon: 'git-branch',
    labelKey: 'workflow.status.waitingChild',
    fallbackLabel: 'Waiting for child',
    isTerminal: false,
    isActive: false,
    isParked: true,
  },
  waiting_event: {
    status: 'waiting_event',
    tone: 'info',
    cssVar: '--info',
    color: 'var(--info)',
    icon: 'radio',
    labelKey: 'workflow.status.waitingEvent',
    fallbackLabel: 'Waiting for event',
    isTerminal: false,
    isActive: false,
    isParked: true,
  },
  success: {
    status: 'success',
    tone: 'success',
    cssVar: '--success',
    color: 'var(--success)',
    icon: 'check',
    labelKey: 'workflow.status.done',
    fallbackLabel: 'Done',
    isTerminal: true,
    isActive: false,
    isParked: false,
  },
  failed: {
    status: 'failed',
    tone: 'error',
    cssVar: '--error',
    color: 'var(--error)',
    icon: 'x',
    labelKey: 'workflow.status.failed',
    fallbackLabel: 'Failed',
    isTerminal: true,
    isActive: false,
    isParked: false,
  },
  timed_out: {
    status: 'timed_out',
    tone: 'error',
    cssVar: '--error',
    color: 'var(--error)',
    icon: 'timer-off',
    labelKey: 'workflow.status.timedOut',
    fallbackLabel: 'Timed out',
    isTerminal: true,
    isActive: false,
    isParked: false,
  },
  cancelled: {
    status: 'cancelled',
    tone: 'neutral',
    cssVar: '--text-tertiary',
    color: 'var(--text-tertiary)',
    icon: 'ban',
    labelKey: 'workflow.status.cancelled',
    fallbackLabel: 'Cancelled',
    isTerminal: true,
    isActive: false,
    isParked: false,
  },
  skipped: {
    status: 'skipped',
    tone: 'neutral',
    cssVar: '--text-tertiary',
    color: 'var(--text-tertiary)',
    icon: 'skip-forward',
    labelKey: 'workflow.status.skipped',
    fallbackLabel: 'Skipped',
    isTerminal: true,
    isActive: false,
    isParked: false,
  },
  interrupted: {
    status: 'interrupted',
    tone: 'warning',
    cssVar: '--warning',
    color: 'var(--warning)',
    icon: 'alert-triangle',
    labelKey: 'workflow.status.interrupted',
    fallbackLabel: 'Interrupted',
    isTerminal: false,
    isActive: false,
    isParked: true,
  },
  dlq: {
    status: 'dlq',
    tone: 'error',
    cssVar: '--error',
    color: 'var(--error)',
    icon: 'inbox',
    labelKey: 'workflow.status.dlqSentence',
    fallbackLabel: 'Dead letter',
    isTerminal: true,
    isActive: false,
    isParked: false,
  },
}

function isKnownDisplayStatus(status: string): status is WorkflowDisplayStatus {
  return Object.prototype.hasOwnProperty.call(STATUS_PRESENTATION_MAP, status)
}

export function resolveWorkflowDisplayStatus(
  status: string,
  metadata?: WorkflowStatusMetadata | null,
): WorkflowDisplayStatus {
  if (status === 'waiting_child' && metadata?.waitReason === 'wait-event') {
    return 'waiting_event'
  }
  if (isKnownDisplayStatus(status)) {
    return status
  }
  return 'queued'
}

export function getWorkflowStatusPresentation(
  status: string,
  metadata?: WorkflowStatusMetadata | null,
): WorkflowStatusPresentation {
  if (status === 'waiting_child' && metadata?.waitReason === 'wait-event') {
    return STATUS_PRESENTATION_MAP.waiting_event
  }
  if (isKnownDisplayStatus(status)) {
    return STATUS_PRESENTATION_MAP[status]
  }
  return {
    status: status as WorkflowDisplayStatus,
    tone: 'neutral',
    cssVar: '--text-tertiary',
    color: 'var(--text-tertiary)',
    icon: 'clock',
    labelKey: `workflow.status.${status}`,
    fallbackLabel: status,
    isTerminal: false,
    isActive: false,
    isParked: false,
  }
}

export const WORKFLOW_STATUS_PRESENTATIONS: Readonly<
  Record<WorkflowDisplayStatus, WorkflowStatusPresentation>
> = STATUS_PRESENTATION_MAP

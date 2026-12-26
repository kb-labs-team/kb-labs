import type {
  WorkflowSpec,
  WorkflowRun,
  JobRun,
  StepRun,
  RunTrigger,
  IdempotencyKey,
  ConcurrencyGroup,
} from '@kb-labs/workflow-contracts'
import type { ILogger } from '@kb-labs/core-platform'

/**
 * @deprecated Use ILogger from @kb-labs/core-platform instead.
 * This type alias is kept for backward compatibility.
 */
export type EngineLogger = ILogger

export interface WorkflowLoaderResult {
  spec: WorkflowSpec
  source: string
}

export interface RunContext {
  run: WorkflowRun
  jobs: JobRun[]
  steps: StepRun[]
}

export type ConcurrencyPolicy = 'error' | 'skip' | 'queue' | 'cancel-in-progress'

export interface CreateRunInput {
  /** Trusted tenant scope supplied by the workflow entry point. */
  activityTenantId?: string
  activityParentId?: string
  spec: WorkflowSpec
  trigger: RunTrigger
  idempotencyKey?: IdempotencyKey
  concurrencyGroup?: ConcurrencyGroup
  metadata?: Record<string, unknown>
  env?: Record<string, string>
  /** Resolved workflow input values (user-supplied merged with spec defaults). */
  inputs?: Record<string, unknown>
}

export interface SubmitAutomationInput extends CreateRunInput {
  projectId: string
  subscriptionId: string
  concurrencyPolicy?: ConcurrencyPolicy
  idempotencyKey?: IdempotencyKey
  concurrencyGroup?: ConcurrencyGroup
}

export interface SubmitAutomationResult {
  status: 'admitted' | 'reused' | 'suppressed' | 'queued'
  run?: WorkflowRun
  activeRunId?: string
  cancelledRunId?: string
  reason?: string
}

// Legacy Deps interfaces - kept for backward compatibility
// These are no longer used as components now accept platform adapters directly




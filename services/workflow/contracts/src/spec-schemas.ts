import { z } from 'zod'
import {
  RUN_STATES,
  JOB_STATES,
  STEP_STATES,
  type RunState,
  type JobState,
  type StepState,
} from '@kb-labs/workflow-constants'

type NonEmptyTuple<T> = [T, ...T[]]

const RUN_STATE_VALUES = RUN_STATES as unknown as NonEmptyTuple<RunState>
const JOB_STATE_VALUES = JOB_STATES as unknown as NonEmptyTuple<JobState>
const STEP_STATE_VALUES = STEP_STATES as unknown as NonEmptyTuple<StepState>

export const RunStateSchema = z.enum(RUN_STATE_VALUES)
export const JobStateSchema = z.enum(JOB_STATE_VALUES)
export const StepStateSchema = z.enum(STEP_STATE_VALUES)

export const IdempotencyKeySchema = z.string().min(1).max(256)
export const ConcurrencyGroupSchema = z.string().min(1).max(256)

/**
 * Tenant ID schema
 * Optional for backward compatibility with single-tenant deployments
 */
export const TenantIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .describe('Tenant identifier')
  .optional()

export const RetryModeSchema = z.enum(['exp', 'lin'])
export const RetryFailureKindSchema = z.enum([
  'command',
  'network',
  'timeout',
  'rate_limit',
  'server',
  'infrastructure',
])

export const RetryPolicySchema = z.object({
  max: z.number().int().nonnegative(),
  backoff: RetryModeSchema.default('exp'),
  initialIntervalMs: z.number().int().positive().default(1000),
  maxIntervalMs: z.number().int().positive().optional(),
  on: z.array(RetryFailureKindSchema).min(1).optional(),
})

export const TimeoutSchema = z.number().int().positive().max(1000 * 60 * 60 * 24) // <= 24h

export const ExecutionTargetSchema = z.object({
  environmentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  namespace: z.string().min(1).optional(),
  workdir: z.string().min(1).optional(),
  sourceRef: z.string().min(1).optional(),
})

export const IsolationProfileSchema = z.enum(['strict', 'balanced', 'relaxed'])

// ─── Presentation layer schemas ──────────────────────────────────────────────
// These fields are consumed by any client (Studio, CLI, API) to provide
// human-readable context about workflow structure and step behavior.

/** Workflow phase definition — semantic grouping of steps */
export const PhaseSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
})

/** Live progress binding — resolves a value from step outputs for display */
export const StepProgressSchema = z.object({
  source: z.string().min(1),
  format: z.string().min(1),
})

/** Step artifact declaration — what a step produces for review/display */
export const StepArtifactSchema = z.object({
  type: z.enum(['markdown', 'issues', 'table', 'diff', 'log', 'json', 'link', 'gallery']),
  source: z.string().min(1),
  label: z.string().min(1),
  digest: z.string().optional(),
  showInSummary: z.boolean().optional(),
})

/** Approval review item — references an artifact from a previous step */
export const ApprovalReviewItemSchema = z.object({
  artifact: z.string().min(1),
  editable: z.boolean().optional(),
  decisions: z.boolean().optional(),
})

/** Input schema for `builtin:wait-event` step (`spec.with`, ADR-0069). */
export const WaitEventStepInputSchema = z.object({
  event: z.string().min(1),
  match: z.record(z.string(), z.unknown()).optional(),
  correlationKey: z.string().min(1),
  timeoutMs: z.number().int().positive(),
  lookbackMs: z.number().int().nonnegative().optional(),
  onTimeout: z.enum(['fail', 'continue']).default('fail'),
})

export type WaitEventStepInput = z.infer<typeof WaitEventStepInputSchema>

// ─── Step spec ───────────────────────────────────────────────────────────────

export const StepSpecSchema = z
  .object({
    name: z.string().min(1),
    uses: z
      .union([
        z.literal('builtin:shell'),
        z.literal('builtin:approval'),
        z.literal('builtin:gate'),
        z.literal('builtin:workspace-patch'),
        z.literal('builtin:wait-event'),
        // CLI command form — the resolver matches the part after `command:`
        // verbatim against a manifest command path (e.g. `review run`,
        // `agent trace stats show`), which contains spaces. Allow them here.
        z.string().regex(/^command:[a-zA-Z0-9@/_:+#. -]+$/),
        z.string().regex(/^(plugin:|workflow:)?[a-zA-Z0-9@/_:+#.-]+$/),
      ])
      .optional(),
    /** Shell command shorthand — equivalent to uses: builtin:shell with: { command: ... } */
    run: z.string().optional(),
    id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/).optional(),
    if: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    secrets: z.array(z.string().min(1)).optional(),
    timeoutMs: TimeoutSchema.optional(),
    retry: z.union([z.literal(false), RetryPolicySchema]).optional(),
    continueOnError: z.boolean().optional(),
    // Presentation layer
    summary: z.string().optional(),
    phase: z.string().optional(),
    progress: StepProgressSchema.optional(),
    artifacts: z.record(z.string().min(1), StepArtifactSchema).optional(),
  })
  .transform((step) => {
    // Normalize `run: cmd` → `uses: builtin:shell, with: { command: cmd }`
    if (step.run && !step.uses) {
      const { run, with: withField, ...rest } = step
      return {
        ...rest,
        uses: 'builtin:shell' as const,
        with: { ...withField, command: run },
      }
    }
    return step
  })

export const JobConcurrencySchema = z.object({
  group: ConcurrencyGroupSchema,
  cancelInProgress: z.boolean().optional(),
})

export const ArtifactMergeStrategySchema = z.enum(['append', 'overwrite', 'json-merge'])

export const ArtifactMergeSourceSchema = z.object({
  runId: z.string().min(1),
  jobId: z.string().min(1).optional(),
})

export const ArtifactMergeConfigSchema = z.object({
  strategy: ArtifactMergeStrategySchema,
  from: z.array(ArtifactMergeSourceSchema).min(1),
})

export const JobArtifactsSchema = z
  .object({
    produce: z.array(z.string().min(1)).optional(),
    consume: z.array(z.string().min(1)).optional(),
    merge: ArtifactMergeConfigSchema.optional(),
  })
  .optional()

export const JobHooksSchema = z
  .object({
    pre: z.array(StepSpecSchema).optional(),
    post: z.array(StepSpecSchema).optional(),
    onFailure: z.array(StepSpecSchema).optional(),
    onSuccess: z.array(StepSpecSchema).optional(),
  })
  .optional()

export const JobOutputDeclarationSchema = z.object({ source: z.string() }).or(z.string())

export const JobSpecSchema = z.object({
  runsOn: z.enum(['local', 'sandbox']),
  target: ExecutionTargetSchema.optional(),
  isolation: IsolationProfileSchema.optional(),
  concurrency: JobConcurrencySchema.optional(),
  steps: z.array(StepSpecSchema).min(1),
  outputs: z.record(z.string(), JobOutputDeclarationSchema).optional(),
  artifacts: JobArtifactsSchema,
  hooks: JobHooksSchema,
  if: z.string().optional(),
  timeoutMs: TimeoutSchema.optional(),
  retries: RetryPolicySchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  secrets: z.array(z.string().min(1)).optional(),
  needs: z.array(z.string().min(1)).optional(),
  priority: z.enum(['high', 'normal', 'low']).optional(),
})

export const WorkflowTriggerSchema = z
  .object({
    manual: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => value.manual !== undefined,
    {
      message: 'At least one trigger must be defined',
      path: ['manual'],
    },
  )

export const WorkflowInputFieldSchema = z.object({
  type: z.enum(['string', 'number', 'boolean']),
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
})

export type WorkflowInputField = z.infer<typeof WorkflowInputFieldSchema>

/** A stable workflow-level output exported to a parent invocation. */
export const WorkflowOutputFieldSchema = z.object({
  source: z.string().min(1),
  description: z.string().optional(),
})

export const WorkflowSpecSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    description: z.string().optional(),
    target: ExecutionTargetSchema.optional(),
    isolation: IsolationProfileSchema.optional(),
    on: WorkflowTriggerSchema,
    inputs: z.record(z.string(), WorkflowInputFieldSchema).optional(),
    outputs: z.record(z.string().min(1), WorkflowOutputFieldSchema).optional(),
    env: z.record(z.string(), z.string()).optional(),
    secrets: z.array(z.string().min(1)).optional(),
    jobs: z.record(z.string().min(1), JobSpecSchema),
    // Presentation layer
    phases: z.record(z.string().min(1), PhaseSchema).optional(),
  })
  .refine(
    (value) =>
      Object.keys(value.jobs).length > 0 &&
      Object.keys(value.jobs).every((key) => key.trim().length > 0),
    {
      message: 'At least one job must be defined with a non-empty id',
      path: ['jobs'],
    },
  )

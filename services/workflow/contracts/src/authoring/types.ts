/**
 * @module @kb-labs/workflow-contracts/authoring/types
 * Three-layer authoring contracts for Visual Workflow Studio (ADR-0072).
 */

import { z } from 'zod'
import type { IsolationProfile, WorkflowSpec } from '../types'

// ─── Layer 1: SourceDocument ──────────────────────────────────────────────────

export interface SourceSyntaxError {
  message: string
  line?: number
  column?: number
  offset?: number
  endOffset?: number
}

export type UnsupportedYamlConstructKind =
  | 'anchor'
  | 'alias'
  | 'merge_key'
  | 'custom_tag'

export interface UnsupportedYamlConstruct {
  kind: UnsupportedYamlConstructKind
  message: string
  line?: number
  column?: number
  offset?: number
  endOffset?: number
  path?: string
}

/**
 * Lossless raw YAML document representation.
 * Only targeted CST/AST patches mutate this layer (ADR-0072 P0.4).
 */
export interface SourceDocument {
  raw: string
  sha256: string
  filePath?: string
  revision?: string
  syntaxErrors: SourceSyntaxError[]
  unsupportedConstructs: UnsupportedYamlConstruct[]
  updatedAt?: string
}

// ─── Layer 2: SemanticModel ───────────────────────────────────────────────────

export const CANONICAL_EXPRESSION_NAMESPACES = [
  'trigger.data',
  'inputs',
  'context',
  'steps',
  'jobs',
  'env',
  'secrets',
] as const

export type CanonicalExpressionNamespace = (typeof CANONICAL_EXPRESSION_NAMESPACES)[number]

export type TriggerActivationStatus =
  | 'active'
  | 'inactive'
  | 'manual_only'
  | 'paused'

export interface DerivedPermissionsSummary {
  secrets: string[]
  plugins: string[]
  commands: string[]
  subWorkflows: string[]
  usesShell: boolean
  usesWorkspacePatch: boolean
  usesApproval: boolean
  usesWaitEvent: boolean
  isolationProfiles: IsolationProfile[]
}

/**
 * Validated semantic representation derived from SourceDocument.
 */
export interface SemanticModel {
  spec: WorkflowSpec
  canonicalNamespaces: readonly CanonicalExpressionNamespace[]
  permissions: DerivedPermissionsSummary
  triggerStatus: TriggerActivationStatus
  hasActiveTriggers: boolean
  manualEnabled: boolean
  externalTriggerCount?: number
  sourceHash?: string
}

// ─── Layer 3: GraphProjection & Stable Logical Identity ──────────────────────

export const GRAPH_LAYOUT_ALGORITHM = 'dag-v1' as const
export type GraphLayoutAlgorithm = typeof GRAPH_LAYOUT_ALGORITHM

export type GraphNodeKind = 'workflow' | 'job' | 'step' | 'hook'

export type GraphEdgeKind =
  | 'control'
  | 'needs'
  | 'data'
  | 'artifact'
  | 'gate_restart'
  | 'gate_skip'

export interface GraphPosition {
  x: number
  y: number
}

export interface GraphDimensions {
  width: number
  height: number
}

export const ANONYMOUS_STEP_KEY_PREFIX = 'anon:' as const

/**
 * Builds a stable logical node ID for a workflow root node.
 * Independent of run IDs, array indexes, and job count.
 */
export function makeWorkflowNodeId(workflowKey: string): string {
  return `workflow:${workflowKey}`
}

/**
 * Builds a stable logical node ID for a job container node.
 * Independent of run IDs, array indexes, and job count.
 */
export function makeJobNodeId(jobKey: string): string {
  return `job:${jobKey}`
}

/**
 * Builds a stable logical node ID for a step node inside a job.
 * Preserves identity across single-to-multi-job transitions and re-indexing.
 */
export function makeStepNodeId(jobKey: string, stepKey: string): string {
  return `step:${jobKey}:${stepKey}`
}

/**
 * Marks an editor-local key assigned to a legacy anonymous step lacking `spec.id`.
 * Never persisted into YAML; replaced once the user assigns an explicit semantic ID.
 */
export function makeAnonymousStepKey(editorLocalKey: string): string {
  return editorLocalKey.startsWith(ANONYMOUS_STEP_KEY_PREFIX)
    ? editorLocalKey
    : `${ANONYMOUS_STEP_KEY_PREFIX}${editorLocalKey}`
}

export function isAnonymousStepKey(stepKey: string): boolean {
  return stepKey.startsWith(ANONYMOUS_STEP_KEY_PREFIX)
}

export function isAnonymousStepNodeId(nodeId: string): boolean {
  const firstSep = nodeId.indexOf(':')
  if (firstSep === -1 || nodeId.slice(0, firstSep) !== 'step') {
    return false
  }
  const secondSep = nodeId.indexOf(':', firstSep + 1)
  if (secondSep === -1) {
    return false
  }
  return isAnonymousStepKey(nodeId.slice(secondSep + 1))
}

export interface GraphNode {
  id: string
  kind: GraphNodeKind
  label: string
  parentId?: string
  jobKey?: string
  stepKey?: string
  /** True when the step has no persisted `spec.id` and uses an editor-local marker. */
  isAnonymousStep?: boolean
  anonymousKey?: string
  position: GraphPosition
  dimensions: GraphDimensions
  collapsed?: boolean
  selected?: boolean
  stale?: boolean
  metadata?: Record<string, unknown>
}

export interface GraphEdge {
  id: string
  kind: GraphEdgeKind
  source: string
  target: string
  label?: string
  animated?: boolean
  metadata?: Record<string, unknown>
}

// ─── Static Graph Validation Issues ──────────────────────────────────────────

export type GraphValidationSeverity = 'error' | 'warning'

export type GraphValidationIssueCode =
  | 'DAG_CYCLE'
  | 'DAG_MISSING_DEPENDENCY'
  | 'DUPLICATE_STEP_ID'
  | 'UNDECLARED_CROSS_JOB_STEP_REF'
  | 'INVALID_STEP_ORDER_REF'
  | 'UNDECLARED_JOB_DEPENDENCY'
  | 'UNDECLARED_JOB_OUTPUT'
  | 'WAIT_EVENT_MISSING_CORRELATION_KEY'
  | 'GATE_INVALID_ROUTE'

export interface GraphValidationIssue {
  code: GraphValidationIssueCode
  severity: GraphValidationSeverity
  message: string
  nodeId?: string
  edgeId?: string
  jobKey?: string
  stepKey?: string
  fieldPath?: string
  relatedIds?: string[]
}

export interface GraphProjection {
  algorithm: GraphLayoutAlgorithm
  workflowId: string
  nodes: GraphNode[]
  edges: GraphEdge[]
  stale: boolean
  readOnly: boolean
  diagnostics: GraphValidationIssue[]
}

// ─── Durable Staged Save Plan (ADR-0072 P0.3) ───────────────────────────────

export const SavePlanStatusSchema = z.enum([
  'draft',
  'validated',
  'staged',
  'verifying',
  'activating',
  'committed',
  'rolled_back',
  'failed',
  'conflict',
])
export type SavePlanStatus = z.infer<typeof SavePlanStatusSchema>

export const StagedSaveStepKindSchema = z.enum([
  'yaml',
  'git',
  'cron',
  'subscription',
  'grant',
  'revision_verify',
  'activate',
])
export type StagedSaveStepKind = z.infer<typeof StagedSaveStepKindSchema>

export const StagedSaveStepStatusSchema = z.enum([
  'pending',
  'in_progress',
  'pending_activation',
  'succeeded',
  'failed',
  'skipped',
  'rolled_back',
  'conflict',
])
export type StagedSaveStepStatus = z.infer<typeof StagedSaveStepStatusSchema>

export const StagedSaveStepSchema = z.object({
  id: z.string().min(1),
  kind: StagedSaveStepKindSchema,
  entityId: z.string().min(1),
  status: StagedSaveStepStatusSchema,
  expectedRevision: z.string().min(1).optional(),
  appliedRevision: z.string().min(1).optional(),
  errorMessage: z.string().optional(),
  updatedAt: z.string().datetime().optional(),
})
export type StagedSaveStep = z.infer<typeof StagedSaveStepSchema>

export const StagedSavePlanSchema = z.object({
  planId: z.string().min(1),
  projectId: z.string().min(1),
  workflowKey: z.string().min(1),
  baseDocumentHash: z.string().min(1),
  targetDocumentHash: z.string().min(1),
  status: SavePlanStatusSchema,
  steps: z.array(StagedSaveStepSchema).min(1),
  trustedRevision: z.string().min(1).optional(),
  activeGrantId: z.string().min(1).optional(),
  activeSubscriptionIds: z.array(z.string().min(1)).optional(),
  forceOverwrite: z.boolean().optional(),
  displacedDocumentHash: z.string().min(1).optional(),
  conflictReason: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type StagedSavePlan = z.infer<typeof StagedSavePlanSchema>

// ─── Sanitized Pin Data Sample Contract (ADR-0072 §3.1) ─────────────────────

export const PinDataTtlSchema = z.enum(['session', '24h', '7d'])
export type PinDataTtl = z.infer<typeof PinDataTtlSchema>

export const PinDataScopeSchema = z.enum(['private', 'project'])
export type PinDataScope = z.infer<typeof PinDataScopeSchema>

export const RedactedSentinelKindSchema = z.enum(['secret', 'pii'])
export type RedactedSentinelKind = z.infer<typeof RedactedSentinelKindSchema>

export const RedactedSentinelValueSchema = z.enum([
  '[REDACTED · secret]',
  '[REDACTED · pii]',
])

export const RedactedSentinelSchema = z.object({
  __redacted: z.literal(true),
  sentinel: RedactedSentinelValueSchema,
  kind: RedactedSentinelKindSchema,
  originalType: z.enum(['string', 'number', 'boolean', 'object', 'array', 'null']),
})
export type RedactedSentinel = z.infer<typeof RedactedSentinelSchema>

export const PinDataSourceKindSchema = z.enum(['delivery', 'step_output', 'fixture'])
export type PinDataSourceKind = z.infer<typeof PinDataSourceKindSchema>

export const SanitizedPinSampleSchema = z.object({
  sampleId: z.string().min(1),
  tenantId: z.string().min(1),
  projectId: z.string().min(1),
  ownerId: z.string().min(1),
  sourceKind: PinDataSourceKindSchema,
  sourceId: z.string().min(1),
  scope: PinDataScopeSchema.default('private'),
  ttl: PinDataTtlSchema.default('session'),
  payload: z.record(z.string(), z.unknown()),
  redactedFieldCount: z.number().int().nonnegative().default(0),
  truncated: z.boolean().default(false),
  truncationReason: z.string().optional(),
  byteLength: z.number().int().nonnegative(),
  maxDepth: z.number().int().nonnegative(),
  contractFingerprint: z.string().min(1).optional(),
  isFixture: z.boolean().default(false),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().optional(),
})
export type SanitizedPinSample = z.infer<typeof SanitizedPinSampleSchema>

// ─── AI Graph Patch Proposal (ADR-0072 §3.3) ─────────────────────────────────

export const ProposalDigestSchema = z.string().min(1)
export type ProposalDigest = z.infer<typeof ProposalDigestSchema>

export const AiGraphPatchOpKindSchema = z.enum([
  'add_job',
  'update_job',
  'remove_job',
  'add_step',
  'update_step',
  'remove_step',
  'move_step',
  'add_edge',
  'remove_edge',
  'update_trigger',
  'update_workflow_meta',
])
export type AiGraphPatchOpKind = z.infer<typeof AiGraphPatchOpKindSchema>

export const AiGraphPatchOpSchema = z.object({
  opId: z.string().min(1),
  kind: AiGraphPatchOpKindSchema,
  targetNodeId: z.string().min(1),
  dependsOnOpIds: z.array(z.string().min(1)).default([]),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  summary: z.string().min(1),
})
export type AiGraphPatchOp = z.infer<typeof AiGraphPatchOpSchema>

export const AiGraphPatchProposalStatusSchema = z.enum([
  'pending',
  'accepted',
  'rejected',
  'applied',
  'stale',
  'conflict',
])
export type AiGraphPatchProposalStatus = z.infer<typeof AiGraphPatchProposalStatusSchema>

export const AiGraphPatchProposalSchema = z.object({
  proposalId: z.string().min(1),
  projectId: z.string().min(1),
  workflowKey: z.string().min(1),
  sourceRevision: z.string().min(1),
  baseDocumentHash: z.string().min(1),
  proposalDigest: ProposalDigestSchema,
  status: AiGraphPatchProposalStatusSchema,
  operations: z.array(AiGraphPatchOpSchema).min(1),
  acceptedOpIds: z.array(z.string().min(1)).default([]),
  rejectedOpIds: z.array(z.string().min(1)).default([]),
  permissionDiffSummary: z.object({
    addedSecrets: z.array(z.string()).default([]),
    removedSecrets: z.array(z.string()).default([]),
    addedCapabilities: z.array(z.string()).default([]),
    removedCapabilities: z.array(z.string()).default([]),
    expandsPermissions: z.boolean().default(false),
  }).optional(),
  approvedBy: z.string().min(1).optional(),
  approvedAt: z.string().datetime().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type AiGraphPatchProposal = z.infer<typeof AiGraphPatchProposalSchema>

// ─── Rerun & Checkpoint Compatibility (ADR-0072 P0.5) ────────────────────────

export const RerunModeSchema = z.enum([
  'replay_original',
  'run_again',
  'rerun_from_here',
])
export type RerunMode = z.infer<typeof RerunModeSchema>

export const RerunCompatibilityResultSchema = z.object({
  mode: RerunModeSchema,
  compatible: z.boolean(),
  targetJobId: z.string().min(1).optional(),
  targetStepId: z.string().min(1).optional(),
  reusableJobIds: z.array(z.string().min(1)),
  invalidatedJobIds: z.array(z.string().min(1)),
  reusableStepIds: z.array(z.string().min(1)),
  invalidatedStepIds: z.array(z.string().min(1)),
  reasons: z.array(z.string()),
  checkedChecks: z.object({
    upstreamDependencies: z.boolean(),
    inputsMatch: z.boolean(),
    pluginVersionsMatch: z.boolean(),
    artifactIntegrityMatch: z.boolean(),
    executionScopeMatch: z.boolean(),
    authorizationValid: z.boolean(),
  }),
})
export type RerunCompatibilityResult = z.infer<typeof RerunCompatibilityResultSchema>

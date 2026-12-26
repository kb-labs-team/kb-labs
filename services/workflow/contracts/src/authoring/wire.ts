/**
 * @module @kb-labs/workflow-contracts/authoring/wire
 *
 * Single canonical wire contract (routes, request/response Zod schemas,
 * source patch union, and inferred TS types) for Visual Workflow Studio
 * authoring endpoints (ADR-0072).
 */

import { z } from 'zod'
import {
  AiGraphPatchOpSchema,
  PinDataScopeSchema,
  PinDataSourceKindSchema,
  PinDataTtlSchema,
  RerunModeSchema,
  StagedSavePlanSchema,
} from './types'

// ─── Authoring Route Constants ────────────────────────────────────────────────

export const AUTHORING_ROUTES = {
  /** GET /workflows/authoring/list */
  LIST: '/workflows/authoring/list',
  /** GET /workflows/:id/source */
  SOURCE: '/workflows/:id/source',
  /** POST /workflows/:id/patch-preview */
  PATCH_PREVIEW: '/workflows/:id/patch-preview',
  /** POST /workflows/:id/save-plan */
  SAVE_PLAN: '/workflows/:id/save-plan',
  /** POST /workflows/:id/dry-run */
  DRY_RUN: '/workflows/:id/dry-run',
  /** POST /workflows/:id/test-step */
  TEST_STEP: '/workflows/:id/test-step',
  /** GET /workflows/:id/pins */
  PINS: '/workflows/:id/pins',
  /** GET / PUT / DELETE /workflows/:id/pins/:nodeKey */
  PIN_DETAIL: '/workflows/:id/pins/:nodeKey',
  /** GET / POST /workflows/:id/ai-proposals */
  AI_PROPOSALS: '/workflows/:id/ai-proposals',
  /** POST /workflows/:id/ai-proposals/:proposalId/review */
  AI_PROPOSAL_REVIEW: '/workflows/:id/ai-proposals/:proposalId/review',
  /** POST /workflows/:id/ai-proposals/:proposalId/approve */
  AI_PROPOSAL_APPROVE: '/workflows/:id/ai-proposals/:proposalId/approve',
  /** POST /workflows/:id/rerun-compatibility */
  RERUN_COMPATIBILITY: '/workflows/:id/rerun-compatibility',
  /** POST /workflows/:id/publish-preview */
  PUBLISH_PREVIEW: '/workflows/:id/publish-preview',
} as const

// ─── Canonical Source Patch Union ─────────────────────────────────────────────

export const SourcePathSegmentSchema = z.union([z.string(), z.number().int().nonnegative()])
export type SourcePathSegment = z.infer<typeof SourcePathSegmentSchema>

export const WorkflowSourcePatchSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('set_scalar'),
    path: z.array(SourcePathSegmentSchema).readonly(),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  }),
  z.object({
    op: z.literal('delete_key'),
    path: z.array(SourcePathSegmentSchema).readonly(),
  }),
  z.object({
    op: z.literal('set_on_manual'),
    enabled: z.boolean(),
  }),
  z.object({
    op: z.literal('upsert_step'),
    jobId: z.string().min(1),
    step: z.record(z.string(), z.unknown()),
    index: z.number().int().nonnegative().optional(),
  }),
  z.object({
    op: z.literal('remove_step'),
    jobId: z.string().min(1),
    stepIndex: z.number().int().nonnegative(),
  }),
  z.object({
    op: z.literal('reorder_step'),
    jobId: z.string().min(1),
    fromIndex: z.number().int().nonnegative(),
    toIndex: z.number().int().nonnegative(),
  }),
  z.object({
    op: z.literal('set_job_needs'),
    jobId: z.string().min(1),
    needs: z.array(z.string()).readonly(),
  }),
  z.object({
    op: z.literal('set_job_outputs'),
    jobId: z.string().min(1),
    outputs: z.record(
      z.string(),
      z.union([z.string(), z.object({ source: z.string() })]),
    ),
  }),
  z.object({
    op: z.literal('add_job'),
    jobId: z.string().min(1),
    job: z.record(z.string(), z.unknown()),
  }),
  z.object({
    op: z.literal('remove_job'),
    jobId: z.string().min(1),
  }),
])

export type WorkflowSourcePatch =
  | {
      op: 'set_scalar'
      path: readonly SourcePathSegment[]
      value: string | number | boolean | null
    }
  | {
      op: 'delete_key'
      path: readonly SourcePathSegment[]
    }
  | {
      op: 'set_on_manual'
      enabled: boolean
    }
  | {
      op: 'upsert_step'
      jobId: string
      step: Record<string, unknown>
      index?: number
    }
  | {
      op: 'remove_step'
      jobId: string
      stepIndex: number
    }
  | {
      op: 'reorder_step'
      jobId: string
      fromIndex: number
      toIndex: number
    }
  | {
      op: 'set_job_needs'
      jobId: string
      needs: readonly string[]
    }
  | {
      op: 'set_job_outputs'
      jobId: string
      outputs: Record<string, string | { source: string }>
    }
  | {
      op: 'add_job'
      jobId: string
      job: Record<string, unknown>
    }
  | {
      op: 'remove_job'
      jobId: string
    }

// ─── Shared Wire Primitives ───────────────────────────────────────────────────

export const WireIsolationProfileSchema = z.enum(['strict', 'balanced', 'relaxed'])

export const DerivedPermissionsSummarySchema = z.object({
  secrets: z.array(z.string()),
  plugins: z.array(z.string()),
  commands: z.array(z.string()),
  subWorkflows: z.array(z.string()),
  usesShell: z.boolean(),
  usesWorkspacePatch: z.boolean(),
  usesApproval: z.boolean(),
  usesWaitEvent: z.boolean(),
  isolationProfiles: z.array(WireIsolationProfileSchema),
})

export const WireSourceRangeSchema = z.object({
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  startCol: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endCol: z.number().int().positive(),
})

export const WireYamlSyntaxErrorSchema = z.object({
  message: z.string(),
  code: z.string(),
  range: WireSourceRangeSchema,
})

export const WireUnsupportedYamlConstructSchema = z.object({
  kind: z.enum(['anchor', 'alias', 'merge_key', 'custom_tag']),
  path: z.array(SourcePathSegmentSchema),
  range: WireSourceRangeSchema,
  detail: z.string(),
})

export const WireValidationIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  message: z.string(),
  nodeId: z.string().optional(),
  edgeId: z.string().optional(),
  jobKey: z.string().optional(),
  stepKey: z.string().optional(),
  fieldPath: z.string().optional(),
  relatedIds: z.array(z.string()).optional(),
})

export const WireTextRangeEditSchema = z.object({
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  replacement: z.string(),
})

// ─── GET /workflows/authoring/list ────────────────────────────────────────────

export const AuthoringWorkflowSummarySchema = z.object({
  workflowId: z.string().min(1),
  fileName: z.string().min(1),
  filePath: z.string().min(1),
  name: z.string(),
  version: z.string().optional(),
  description: z.string().optional(),
  documentHash: z.string().min(1),
  parseStatus: z.enum(['valid', 'invalid']),
  syntaxErrorCount: z.number().int().nonnegative(),
  unsupportedConstructCount: z.number().int().nonnegative(),
  validationErrorCount: z.number().int().nonnegative(),
  jobCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  manualEnabled: z.boolean(),
  derivedPermissions: DerivedPermissionsSummarySchema,
  updatedAt: z.string().datetime(),
})
export type AuthoringWorkflowSummaryWire = z.infer<typeof AuthoringWorkflowSummarySchema>

export const WorkflowAuthoringListResponseSchema = z.object({
  ok: z.literal(true),
  workflows: z.array(AuthoringWorkflowSummarySchema),
})
export type WorkflowAuthoringListResponse = z.infer<typeof WorkflowAuthoringListResponseSchema>

// ─── GET /workflows/:id/source ────────────────────────────────────────────────

export const WorkflowSourceResponseSchema = z.object({
  ok: z.literal(true),
  workflowId: z.string().min(1),
  filePath: z.string().min(1),
  rawYaml: z.string(),
  documentHash: z.string().min(1),
  parseStatus: z.enum(['valid', 'invalid']),
  syntaxErrors: z.array(WireYamlSyntaxErrorSchema),
  unsupportedConstructs: z.array(WireUnsupportedYamlConstructSchema),
  validationIssues: z.array(WireValidationIssueSchema),
  graphProjection: z.record(z.string(), z.unknown()).nullable(),
  derivedPermissions: DerivedPermissionsSummarySchema,
})
export type WorkflowSourceResponse = z.infer<typeof WorkflowSourceResponseSchema>

// ─── POST /workflows/:id/patch-preview ────────────────────────────────────────

export const PatchPreviewRequestSchema = z.object({
  baseDocumentHash: z.string().optional(),
  rawYaml: z.string().optional(),
  patches: z.array(WorkflowSourcePatchSchema).optional(),
})
export type PatchPreviewRequest = z.infer<typeof PatchPreviewRequestSchema>

export const PatchPreviewResponseSchema = z.object({
  ok: z.literal(true),
  rawYaml: z.string(),
  documentHash: z.string().min(1),
  changed: z.boolean(),
  changedRanges: z.array(WireTextRangeEditSchema),
  parseStatus: z.enum(['valid', 'invalid']),
  syntaxErrors: z.array(WireYamlSyntaxErrorSchema),
  unsupportedConstructs: z.array(WireUnsupportedYamlConstructSchema),
  validationIssues: z.array(WireValidationIssueSchema),
  graphProjection: z.record(z.string(), z.unknown()).nullable(),
  derivedPermissions: DerivedPermissionsSummarySchema,
})
export type PatchPreviewResponse = z.infer<typeof PatchPreviewResponseSchema>

// ─── POST /workflows/:id/save-plan ────────────────────────────────────────────

export const SavePlanRequestSchema = z.object({
  baseDocumentHash: z.string().optional(),
  rawYaml: z.string().optional(),
  patches: z.array(WorkflowSourcePatchSchema).optional(),
  createNew: z.boolean().optional(),
  forceOverwrite: z.boolean().optional(),
  retryPlanId: z.string().min(1).optional(),
})
export type SavePlanRequest = z.infer<typeof SavePlanRequestSchema>

export const SavePlanResponseSchema = z.object({
  ok: z.literal(true),
  changed: z.boolean(),
  documentHash: z.string().min(1),
  plan: StagedSavePlanSchema,
  derivedPermissions: DerivedPermissionsSummarySchema,
  graphProjection: z.record(z.string(), z.unknown()).nullable(),
})
export type SavePlanResponse = z.infer<typeof SavePlanResponseSchema>

// ─── POST /workflows/:id/dry-run ──────────────────────────────────────────────

export const DryRunConditionResultSchema = z.enum([
  'true',
  'false',
  'unknown',
  'skipped_by_job',
])
export const DryRunBranchOutcomeSchema = z.enum(['run', 'skipped', 'unknown'])
export const DryRunStepClassificationSchema = z.enum([
  'pure',
  'simulated',
  'sandbox_required',
  'synthetic_decision',
])
export const DryRunStepStatusSchema = z.enum([
  'unknown',
  'skipped',
  'pure',
  'simulated',
  'sandbox_required',
  'synthetic_decision',
])

export const DryRunStepResultSchema = z.object({
  nodeId: z.string(),
  jobKey: z.string(),
  stepKey: z.string(),
  index: z.number().int().nonnegative(),
  name: z.string(),
  uses: z.string().optional(),
  conditionResult: DryRunConditionResultSchema,
  outcome: DryRunBranchOutcomeSchema,
  classification: DryRunStepClassificationSchema,
  status: DryRunStepStatusSchema,
  reason: z.string().optional(),
  unresolvedInputs: z.array(z.string()),
})

export const DryRunJobResultSchema = z.object({
  jobId: z.string(),
  nodeId: z.string(),
  needs: z.array(z.string()),
  runsOn: z.string(),
  conditionResult: z.enum(['true', 'false', 'unknown']),
  status: DryRunBranchOutcomeSchema,
  reason: z.string().optional(),
  steps: z.array(DryRunStepResultSchema),
})

export const DryRunRequestSchema = z.object({
  rawYaml: z.string().optional(),
  triggerData: z.record(z.string(), z.unknown()).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
})
export type DryRunRequest = z.infer<typeof DryRunRequestSchema>

export const DryRunResponseSchema = z.object({
  ok: z.literal(true),
  workflowId: z.string().min(1),
  documentHash: z.string().min(1),
  persistedRuns: z.literal(0),
  sideEffectsExecuted: z.literal(0),
  validationIssues: z.array(WireValidationIssueSchema),
  derivedPermissions: DerivedPermissionsSummarySchema,
  jobs: z.array(DryRunJobResultSchema),
  steps: z.array(DryRunStepResultSchema),
  summary: z.object({
    totalJobs: z.number().int().nonnegative(),
    totalSteps: z.number().int().nonnegative(),
    unknownSteps: z.number().int().nonnegative(),
    skippedSteps: z.number().int().nonnegative(),
    simulatedSteps: z.number().int().nonnegative(),
    sandboxRequiredSteps: z.number().int().nonnegative(),
  }),
})
export type DryRunResponse = z.infer<typeof DryRunResponseSchema>

// ─── POST /workflows/:id/test-step ────────────────────────────────────────────

export const TestStepRequestSchema = z
  .object({
    rawYaml: z.string().optional(),
    jobKey: z.string().min(1),
    stepIndex: z.number().int().nonnegative().optional(),
    stepKey: z.string().min(1).optional(),
    nodeId: z.string().optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    triggerData: z.record(z.string(), z.unknown()).optional(),
    pinnedUpstreamOutputs: z.record(z.string(), z.unknown()).optional(),
    pinnedPayload: z.record(z.string(), z.unknown()).optional(),
    syntheticDecision: z.unknown().optional(),
  })
  .refine(
    (value) => value.stepIndex !== undefined || value.stepKey !== undefined,
    { message: 'Either stepIndex or stepKey must be provided.' },
  )
export type TestStepRequest = z.infer<typeof TestStepRequestSchema>

export const TestStepResponseSchema = z.object({
  ok: z.literal(true),
  workflowId: z.string().min(1),
  jobKey: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  stepKey: z.string().min(1),
  nodeId: z.string().min(1),
  uses: z.string().optional(),
  status: DryRunStepClassificationSchema,
  containment: DryRunStepClassificationSchema,
  executed: z.boolean(),
  sandboxAttested: z.boolean().optional(),
  realApprovalCreated: z.boolean().optional(),
  durableWaitCreated: z.boolean().optional(),
  upstreamExecutedCount: z.literal(0),
  sideEffectsExecuted: z.literal(0),
  skippedUpstreamSteps: z.array(
    z.object({
      stepKey: z.string(),
      name: z.string(),
      status: z.enum(['skipped_pinned', 'skipped_unexecuted']),
    }),
  ),
  durationMs: z.number().nonnegative(),
  message: z.string().optional(),
  output: z.unknown(),
  logs: z.array(z.string()),
})
export type TestStepResponse = z.infer<typeof TestStepResponseSchema>

// ─── GET / PUT / DELETE /workflows/:id/pins[/:nodeKey] ────────────────────────

export const PinDataRecordSchema = z.object({
  pinId: z.string().min(1),
  tenantId: z.string().min(1),
  projectId: z.string().min(1),
  workflowId: z.string().min(1),
  nodeKey: z.string().min(1),
  ownerId: z.string().min(1),
  scope: PinDataScopeSchema,
  ttl: PinDataTtlSchema,
  sourceKind: PinDataSourceKindSchema,
  sourceId: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  redactedFieldCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  truncationReason: z.string().optional(),
  byteLength: z.number().int().nonnegative(),
  maxDepth: z.number().int().nonnegative(),
  contractFingerprint: z.string().optional(),
  stale: z.boolean().optional(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
})
export type PinDataRecordWire = z.infer<typeof PinDataRecordSchema>

export const PutPinRequestSchema = z.object({
  payload: z.unknown(),
  ttl: PinDataTtlSchema.optional(),
  scope: PinDataScopeSchema.optional(),
  sourceKind: PinDataSourceKindSchema.optional(),
  sourceId: z.string().optional(),
  contractFingerprint: z.string().optional(),
})
export type PutPinRequest = z.infer<typeof PutPinRequestSchema>

export const PinListResponseSchema = z.object({
  ok: z.literal(true),
  workflowId: z.string().min(1),
  pins: z.array(PinDataRecordSchema),
})
export type PinListResponse = z.infer<typeof PinListResponseSchema>

export const PinSingleResponseSchema = z.object({
  ok: z.literal(true),
  pin: PinDataRecordSchema,
})
export type PinSingleResponse = z.infer<typeof PinSingleResponseSchema>

export const PinDeleteResponseSchema = z.object({
  ok: z.literal(true),
  deleted: z.boolean(),
  workflowId: z.string().min(1),
  nodeKey: z.string().min(1),
})
export type PinDeleteResponse = z.infer<typeof PinDeleteResponseSchema>

// ─── AI Co-Authoring Proposals ────────────────────────────────────────────────

export const AiProposalStatusWireSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'stale',
  'conflict',
])

export const AiProposalPermissionDiffSchema = z.object({
  addedSecrets: z.array(z.string()),
  removedSecrets: z.array(z.string()),
  addedPlugins: z.array(z.string()),
  removedPlugins: z.array(z.string()),
  addedCommands: z.array(z.string()),
  removedCommands: z.array(z.string()),
  addedSubWorkflows: z.array(z.string()),
  removedSubWorkflows: z.array(z.string()),
  addedCapabilities: z.array(z.string()),
  removedCapabilities: z.array(z.string()),
  expandsPermissions: z.boolean(),
})

export const AiProposalApprovalReceiptSchema = z.object({
  approvedBy: z.string().min(1),
  approvedAt: z.string().datetime(),
  proposalDigest: z.string().min(1),
  baseDocumentHash: z.string().min(1),
  draftPatchPath: z.string().min(1),
})

export const AiProposalSchema = z.object({
  proposalId: z.string().min(1),
  projectId: z.string().min(1),
  workflowKey: z.string().min(1),
  baseDocumentHash: z.string().min(1),
  sourceRevision: z.string().min(1),
  proposedBy: z.string().min(1),
  revision: z.number().int().positive(),
  status: AiProposalStatusWireSchema,
  ops: z.array(AiGraphPatchOpSchema).min(1),
  acceptedNodeIds: z.array(z.string()),
  rejectedNodeIds: z.array(z.string()),
  tweaks: z.record(z.string(), z.record(z.string(), z.unknown())),
  basePermissions: DerivedPermissionsSummarySchema,
  derivedPermissions: DerivedPermissionsSummarySchema,
  permissionDiff: AiProposalPermissionDiffSchema,
  proposalDigest: z.string().min(1),
  approvalInvalidated: z.boolean().optional(),
  approvedBy: z.string().optional(),
  approvedAt: z.string().datetime().optional(),
  approvalReceipt: AiProposalApprovalReceiptSchema.optional(),
  draftPatchPath: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type AiProposalWire = z.infer<typeof AiProposalSchema>

export const CreateAiProposalRequestSchema = z.object({
  baseDocumentHash: z.string().optional(),
  sourceRevision: z.string().optional(),
  proposedBy: z.string().optional(),
  createNew: z.boolean().optional(),
  rawYaml: z.string().optional(),
  ops: z.array(AiGraphPatchOpSchema).min(1),
})
export type CreateAiProposalRequest = z.infer<typeof CreateAiProposalRequestSchema>

export const ReviewAiProposalRequestSchema = z.object({
  acceptNodeIds: z.array(z.string()).optional(),
  rejectNodeIds: z.array(z.string()).optional(),
  tweaks: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  expectedRevision: z.number().int().positive().optional(),
  expectedDigest: z.string().min(1).optional(),
})
export type ReviewAiProposalRequest = z.infer<typeof ReviewAiProposalRequestSchema>

export const ApproveAiProposalRequestSchema = z.object({
  expectedDigest: z.string().min(1),
  expectedRevision: z.number().int().positive().optional(),
  approverId: z.string().optional(),
})
export type ApproveAiProposalRequest = z.infer<typeof ApproveAiProposalRequestSchema>

export const AiProposalListResponseSchema = z.object({
  ok: z.literal(true),
  workflowId: z.string().min(1),
  proposals: z.array(AiProposalSchema),
})
export type AiProposalListResponse = z.infer<typeof AiProposalListResponseSchema>

export const AiProposalSingleResponseSchema = z.object({
  ok: z.literal(true),
  proposal: AiProposalSchema,
  approvalInvalidated: z.boolean().optional(),
  approvalReceipt: AiProposalApprovalReceiptSchema.optional(),
  draftPatchPath: z.string().optional(),
})
export type AiProposalSingleResponse = z.infer<typeof AiProposalSingleResponseSchema>

// ─── POST /workflows/:id/rerun-compatibility ──────────────────────────────────

export const RerunCompatibilityRequestSchema = z.object({
  mode: RerunModeSchema,
  sourceRunId: z.string().optional(),
  sourceDocumentHash: z.string().optional(),
  sourceRevision: z.string().optional(),
  currentDocumentHash: z.string().optional(),
  rawYaml: z.string().optional(),
  targetJobKey: z.string().optional(),
  targetStepKey: z.string().optional(),
  jobKey: z.string().optional(),
  stepKey: z.string().optional(),
  changedNodeIds: z.array(z.string()).optional(),
  originalInputHash: z.string().optional(),
  currentInputHash: z.string().optional(),
  artifactIntegrityValid: z.boolean().optional(),
  pluginVersionsMatch: z.boolean().optional(),
  executionScopeMatch: z.boolean().optional(),
  authorizationValid: z.boolean().optional(),
  upstreamAncestryValid: z.boolean().optional(),
})
export type RerunCompatibilityRequest = z.infer<typeof RerunCompatibilityRequestSchema>

export const RerunCompatibilityResponseSchema = z.object({
  ok: z.literal(true),
  mode: RerunModeSchema,
  compatible: z.boolean(),
  targetJobKey: z.string().optional(),
  targetStepKey: z.string().optional(),
  invalidatedNodeIds: z.array(z.string()),
  reusableNodeIds: z.array(z.string()),
  invalidatedJobIds: z.array(z.string()),
  reusableJobIds: z.array(z.string()),
  invalidatedStepIds: z.array(z.string()),
  reusableStepIds: z.array(z.string()),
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
export type RerunCompatibilityResponse = z.infer<typeof RerunCompatibilityResponseSchema>

// ─── POST /workflows/:id/publish-preview ──────────────────────────────────────

export const DeclaredPermissionsInputSchema = z.object({
  secrets: z.array(z.string()).optional(),
  plugins: z.array(z.string()).optional(),
  commands: z.array(z.string()).optional(),
  subWorkflows: z.array(z.string()).optional(),
  usesShell: z.boolean().optional(),
  usesWorkspacePatch: z.boolean().optional(),
  usesApproval: z.boolean().optional(),
  usesWaitEvent: z.boolean().optional(),
})
export type DeclaredPermissionsInputWire = z.infer<typeof DeclaredPermissionsInputSchema>

export const PublishScanFindingSchema = z.object({
  code: z.string(),
  severity: z.enum(['blocking', 'warning']),
  file: z.string(),
  line: z.number().int().positive(),
  message: z.string(),
  snippet: z.string(),
})

export const PublishPermissionDiffSchema = z.object({
  hasMismatch: z.boolean(),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  declared: z.array(z.string()),
  derived: z.array(z.string()),
  missingDeclaredSecrets: z.array(z.string()),
  missingDeclaredPlugins: z.array(z.string()),
  missingDeclaredCommands: z.array(z.string()),
  missingDeclaredSubWorkflows: z.array(z.string()),
  missingDeclaredCapabilities: z.array(z.string()),
  extraDeclaredSecrets: z.array(z.string()),
  extraDeclaredPlugins: z.array(z.string()),
  extraDeclaredCommands: z.array(z.string()),
  extraDeclaredSubWorkflows: z.array(z.string()),
})
export type PublishPermissionDiffWire = z.infer<typeof PublishPermissionDiffSchema>

export const PublishPreviewRequestSchema = z.object({
  rawYaml: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  readme: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  declaredPermissions: DeclaredPermissionsInputSchema.optional(),
  triggerTemplate: z.record(z.string(), z.unknown()).optional(),
})
export type PublishPreviewRequest = z.infer<typeof PublishPreviewRequestSchema>

export const PublishPreviewResponseSchema = z.object({
  ok: z.literal(true),
  workflowId: z.string().min(1),
  documentHash: z.string().min(1),
  artifactDigest: z.string().min(1),
  canPublish: z.boolean(),
  findings: z.array(PublishScanFindingSchema),
  permissionDiff: PublishPermissionDiffSchema,
  derivedPermissions: DerivedPermissionsSummarySchema,
  declaredPermissions: DeclaredPermissionsInputSchema.nullable(),
  triggerTemplate: z.record(z.string(), z.unknown()),
  artifact: z.object({
    files: z.array(z.string()),
    metadata: z.record(z.string(), z.unknown()),
    enabled: z.literal(false),
    hasReadme: z.boolean(),
  }),
})
export type PublishPreviewResponse = z.infer<typeof PublishPreviewResponseSchema>

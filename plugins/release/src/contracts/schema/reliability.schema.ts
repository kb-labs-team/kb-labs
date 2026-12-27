/**
 * @module @kb-labs/release/contracts/schema/reliability
 * Zod schemas and wire types for the Release Reliability Analytics ledger:
 * 3-entity canonical model (`release_executions`, `release_attempts`, `release_events`),
 * honest storage & sample-size states, deterministic failure taxonomy, and
 * attempt-level sync APIs.
 *
 * Strictly repo-agnostic: no repository names, workflow filenames, or tracks
 * are hardcoded in these contracts.
 */

import { z } from 'zod';

export const RELIABILITY_COLLECTIONS = {
  executions: 'release_executions',
  attempts: 'release_attempts',
  events: 'release_events',
} as const;

export const ReleaseOperationSchema = z.enum([
  'plan',
  'build',
  'verify',
  'stage',
  'publish',
  'promote',
  'smoke',
  'rollback',
  'train',
  'unknown',
]);
export type ReleaseOperation = z.infer<typeof ReleaseOperationSchema>;

export const ReleaseTrackSchema = z.enum([
  'npm',
  'images',
  'binaries',
  'native',
  'marketplace',
  'platform',
  'other',
]);
export type ReleaseTrack = z.infer<typeof ReleaseTrackSchema>;

export const ReliabilityChannelSchema = z.enum([
  'stable',
  'canary',
  'rc',
  'candidate',
  'unknown',
]);
export type ReliabilityChannel = z.infer<typeof ReliabilityChannelSchema>;

export const ReleaseProviderSchema = z.enum(['local', 'github-actions', 'other']);
export type ReleaseProvider = z.infer<typeof ReleaseProviderSchema>;

export const ReleaseAttemptOutcomeSchema = z.enum([
  'success',
  'failure',
  'cancelled',
  'timed_out',
  'skipped',
  'in_progress',
  'unknown',
]);
export type ReleaseAttemptOutcome = z.infer<typeof ReleaseAttemptOutcomeSchema>;

export const ReleaseFailureClassSchema = z.enum([
  'package-content',
  'ci-infrastructure',
  'environment',
  'policy-gate',
  'suspected-flake',
  'test-harness',
  'unknown',
]);
export type ReleaseFailureClass = z.infer<typeof ReleaseFailureClassSchema>;

export const ReleaseEventKindSchema = z.enum([
  'started',
  'attempt_failed',
  'retried',
  'succeeded',
  'failed',
  'cancelled',
  'rollback_recorded',
  'classified',
]);
export type ReleaseEventKind = z.infer<typeof ReleaseEventKindSchema>;

export const ReliabilityStorageStatusSchema = z.enum(['available', 'unavailable']);
export type ReliabilityStorageStatus = z.infer<typeof ReliabilityStorageStatusSchema>;

export const ReliabilityHealthStateSchema = z.enum([
  'ok',
  'degraded',
  'insufficient-data',
]);
export type ReliabilityHealthState = z.infer<typeof ReliabilityHealthStateSchema>;

export const ReliabilityHealthToneSchema = z.enum([
  'success',
  'warning',
  'error',
  'muted',
]);
export type ReliabilityHealthTone = z.infer<typeof ReliabilityHealthToneSchema>;

export const CfrScopeSchema = z.enum(['production', 'all']);
export type CfrScope = z.infer<typeof CfrScopeSchema>;

export const ReliabilityWindowSchema = z.enum(['7d', '30d', '90d']);
export type ReliabilityWindow = z.infer<typeof ReliabilityWindowSchema>;

export const ReliabilityWorkflowMappingSchema = z.object({
  workflow: z.string().min(1),
  operation: ReleaseOperationSchema,
  track: ReleaseTrackSchema,
  channel: ReliabilityChannelSchema.optional(),
});
export type ReliabilityWorkflowMapping = z.infer<typeof ReliabilityWorkflowMappingSchema>;

// ── Canonical 3-entity Ledger Records ─────────────────────────────────────────

export const ReleaseExecutionRecordSchema = z.object({
  executionId: z.string().min(1),
  projectScope: z.string().min(1),
  provider: ReleaseProviderSchema,
  repo: z.string().min(1),
  externalRunId: z.string().min(1),
  workflow: z.string().min(1).optional(),
  operation: ReleaseOperationSchema,
  track: ReleaseTrackSchema,
  channel: ReliabilityChannelSchema,
  version: z.string().min(1).optional(),
  commitSha: z.string().min(7).max(64).optional(),
  runUrl: z.string().url().optional(),
  startedAt: z.string().min(1),
  completedAt: z.string().min(1).optional(),
  durationMs: z.number().finite().min(0).optional(),
  attemptCount: z.number().int().min(1),
  firstAttemptOutcome: ReleaseAttemptOutcomeSchema,
  finalOutcome: ReleaseAttemptOutcomeSchema,
  recoveredOnRetry: z.boolean(),
  isRollback: z.boolean(),
  failureClass: ReleaseFailureClassSchema.optional(),
  failureSummary: z.string().max(240).optional(),
  syncedAt: z.string().min(1),
});
export type ReleaseExecutionRecord = z.infer<typeof ReleaseExecutionRecordSchema>;

export const ReleaseAttemptRecordSchema = z.object({
  attemptId: z.string().min(1),
  executionId: z.string().min(1),
  projectScope: z.string().min(1),
  provider: ReleaseProviderSchema,
  repo: z.string().min(1),
  externalRunId: z.string().min(1),
  attempt: z.number().int().min(1),
  status: z.string().min(1),
  outcome: ReleaseAttemptOutcomeSchema,
  startedAt: z.string().min(1),
  completedAt: z.string().min(1).optional(),
  durationMs: z.number().finite().min(0).optional(),
  runUrl: z.string().url().optional(),
  failureClass: ReleaseFailureClassSchema.optional(),
  failureRule: z.string().min(1).optional(),
  failureSummary: z.string().max(240).optional(),
  classifierVersion: z.string().min(1),
  syncedAt: z.string().min(1),
});
export type ReleaseAttemptRecord = z.infer<typeof ReleaseAttemptRecordSchema>;

export const ReleaseEventRecordSchema = z.object({
  eventId: z.string().min(1),
  executionId: z.string().min(1),
  projectScope: z.string().min(1),
  provider: ReleaseProviderSchema,
  repo: z.string().min(1),
  externalRunId: z.string().min(1),
  attempt: z.number().int().min(1),
  kind: ReleaseEventKindSchema,
  occurredAt: z.string().min(1),
  summary: z.string().max(240),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  syncedAt: z.string().min(1),
});
export type ReleaseEventRecord = z.infer<typeof ReleaseEventRecordSchema>;

export const ReliabilityExecutionDetailSchema = ReleaseExecutionRecordSchema.extend({
  attempts: z.array(ReleaseAttemptRecordSchema),
  events: z.array(ReleaseEventRecordSchema),
});
export type ReliabilityExecutionDetail = z.infer<typeof ReliabilityExecutionDetailSchema>;

// ── Analytics & Aggregations ──────────────────────────────────────────────────

export const RateMetricSchema = z.object({
  value: z.number().min(0).max(1).nullable(),
  numerator: z.number().int().min(0),
  denominator: z.number().int().min(0),
});
export type RateMetric = z.infer<typeof RateMetricSchema>;

export const ReliabilityMetricsSummarySchema = z.object({
  sampleSize: z.number().int().min(0),
  firstPassSuccessRate: RateMetricSchema,
  effectiveSuccessRate: RateMetricSchema,
  retryRecoveryRate: RateMetricSchema,
  changeFailureRate: RateMetricSchema,
  rollbackCount: z.number().int().min(0),
  rollbackSuccessRate: RateMetricSchema,
  medianMs: z.number().finite().min(0).nullable(),
  p95Ms: z.number().finite().min(0).nullable(),
  maxMs: z.number().finite().min(0).nullable(),
});
export type ReliabilityMetricsSummary = z.infer<typeof ReliabilityMetricsSummarySchema>;

export const ReliabilityDeltasSchema = z.object({
  firstPassSuccessRate: z.number().nullable(),
  effectiveSuccessRate: z.number().nullable(),
  retryRecoveryRate: z.number().nullable(),
  changeFailureRate: z.number().nullable(),
  medianMs: z.number().nullable(),
});
export type ReliabilityDeltas = z.infer<typeof ReliabilityDeltasSchema>;

export const ReliabilityMatrixRowSchema = z.object({
  key: z.string().min(1),
  operation: ReleaseOperationSchema,
  track: ReleaseTrackSchema,
  sampleSize: z.number().int().min(0),
  firstPassSuccessRate: RateMetricSchema,
  effectiveSuccessRate: RateMetricSchema,
  retryRecoveryRate: RateMetricSchema,
  recoveredCount: z.number().int().min(0),
  failureCount: z.number().int().min(0),
  rollbackCount: z.number().int().min(0),
  medianMs: z.number().finite().min(0).nullable(),
  p95Ms: z.number().finite().min(0).nullable(),
  maxMs: z.number().finite().min(0).nullable(),
  topFailureClass: ReleaseFailureClassSchema.nullable(),
});
export type ReliabilityMatrixRow = z.infer<typeof ReliabilityMatrixRowSchema>;

export const FailureTaxonomyItemSchema = z.object({
  failureClass: ReleaseFailureClassSchema,
  count: z.number().int().min(1),
  share: z.number().min(0).max(1),
  topSummary: z.string().max(240).nullable(),
});
export type FailureTaxonomyItem = z.infer<typeof FailureTaxonomyItemSchema>;

// ── REST / CLI Request & Response Schemas ─────────────────────────────────────

export const ReliabilityQuerySchema = z.object({
  window: ReliabilityWindowSchema.default('30d'),
  channel: ReliabilityChannelSchema.optional(),
  operation: ReleaseOperationSchema.optional(),
  track: ReleaseTrackSchema.optional(),
  scope: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ReliabilityQuery = z.infer<typeof ReliabilityQuerySchema>;

export const ReliabilityAnalyticsResponseSchema = z.object({
  storageStatus: ReliabilityStorageStatusSchema,
  healthState: ReliabilityHealthStateSchema,
  healthTone: ReliabilityHealthToneSchema.optional(),
  cfrScope: CfrScopeSchema.optional(),
  window: ReliabilityWindowSchema,
  windowStart: z.string().min(1),
  windowEnd: z.string().min(1),
  lastSyncedAt: z.string().min(1).nullable(),
  stale: z.boolean(),
  minSampleSize: z.number().int().min(1),
  sampleSize: z.number().int().min(0),
  repo: z.string().min(1).nullable(),
  metrics: ReliabilityMetricsSummarySchema.nullable(),
  priorWindowMetrics: ReliabilityMetricsSummarySchema.nullable(),
  deltas: ReliabilityDeltasSchema.nullable(),
  matrix: z.array(ReliabilityMatrixRowSchema),
  failureTaxonomy: z.array(FailureTaxonomyItemSchema),
  executions: z.array(ReliabilityExecutionDetailSchema),
});
export type ReliabilityAnalyticsResponse = z.infer<typeof ReliabilityAnalyticsResponseSchema>;

export const ReliabilitySyncRequestSchema = z.object({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
  scope: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(60),
});
export type ReliabilitySyncRequest = z.infer<typeof ReliabilitySyncRequestSchema>;

export const ReliabilitySyncResponseSchema = z.object({
  ok: z.boolean(),
  storageStatus: ReliabilityStorageStatusSchema,
  healthState: ReliabilityHealthStateSchema,
  syncedAt: z.string().min(1),
  repo: z.string().min(1).nullable(),
  executionsSynced: z.number().int().min(0),
  attemptsSynced: z.number().int().min(0),
  eventsSynced: z.number().int().min(0),
  warnings: z.array(z.string()),
});
export type ReliabilitySyncResponse = z.infer<typeof ReliabilitySyncResponseSchema>;

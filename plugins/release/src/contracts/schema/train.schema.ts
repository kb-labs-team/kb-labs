/**
 * @module @kb-labs/release/contracts/schema/train
 * Zod schemas and contract types for the Unified Release Train (`kb.release-train/1`).
 */

import { z } from 'zod';

export const TRAIN_MANIFEST_SCHEMA = 'kb.release-train/1' as const;
export const TRAIN_ROLLBACK_SCHEMA = 'kb.release-train-rollback/1' as const;

export const DEFAULT_GHCR_IMAGES = [
  'kb-state-daemon',
  'kb-gateway',
  'kb-marketplace',
  'kb-rest-api',
  'kb-studio',
  'kb-workflow',
  'kb-mcp',
  'kb-marketplace-registry',
] as const;

export const DEFAULT_STUDIO_NATIVE_ASSETS = [
  'kb-studio-macos-arm64.dmg',
  'kb-studio-macos-arm64.zip',
  'kb-studio-macos-arm64.sha256',
] as const;

export const TrainChannelSchema = z.enum(['canary', 'stable']);
export type TrainChannel = z.infer<typeof TrainChannelSchema>;

export const TrainTrackKindSchema = z.enum(['platform', 'images', 'native', 'marketplace']);
export type TrainTrackKind = z.infer<typeof TrainTrackKindSchema>;

export const TrainStateSchema = z.enum([
  'planned',
  'changelog-ready',
  'rehearsed',
  'approved',
  'running',
  'promoted',
  'failed',
  'rolled-back',
]);
export type TrainState = z.infer<typeof TrainStateSchema>;

export const TrainTrackStatusSchema = z.enum([
  'pending',
  'simulated',
  'completed',
  'skipped',
  'failed',
]);
export type TrainTrackStatus = z.infer<typeof TrainTrackStatusSchema>;

export const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected 64-char lowercase hex SHA-256');
export const TrainIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/, 'Invalid trainId');

// ── Breaking changes & compatibility matrix ─────────────────────────────────

export const BreakingChangeSourceSchema = z.enum(['commit', 'semver', 'explicit']);
export type BreakingChangeSource = z.infer<typeof BreakingChangeSourceSchema>;

export const BreakingChangeOverrideSchema = z.object({
  target: z.string().min(1),
  breaking: z.boolean(),
  reason: z.string().min(1).optional(),
  migrationHint: z.string().min(1).optional(),
});
export type BreakingChangeOverride = z.infer<typeof BreakingChangeOverrideSchema>;

export const BreakingChangeEntrySchema = z.object({
  target: z.string().min(1),
  breaking: z.boolean(),
  source: BreakingChangeSourceSchema,
  reason: z.string().optional(),
  migrationHint: z.string().optional(),
  commitSha: z.string().optional(),
});
export type BreakingChangeEntry = z.infer<typeof BreakingChangeEntrySchema>;

export const CompatibilityTargetKindSchema = z.enum([
  'platform',
  'image',
  'native',
  'plugin',
  'adapter',
]);
export type CompatibilityTargetKind = z.infer<typeof CompatibilityTargetKindSchema>;

export const CompatibilityStatusSchema = z.enum([
  'compatible',
  'requires-update',
  'incompatible',
]);
export type CompatibilityStatus = z.infer<typeof CompatibilityStatusSchema>;

export const CompatibilityMatrixEntrySchema = z.object({
  target: z.string().min(1),
  kind: CompatibilityTargetKindSchema,
  version: z.string().min(1),
  platformRange: z.string().min(1),
  sdkRange: z.string().min(1).optional(),
  status: CompatibilityStatusSchema,
  breaking: z.boolean(),
  migrationHint: z.string().optional(),
});
export type CompatibilityMatrixEntry = z.infer<typeof CompatibilityMatrixEntrySchema>;

export const CompatibilityClassificationSchema = z.enum([
  'compatible',
  'breaking-migration',
]);
export type CompatibilityClassification = z.infer<typeof CompatibilityClassificationSchema>;

export const CompatibilityMatrixSchema = z.object({
  platformVersion: z.string().min(1),
  sdkVersion: z.string().min(1).optional(),
  upgradeClass: z.enum(['drop-in', 'breaking-migration']),
  classification: CompatibilityClassificationSchema.optional(),
  entries: z.array(CompatibilityMatrixEntrySchema),
});
export type CompatibilityMatrix = z.infer<typeof CompatibilityMatrixSchema>;

// ── Four-track manifest sections ────────────────────────────────────────────

export const TrainPlatformTrackSchema = z.object({
  candidateId: z.string().min(1),
  runId: z.string().min(1).optional(),
  version: z.string().min(1),
  distTag: z.string().min(1),
  registry: z.string().url().optional(),
  bundleSha256: Sha256HexSchema.optional(),
  releaseIndexSha256: Sha256HexSchema.optional(),
});
export type TrainPlatformTrack = z.infer<typeof TrainPlatformTrackSchema>;

export const TrainImagesTrackSchema = z.object({
  manifest: z.literal('platform-images.json'),
  sha256: Sha256HexSchema.optional(),
  count: z.literal(8),
  images: z.array(z.string().min(1)).length(8),
  tags: z.array(z.string().min(1)).min(1),
  includeLatest: z.boolean(),
});
export type TrainImagesTrack = z.infer<typeof TrainImagesTrackSchema>;

export const TrainNativeTrackSchema = z.object({
  manifest: z.literal('studio-native-macos.json'),
  sha256: Sha256HexSchema.optional(),
  version: z.string().min(1),
  prerelease: z.boolean(),
  assets: z.array(z.string().min(1)).min(1),
});
export type TrainNativeTrack = z.infer<typeof TrainNativeTrackSchema>;

export const MarketplacePackageSelectionSchema = z.object({
  package: z.string().min(1),
  kind: z.enum(['adapter', 'plugin']),
  version: z.string().min(1),
  previousVersion: z.string().min(1).optional(),
  source: z.enum(['registry', 'npm']),
  sha256: Sha256HexSchema,
  integrity: z.string().min(1),
  fingerprint: z.string().min(1),
  action: z.enum(['publish', 'reuse']),
  platformRange: z.string().min(1).optional(),
  sdkRange: z.string().min(1).optional(),
});
export type MarketplacePackageSelection = z.infer<typeof MarketplacePackageSelectionSchema>;

export const MarketplaceDefaultPinSchema = z.object({
  id: z.string().min(1),
  package: z.string().min(1),
  version: z.string().min(1),
  source: z.enum(['registry', 'npm']),
  sha256: Sha256HexSchema,
  integrity: z.string().min(1),
});
export type MarketplaceDefaultPin = z.infer<typeof MarketplaceDefaultPinSchema>;

export const TrainMarketplaceTrackSchema = z.object({
  releaseId: z.string().min(1).optional(),
  manifestSha256: Sha256HexSchema.optional(),
  published: z.array(MarketplacePackageSelectionSchema),
  reused: z.array(MarketplacePackageSelectionSchema),
  defaultPins: z.array(MarketplaceDefaultPinSchema),
});
export type TrainMarketplaceTrack = z.infer<typeof TrainMarketplaceTrackSchema>;

export const TrainChangelogRefSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  sha256: Sha256HexSchema.optional(),
});
export type TrainChangelogRef = z.infer<typeof TrainChangelogRefSchema>;

export const TrainEvidenceItemSchema = z.object({
  name: z.string().min(1),
  kind: z.string().min(1),
  sha256: Sha256HexSchema.optional(),
  url: z.string().url().optional(),
  detail: z.string().optional(),
});
export type TrainEvidenceItem = z.infer<typeof TrainEvidenceItemSchema>;

export const ReleaseTrainManifestSchema = z.object({
  schema: z.literal(TRAIN_MANIFEST_SCHEMA),
  trainId: TrainIdSchema,
  channel: TrainChannelSchema,
  version: z.string().min(1),
  commit: z.string().min(7).max(64),
  planSha256: Sha256HexSchema,
  previousTrainId: z.string().min(1).optional(),
  previousCommit: z.string().min(7).max(64).optional(),
  platform: TrainPlatformTrackSchema,
  images: TrainImagesTrackSchema,
  native: TrainNativeTrackSchema,
  marketplace: TrainMarketplaceTrackSchema,
  changelog: TrainChangelogRefSchema,
  breakingChanges: z.array(BreakingChangeEntrySchema),
  compatibilityMatrix: CompatibilityMatrixSchema,
  evidence: z.array(TrainEvidenceItemSchema),
  previousPointers: z.record(z.string(), z.string()),
  state: TrainStateSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ReleaseTrainManifest = z.infer<typeof ReleaseTrainManifestSchema>;

// ── Approval binding ────────────────────────────────────────────────────────

export const ReleaseTrainApprovalSchema = z.object({
  approvedBy: z.string().min(1),
  approvedAt: z.string().datetime(),
  planSha256: Sha256HexSchema,
  commit: z.string().min(7).max(64),
  channel: TrainChannelSchema,
  versions: z.record(z.string(), z.string().min(1)),
  digest: Sha256HexSchema,
});
export type ReleaseTrainApproval = z.infer<typeof ReleaseTrainApprovalSchema>;

// ── Execution checkpoint & rollback receipt ─────────────────────────────────

export const TrackExecutionResultSchema = z.object({
  track: TrainTrackKindSchema,
  status: TrainTrackStatusSchema,
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  durationMs: z.number().int().min(0),
  digest: Sha256HexSchema.optional(),
  actions: z.array(z.string()),
  error: z.string().optional(),
});
export type TrackExecutionResult = z.infer<typeof TrackExecutionResultSchema>;

export const ReleaseTrainCheckpointSchema = z.object({
  trainId: TrainIdSchema,
  planSha256: Sha256HexSchema,
  channel: TrainChannelSchema,
  commit: z.string().min(7).max(64),
  completedTracks: z.array(TrainTrackKindSchema),
  failedTrack: TrainTrackKindSchema.optional(),
  failureReason: z.string().optional(),
  trackResults: z.record(z.string(), TrackExecutionResultSchema),
  previousPointers: z.record(z.string(), z.string()),
  updatedAt: z.string().datetime(),
});
export type ReleaseTrainCheckpoint = z.infer<typeof ReleaseTrainCheckpointSchema>;

export const RollbackConfirmationStatusSchema = z.enum(['confirmed', 'partial', 'unconfirmed']);
export type RollbackConfirmationStatus = z.infer<typeof RollbackConfirmationStatusSchema>;

export const ReleaseTrainRollbackReceiptSchema = z.object({
  schema: z.literal(TRAIN_ROLLBACK_SCHEMA),
  receiptId: z.string().min(1),
  trainId: TrainIdSchema,
  planSha256: Sha256HexSchema,
  reason: z.string().min(1),
  requestedBy: z.string().min(1),
  rolledBackAt: z.string().datetime(),
  restoredPointers: z.record(
    z.string(),
    z.object({
      previous: z.string(),
      restoredTo: z.string(),
      restored: z.boolean(),
    }),
  ),
  confirmationStatus: RollbackConfirmationStatusSchema.optional(),
  preservedImmutableVersions: z.array(
    z.object({
      track: TrainTrackKindSchema,
      target: z.string().min(1),
      version: z.string().min(1),
      reason: z.string().min(1),
    }),
  ),
  state: z.literal('rolled-back'),
});
export type ReleaseTrainRollbackReceipt = z.infer<typeof ReleaseTrainRollbackReceiptSchema>;

// ── Operation results ───────────────────────────────────────────────────────

export const TrainChangelogOutputSchema = z.object({
  trainId: TrainIdSchema,
  planSha256: Sha256HexSchema,
  range: z.object({
    from: z.string().min(1),
    to: z.string().min(1),
  }),
  usedLlm: z.boolean(),
  llmFallbackReason: z.string().optional(),
  markdown: z.string(),
  json: z.object({
    trainId: TrainIdSchema,
    channel: TrainChannelSchema,
    version: z.string().min(1),
    range: z.object({
      from: z.string().min(1),
      to: z.string().min(1),
    }),
    tracks: z.record(
      TrainTrackKindSchema,
      z.array(
        z.object({
          sha: z.string(),
          type: z.string(),
          scope: z.string().optional(),
          subject: z.string(),
          breaking: z.boolean(),
        }),
      ),
    ),
    packages: z.array(
      z.object({
        name: z.string(),
        prev: z.string(),
        next: z.string(),
        bump: z.string(),
        changeCount: z.number().int().min(0),
      }),
    ),
    breakingChanges: z.array(BreakingChangeEntrySchema),
    compatibilityMatrix: CompatibilityMatrixSchema,
  }),
  breakingChanges: z.array(BreakingChangeEntrySchema),
  compatibilityMatrix: CompatibilityMatrixSchema,
  changelogSha256: Sha256HexSchema,
});
export type TrainChangelogOutput = z.infer<typeof TrainChangelogOutputSchema>;

export const TrainDryRunOutputSchema = z.object({
  trainId: TrainIdSchema,
  planSha256: Sha256HexSchema,
  channel: TrainChannelSchema,
  zeroMutations: z.literal(true),
  credentialsUsed: z.literal(false),
  tracks: z.array(TrackExecutionResultSchema),
  simulatedActions: z.array(z.string()),
  evidence: z.array(TrainEvidenceItemSchema),
  durationMs: z.number().int().min(0),
});
export type TrainDryRunOutput = z.infer<typeof TrainDryRunOutputSchema>;

export const TrainRunOutputSchema = z.object({
  trainId: TrainIdSchema,
  planSha256: Sha256HexSchema,
  state: TrainStateSchema,
  resumed: z.boolean(),
  skippedTracks: z.array(TrainTrackKindSchema),
  tracks: z.array(TrackExecutionResultSchema),
  checkpoint: ReleaseTrainCheckpointSchema,
  manifest: ReleaseTrainManifestSchema,
  error: z.string().optional(),
});
export type TrainRunOutput = z.infer<typeof TrainRunOutputSchema>;

export const TrainStatusOutputSchema = z.object({
  trainId: TrainIdSchema,
  planSha256: Sha256HexSchema,
  channel: TrainChannelSchema,
  version: z.string().min(1),
  commit: z.string().min(7).max(64),
  state: TrainStateSchema,
  upgradeClass: z.enum(['drop-in', 'breaking-migration']),
  tracks: z.array(
    z.object({
      track: TrainTrackKindSchema,
      status: TrainTrackStatusSchema,
      summary: z.string(),
      digest: Sha256HexSchema.optional(),
      error: z.string().optional(),
    }),
  ),
  breakingChangesCount: z.number().int().min(0),
  marketplaceSummary: z.object({
    published: z.number().int().min(0),
    reused: z.number().int().min(0),
  }),
  rollbackReceipts: z.array(ReleaseTrainRollbackReceiptSchema),
  updatedAt: z.string().datetime(),
});
export type TrainStatusOutput = z.infer<typeof TrainStatusOutputSchema>;

// ── REST request / response schemas ─────────────────────────────────────────

export const MarketplaceCandidateInputSchema = z.object({
  package: z.string().min(1),
  kind: z.enum(['adapter', 'plugin']),
  baseVersion: z.string().min(1),
  explicitVersion: z.string().min(1).optional(),
  source: z.enum(['registry', 'npm']).default('registry'),
  sha256: Sha256HexSchema,
  integrity: z.string().min(1),
  fingerprint: z.string().min(1),
  previousFingerprint: z.string().min(1).optional(),
  previousVersion: z.string().min(1).optional(),
  previousSha256: Sha256HexSchema.optional(),
  previousIntegrity: z.string().min(1).optional(),
  platformRange: z.string().min(1).optional(),
  sdkRange: z.string().min(1).optional(),
  semverBump: z.enum(['patch', 'minor', 'major', 'none']).optional(),
});
export type MarketplaceCandidateInput = z.infer<typeof MarketplaceCandidateInputSchema>;

export const TrainPlanRequestSchema = z.object({
  channel: TrainChannelSchema,
  version: z.string().min(1),
  sdkVersion: z.string().min(1).optional(),
  commit: z.string().min(7).max(64).optional(),
  previousTrainId: z.string().min(1).optional(),
  previousCommit: z.string().min(7).max(64).optional(),
  buildNumber: z.number().int().positive().optional(),
  images: z.array(z.string().min(1)).length(8).optional(),
  nativeAssets: z.array(z.string().min(1)).min(1).optional(),
  marketplace: z.array(MarketplaceCandidateInputSchema).optional(),
  previousPointers: z.record(z.string(), z.string()).optional(),
  breakingChanges: z.array(BreakingChangeOverrideSchema).optional(),
});
export type TrainPlanRequest = z.infer<typeof TrainPlanRequestSchema>;

export const TrainIdParamsSchema = z.object({
  id: TrainIdSchema,
});
export type TrainIdParams = z.infer<typeof TrainIdParamsSchema>;

export const TrainChangelogQuerySchema = z.object({
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
  template: z.string().min(1).optional(),
  locale: z.enum(['en', 'ru']).optional(),
  useLlm: z.boolean().optional(),
  breakingChanges: z.array(BreakingChangeOverrideSchema).optional(),
});
export type TrainChangelogQuery = z.infer<typeof TrainChangelogQuerySchema>;

export const TrainRunRequestSchema = z.object({
  approval: ReleaseTrainApprovalSchema,
  executor: z.enum(['github', 'stub']).optional(),
});
export type TrainRunRequest = z.infer<typeof TrainRunRequestSchema>;

export const TrainRollbackRequestSchema = z.object({
  approval: ReleaseTrainApprovalSchema,
  reason: z.string().min(1),
  requestedBy: z.string().min(1),
});
export type TrainRollbackRequest = z.infer<typeof TrainRollbackRequestSchema>;

export const TrainPlanResponseSchema = ReleaseTrainManifestSchema;
export type TrainPlanResponse = ReleaseTrainManifest;

export const TrainDryRunResponseSchema = TrainDryRunOutputSchema;
export type TrainDryRunResponse = TrainDryRunOutput;

export const TrainRunResponseSchema = TrainRunOutputSchema;
export type TrainRunResponse = TrainRunOutput;

export const TrainRollbackResponseSchema = ReleaseTrainRollbackReceiptSchema;
export type TrainRollbackResponse = ReleaseTrainRollbackReceipt;

export const TrainStatusResponseSchema = TrainStatusOutputSchema;
export type TrainStatusResponse = TrainStatusOutput;

export const TrainChangelogResponseSchema = TrainChangelogOutputSchema;
export type TrainChangelogResponse = TrainChangelogOutput;

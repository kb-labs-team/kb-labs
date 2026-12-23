/**
 * @module @kb-labs/release/contracts/schema/versions
 * Zod schemas and wire types for the Release Manager Control Plane:
 * published versions registry, channel pointers, GitHub Actions CI run tracking,
 * human-approved version promotion, and non-mutating public smoke verification.
 */

import { z } from 'zod';
import {
  ReleaseTrainApprovalSchema,
  Sha256HexSchema,
  TrainChannelSchema,
  TrainTrackKindSchema,
} from './train.schema.js';

export const RELEASE_COLLECTIONS = {
  publishedVersions: 'release_published_versions',
  channelPointers: 'release_channel_pointers',
  ciRuns: 'release_ci_runs',
} as const;

export const PublishedVersionChannelSchema = z.enum(['stable', 'canary', 'rc', 'candidate']);
export type PublishedVersionChannel = z.infer<typeof PublishedVersionChannelSchema>;

export const VersionSmokeStatusSchema = z.enum(['unknown', 'pending', 'passed', 'failed']);
export type VersionSmokeStatus = z.infer<typeof VersionSmokeStatusSchema>;

export const VersionArtifactsSchema = z.object({
  npm: z.boolean().optional(),
  binaries: z.boolean().optional(),
  images: z.boolean().optional(),
  native: z.boolean().optional(),
});
export type VersionArtifacts = z.infer<typeof VersionArtifactsSchema>;

export const PublishedVersionRecordSchema = z.object({
  version: z.string().min(1),
  channel: PublishedVersionChannelSchema,
  scope: z.string().min(1).default('platform'),
  commitSha: z.string().min(7).max(64).optional(),
  npmDistTag: z.string().min(1).optional(),
  githubReleaseTag: z.string().min(1).optional(),
  githubReleaseUrl: z.string().url().optional(),
  workflowRunId: z.string().regex(/^[0-9]+$/).optional(),
  workflowRunUrl: z.string().url().optional(),
  smokeStatus: VersionSmokeStatusSchema.default('unknown'),
  smokeRunUrl: z.string().url().optional(),
  publishedAt: z.string().min(1),
  syncedAt: z.string().min(1),
  artifacts: VersionArtifactsSchema.default({}),
});
export type PublishedVersionRecord = z.infer<typeof PublishedVersionRecordSchema>;

export const ChannelPointerRecordSchema = z.object({
  channel: TrainChannelSchema,
  currentVersion: z.string().min(1),
  previousVersion: z.string().min(1).optional(),
  npmDistTag: z.string().min(1).optional(),
  binaryTag: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
  syncedAt: z.string().min(1),
});
export type ChannelPointerRecord = z.infer<typeof ChannelPointerRecordSchema>;

export const ReleaseCiRunRecordSchema = z.object({
  runId: z.string().regex(/^[0-9]+$/),
  workflow: z.string().min(1),
  trainId: z.string().min(1).optional(),
  track: TrainTrackKindSchema.optional(),
  candidateId: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  channel: PublishedVersionChannelSchema.optional(),
  headSha: z.string().min(7).max(64).optional(),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  runUrl: z.string().url(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ReleaseCiRunRecord = z.infer<typeof ReleaseCiRunRecordSchema>;

// ── REST / CLI / MCP Request & Response Schemas ─────────────────────────────

export const VersionsListQuerySchema = z.object({
  channel: PublishedVersionChannelSchema.optional(),
  scope: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type VersionsListQuery = z.infer<typeof VersionsListQuerySchema>;

export const VersionsListResponseSchema = z.object({
  versions: z.array(PublishedVersionRecordSchema),
  channels: z.array(ChannelPointerRecordSchema),
  syncedAt: z.string().min(1).nullable(),
  source: z.enum(['db', 'file-cache']),
});
export type VersionsListResponse = z.infer<typeof VersionsListResponseSchema>;

export const VersionsSyncRequestSchema = z.object({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
  registryUrl: z.string().url().optional(),
  packageName: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type VersionsSyncRequest = z.infer<typeof VersionsSyncRequestSchema>;

export const VersionsSyncResponseSchema = z.object({
  ok: z.literal(true),
  syncedAt: z.string().min(1),
  source: z.enum(['db', 'file-cache']),
  versionsSynced: z.number().int().min(0),
  channelsSynced: z.number().int().min(0),
  runsSynced: z.number().int().min(0),
  warnings: z.array(z.string()),
  versions: z.array(PublishedVersionRecordSchema),
  channels: z.array(ChannelPointerRecordSchema),
});
export type VersionsSyncResponse = z.infer<typeof VersionsSyncResponseSchema>;

export const VersionParamsSchema = z.object({
  version: z.string().min(1).max(128),
});
export type VersionParams = z.infer<typeof VersionParamsSchema>;

export const VersionPromoteRequestSchema = z.object({
  target: TrainChannelSchema,
  candidateRunId: z.string().regex(/^[0-9]+$/),
  candidateId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  expectedDigest: Sha256HexSchema,
  flow: z.literal('platform').default('platform'),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
  workflow: z.string().min(1).optional(),
  approval: ReleaseTrainApprovalSchema,
});
export type VersionPromoteRequest = z.infer<typeof VersionPromoteRequestSchema>;

export const VersionPromoteResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  target: TrainChannelSchema,
  workflow: z.string().min(1),
  runId: z.string().regex(/^[0-9]+$/),
  runUrl: z.string().url(),
  dispatchedAt: z.string().min(1),
});
export type VersionPromoteResponse = z.infer<typeof VersionPromoteResponseSchema>;

export const VersionSmokeRequestSchema = z.object({
  registryUrl: z.string().url().optional(),
  runLiveLlm: z.boolean().optional(),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
});
export type VersionSmokeRequest = z.infer<typeof VersionSmokeRequestSchema>;

export const VersionSmokeResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  workflow: z.string().min(1),
  runId: z.string().regex(/^[0-9]+$/),
  runUrl: z.string().url(),
  smokeStatus: VersionSmokeStatusSchema,
  dispatchedAt: z.string().min(1),
});
export type VersionSmokeResponse = z.infer<typeof VersionSmokeResponseSchema>;

export const ReleaseRunsListQuerySchema = z.object({
  workflow: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  trainId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ReleaseRunsListQuery = z.infer<typeof ReleaseRunsListQuerySchema>;

export const ReleaseRunsListResponseSchema = z.object({
  runs: z.array(ReleaseCiRunRecordSchema),
  source: z.enum(['db', 'file-cache']),
});
export type ReleaseRunsListResponse = z.infer<typeof ReleaseRunsListResponseSchema>;

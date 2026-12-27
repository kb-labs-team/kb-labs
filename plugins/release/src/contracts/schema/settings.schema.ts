/**
 * @module @kb-labs/release/contracts/schema/settings
 * Zod schemas and wire types for repo-agnostic Release Settings and
 * GitHub Actions workflow discovery.
 *
 * Zero credentials are ever accepted or returned by these contracts.
 */

import { z } from 'zod';
import {
  CfrScopeSchema,
  ReliabilityChannelSchema,
  ReliabilityWorkflowMappingSchema,
  ReleaseOperationSchema,
  ReleaseTrackSchema,
  type CfrScope,
} from './reliability.schema.js';

export { CfrScopeSchema, type CfrScope };

export const GitHubRepoSlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

export const ReleaseSettingsChannelsSchema = z.object({
  stableTag: z.string().min(1).default('latest'),
  canaryTag: z.string().min(1).default('canary'),
  requireApproval: z.boolean().default(true),
  requireSmokeBeforePromote: z.boolean().default(false),
});
export type ReleaseSettingsChannels = z.infer<typeof ReleaseSettingsChannelsSchema>;

export const ReleaseSettingsReliabilitySchema = z.object({
  minSampleSize: z.number().int().min(1).max(100).default(5),
  staleAfterHours: z.number().int().min(1).max(720).default(24),
  maxSyncRuns: z.number().int().min(5).max(100).default(60),
  maxJobDetailFetches: z.number().int().min(0).max(100).default(40),
  cfrScope: CfrScopeSchema.default('production'),
  eligibleRerunJobs: z.array(z.string().min(1)).default([]),
  workflowMappings: z.array(ReliabilityWorkflowMappingSchema).default([]),
});
export type ReleaseSettingsReliability = z.infer<typeof ReleaseSettingsReliabilitySchema>;

export const ReleaseSettingsSchema = z.object({
  repository: GitHubRepoSlugSchema.optional(),
  platformPackage: z.string().min(1).optional(),
  promoteWorkflow: z.string().min(1).optional(),
  smokeWorkflow: z.string().min(1).optional(),
  candidateWorkflow: z.string().min(1).optional(),
  channels: ReleaseSettingsChannelsSchema.default(() => ({
    stableTag: 'latest',
    canaryTag: 'canary',
    requireApproval: true,
    requireSmokeBeforePromote: false,
  })),
  reliability: ReleaseSettingsReliabilitySchema.default(() => ({
    minSampleSize: 5,
    staleAfterHours: 24,
    maxSyncRuns: 60,
    maxJobDetailFetches: 40,
    cfrScope: 'production' as const,
    eligibleRerunJobs: [],
    workflowMappings: [],
  })),
});
export type ReleaseSettings = z.infer<typeof ReleaseSettingsSchema>;

export const ReleaseSettingsReadinessSchema = z.object({
  githubAuthAvailable: z.boolean(),
  documentDatabaseAvailable: z.boolean(),
});
export type ReleaseSettingsReadiness = z.infer<typeof ReleaseSettingsReadinessSchema>;

export const ReleaseCheckSummaryItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  optional: z.boolean().optional(),
  blocking: z.boolean().optional(),
  disabled: z.boolean().optional(),
});
export type ReleaseCheckSummaryItem = z.infer<typeof ReleaseCheckSummaryItemSchema>;

export const ReleaseFlowSummaryItemSchema = z.object({
  id: z.string().min(1),
  tagPattern: z.string().min(1).optional(),
  versioningStrategy: z.enum(['lockstep', 'independent', 'adaptive']).optional(),
  checksCount: z.number().int().min(0),
});
export type ReleaseFlowSummaryItem = z.infer<typeof ReleaseFlowSummaryItemSchema>;

export const ReleaseSettingsResponseSchema = z.object({
  settings: ReleaseSettingsSchema,
  detectedRepo: z.string().min(1).nullable(),
  readiness: ReleaseSettingsReadinessSchema,
  updatedAt: z.string().min(1).nullable(),
  checksSummary: z.array(ReleaseCheckSummaryItemSchema),
  flowsSummary: z.array(ReleaseFlowSummaryItemSchema),
});
export type ReleaseSettingsResponse = z.infer<typeof ReleaseSettingsResponseSchema>;

export const DiscoverWorkflowsRequestSchema = z.object({
  repo: GitHubRepoSlugSchema.optional(),
});
export type DiscoverWorkflowsRequest = z.infer<typeof DiscoverWorkflowsRequestSchema>;

export const DiscoveredWorkflowItemSchema = z.object({
  id: z.number().int().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  state: z.string().min(1),
  suggestedOperation: ReleaseOperationSchema,
  suggestedTrack: ReleaseTrackSchema,
  suggestedChannel: ReliabilityChannelSchema,
});
export type DiscoveredWorkflowItem = z.infer<typeof DiscoveredWorkflowItemSchema>;

export const DiscoverWorkflowsResponseSchema = z.object({
  repo: GitHubRepoSlugSchema,
  workflows: z.array(DiscoveredWorkflowItemSchema),
});
export type DiscoverWorkflowsResponse = z.infer<typeof DiscoverWorkflowsResponseSchema>;

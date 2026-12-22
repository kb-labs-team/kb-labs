/**
 * MCP / Agent tool registry for the Unified Release Train.
 *
 * Agents may freely invoke read-only / rehearsal tools (`release_train_plan`,
 * `release_train_changelog`, `release_train_dry_run`, `release_train_status`).
 * Mutating tools (`release_train_run`, `release_train_resume`,
 * `release_train_rollback`) strictly require an explicit human approval payload
 * whose canonical digest matches `{ planSha256, commit, channel, versions }`.
 */

import { execFileSync } from 'node:child_process';
import type { ILLM, ILogger } from '@kb-labs/sdk';
import {
  TrainChangelogQuerySchema,
  TrainIdSchema,
  TrainPlanRequestSchema,
  TrainRollbackRequestSchema,
  TrainRunRequestSchema,
} from '../contracts/schema/train.schema.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  dryRunReleaseTrain,
  generateTrainChangelog,
  getReleaseTrainStatus,
  loadTrainCheckpoint,
  loadTrainManifest,
  planReleaseTrain,
  resumeReleaseTrain,
  rollbackReleaseTrain,
  runReleaseTrain,
} from '../core/train/index.js';

export type ReleaseTrainMcpToolName =
  | 'release_train_plan'
  | 'release_train_changelog'
  | 'release_train_dry_run'
  | 'release_train_status'
  | 'release_train_run'
  | 'release_train_resume'
  | 'release_train_rollback';

export interface ReleaseTrainMcpContext {
  repoRoot: string;
  logger?: ILogger;
  llm?: ILLM;
}

export interface ReleaseTrainMcpToolSpec {
  name: ReleaseTrainMcpToolName;
  description: string;
  mutating: boolean;
  requiresHumanApproval: boolean;
  commandPath: string;
  execute: (ctx: ReleaseTrainMcpContext, input: unknown) => Promise<unknown>;
}

const resolveCommit = (repoRoot: string, commit?: string): string =>
  commit ??
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf-8' }).trim();

export const RELEASE_TRAIN_MCP_TOOLS: readonly ReleaseTrainMcpToolSpec[] = [
  {
    name: 'release_train_plan',
    description:
      'Build a 4-track release train plan (platform, 8 GHCR images, macOS native, changed-only Marketplace) with breaking-change overrides and compatibility matrix.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release train plan',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const input = TrainPlanRequestSchema.parse(rawInput);
      return planReleaseTrain({
        ...input,
        commit: resolveCommit(ctx.repoRoot, input.commit),
        repoRoot: ctx.repoRoot,
      });
    },
  },
  {
    name: 'release_train_changelog',
    description:
      'Generate deterministic Markdown + JSON changelog with Breaking Changes, Compatibility Matrix, and frozen changelogSha256.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release train changelog show',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const trainId = TrainIdSchema.parse(record.trainId ?? record.plan);
      const query = TrainChangelogQuerySchema.parse(record);
      const plan = loadTrainManifest(ctx.repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }
      return generateTrainChangelog({
        plan,
        repoRoot: ctx.repoRoot,
        from: query.from,
        to: query.to,
        template: query.template,
        locale: query.locale,
        useLlm: query.useLlm,
        llm: ctx.llm,
        logger: ctx.logger,
        breakingChanges: query.breakingChanges,
      });
    },
  },
  {
    name: 'release_train_dry_run',
    description:
      'Rehearse all 4 release train tracks in strictly non-mutating mode with zero credentials.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release train dry run',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const trainId = TrainIdSchema.parse(record.trainId ?? record.plan);
      const plan = loadTrainManifest(ctx.repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }
      return dryRunReleaseTrain({ plan, repoRoot: ctx.repoRoot, logger: ctx.logger });
    },
  },
  {
    name: 'release_train_status',
    description: 'Get read-only status and 4-track summary for a release train.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release train status',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const trainId = TrainIdSchema.parse(record.trainId ?? record.plan);
      return getReleaseTrainStatus(ctx.repoRoot, trainId);
    },
  },
  {
    name: 'release_train_run',
    description:
      'Execute an approved release train. Requires explicit human approval digest matching { planSha256, commit, channel, versions }.',
    mutating: true,
    requiresHumanApproval: true,
    commandPath: 'release train run',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const trainId = TrainIdSchema.parse(record.trainId ?? record.plan);
      const { approval } = TrainRunRequestSchema.parse(record);
      const plan = loadTrainManifest(ctx.repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }
      return runReleaseTrain({ plan, approval, repoRoot: ctx.repoRoot, logger: ctx.logger });
    },
  },
  {
    name: 'release_train_resume',
    description:
      'Idempotently resume a release train from checkpoint. Requires explicit human approval digest matching planSha256.',
    mutating: true,
    requiresHumanApproval: true,
    commandPath: 'release train resume run',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const trainId = TrainIdSchema.parse(record.trainId ?? record.plan);
      const { approval } = TrainRunRequestSchema.parse(record);
      const plan = loadTrainManifest(ctx.repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }
      const checkpoint = loadTrainCheckpoint(ctx.repoRoot, trainId);
      if (!checkpoint) {
        throw new ReleaseTrainError(
          'TRAIN_CHECKPOINT_NOT_FOUND',
          `No execution checkpoint found for release train "${trainId}".`,
        );
      }
      return resumeReleaseTrain({
        plan,
        checkpoint,
        approval,
        repoRoot: ctx.repoRoot,
        logger: ctx.logger,
      });
    },
  },
  {
    name: 'release_train_rollback',
    description:
      'Restore previous channel pointers and record a rollback receipt without mutating published versions. Requires explicit human approval digest matching planSha256.',
    mutating: true,
    requiresHumanApproval: true,
    commandPath: 'release train rollback',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const trainId = TrainIdSchema.parse(record.trainId ?? record.plan);
      const { approval, reason, requestedBy } = TrainRollbackRequestSchema.parse(record);
      const plan = loadTrainManifest(ctx.repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }
      return rollbackReleaseTrain({
        plan,
        approval,
        reason,
        requestedBy,
        repoRoot: ctx.repoRoot,
        logger: ctx.logger,
      });
    },
  },
] as const;

export function getReleaseTrainMcpTool(name: ReleaseTrainMcpToolName): ReleaseTrainMcpToolSpec {
  const tool = RELEASE_TRAIN_MCP_TOOLS.find((entry) => entry.name === name);
  if (!tool) {
    throw new ReleaseTrainError('TRAIN_MCP_TOOL_NOT_FOUND', `Unknown MCP tool "${name}".`);
  }
  return tool;
}

export async function invokeReleaseTrainMcpTool(
  name: ReleaseTrainMcpToolName,
  ctx: ReleaseTrainMcpContext,
  input: unknown,
): Promise<unknown> {
  return getReleaseTrainMcpTool(name).execute(ctx, input);
}

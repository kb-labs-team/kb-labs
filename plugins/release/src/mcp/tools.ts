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
  ReleaseRunsListQuerySchema,
  TrainChangelogQuerySchema,
  TrainIdSchema,
  TrainPlanRequestSchema,
  TrainRollbackRequestSchema,
  TrainRunRequestSchema,
  VersionParamsSchema,
  VersionPromoteRequestSchema,
  VersionSmokeRequestSchema,
  VersionsListQuerySchema,
  VersionsSyncRequestSchema,
} from '../contracts/index.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  dispatchVersionPromote,
  dispatchVersionSmoke,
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
import { listChannelPointers, listCiRuns, listPublishedVersions } from '../core/versions-db.js';
import { syncPublishedVersions } from '../core/versions-sync.js';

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

// ── Control Plane: Published Versions & CI Runs MCP Tools ───────────────────

export type ReleaseVersionsMcpToolName =
  | 'release_versions_list'
  | 'release_versions_sync'
  | 'release_runs_list'
  | 'release_version_smoke'
  | 'release_version_promote';

export type ReleaseControlPlaneMcpToolName =
  | ReleaseTrainMcpToolName
  | ReleaseVersionsMcpToolName;

export interface ReleaseVersionsMcpToolSpec {
  name: ReleaseVersionsMcpToolName;
  description: string;
  mutating: boolean;
  requiresHumanApproval: boolean;
  commandPath: string;
  execute: (ctx: ReleaseTrainMcpContext, input: unknown) => Promise<unknown>;
}

export const RELEASE_VERSIONS_MCP_TOOLS: readonly ReleaseVersionsMcpToolSpec[] = [
  {
    name: 'release_versions_list',
    description:
      'List synced published platform versions and channel pointers (stable, canary, rc, candidate) from the release store.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release versions list',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const query = VersionsListQuerySchema.parse(rawInput ?? {});
      const storeOpts = { repoRoot: ctx.repoRoot };
      const [verRes, chanRes] = await Promise.all([
        listPublishedVersions(storeOpts, query),
        listChannelPointers(storeOpts),
      ]);
      return {
        versions: verRes.versions,
        channels: chanRes.pointers,
        syncedAt: verRes.syncedAt,
        source: verRes.source,
      };
    },
  },
  {
    name: 'release_versions_sync',
    description:
      'Sync published versions, channel pointers, and GitHub Actions release runs from npm, GitHub Releases, and Actions.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release versions update',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const input = VersionsSyncRequestSchema.parse(rawInput ?? {});
      return syncPublishedVersions(input, { repoRoot: ctx.repoRoot });
    },
  },
  {
    name: 'release_runs_list',
    description:
      'List tracked GitHub Actions release workflow runs from the release store.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release runs list',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const query = ReleaseRunsListQuerySchema.parse(rawInput ?? {});
      return listCiRuns({ repoRoot: ctx.repoRoot }, query);
    },
  },
  {
    name: 'release_version_smoke',
    description:
      'Dispatch non-mutating public registry smoke check (release-public-canary.yml) for a published version.',
    mutating: false,
    requiresHumanApproval: false,
    commandPath: 'release versions validate',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const { version } = VersionParamsSchema.parse({ version: record['version'] });
      const req = VersionSmokeRequestSchema.parse(record);
      return dispatchVersionSmoke({ ...req, version }, { store: { repoRoot: ctx.repoRoot } });
    },
  },
  {
    name: 'release_version_promote',
    description:
      'Dispatch approval-bound promotion workflow (release-deliver-candidate.yml) for a candidate version. Requires explicit human approval.',
    mutating: true,
    requiresHumanApproval: true,
    commandPath: 'release versions publish',
    async execute(ctx, rawInput) {
      assertNoCredentialFields(rawInput);
      const record = (rawInput ?? {}) as Record<string, unknown>;
      const { version } = VersionParamsSchema.parse({ version: record['version'] });
      if (!record['approval']) {
        throw new ReleaseTrainError(
          'RELEASE_APPROVAL_REQUIRED',
          'Explicit human approval is required to promote a release version.',
        );
      }
      const req = VersionPromoteRequestSchema.parse(record);
      return dispatchVersionPromote({ ...req, version }, { store: { repoRoot: ctx.repoRoot } });
    },
  },
] as const;

export const RELEASE_CONTROL_PLANE_MCP_TOOLS = [
  ...RELEASE_TRAIN_MCP_TOOLS,
  ...RELEASE_VERSIONS_MCP_TOOLS,
] as const;

export async function invokeReleaseControlPlaneMcpTool(
  name: ReleaseControlPlaneMcpToolName,
  ctx: ReleaseTrainMcpContext,
  input: unknown,
): Promise<unknown> {
  const tool = RELEASE_CONTROL_PLANE_MCP_TOOLS.find((entry) => entry.name === name);
  if (!tool) {
    throw new ReleaseTrainError('TRAIN_MCP_TOOL_NOT_FOUND', `Unknown MCP tool "${name}".`);
  }
  return tool.execute(ctx, input);
}

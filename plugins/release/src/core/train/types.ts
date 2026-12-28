/**
 * Internal and re-exported types for the Unified Release Train core.
 * Contract schemas and wire types live in `src/contracts/schema/train.schema.ts`.
 */

import type { ILogger, ILLM } from '@kb-labs/sdk';
import type {
  BreakingChangeEntry,
  BreakingChangeOverride,
  CompatibilityClassification,
  CompatibilityMatrix,
  MarketplaceCandidateInput,
  ReleaseTrainApproval,
  ReleaseTrainCheckpoint,
  ReleaseTrainManifest,
  ReleaseTrainRollbackReceipt,
  RollbackConfirmationStatus,
  TrackExecutionResult,
  TrainChannel,
  TrainChangelogOutput,
  TrainDryRunOutput,
  TrainRunOutput,
  TrainStatusOutput,
  TrainTrackKind,
} from '../../contracts/schema/train.schema.js';

export type {
  BreakingChangeEntry,
  BreakingChangeOverride,
  CompatibilityClassification,
  CompatibilityMatrix,
  MarketplaceCandidateInput,
  ReleaseTrainApproval,
  ReleaseTrainCheckpoint,
  ReleaseTrainManifest,
  ReleaseTrainRollbackReceipt,
  RollbackConfirmationStatus,
  TrackExecutionResult,
  TrainChannel,
  TrainChangelogOutput,
  TrainDryRunOutput,
  TrainRunOutput,
  TrainStatusOutput,
  TrainTrackKind,
};

export interface CommitSummaryInput {
  sha: string;
  header?: string;
  subject: string;
  body?: string;
  scope?: string;
  type?: string;
  breaking?: Array<{ summary: string; notes?: string }>;
  filesChanged?: string[];
  target?: string;
}

export interface PlanReleaseTrainInput {
  channel: TrainChannel;
  version: string;
  sdkVersion?: string;
  commit: string;
  previousTrainId?: string;
  previousCommit?: string;
  buildNumber?: number;
  images?: string[];
  nativeAssets?: string[];
  marketplace?: MarketplaceCandidateInput[];
  previousPointers?: Record<string, string>;
  commits?: CommitSummaryInput[];
  semverBumps?: Array<{ target: string; bump: 'patch' | 'minor' | 'major' | 'none'; reason?: string }>;
  breakingChanges?: BreakingChangeOverride[];
  registry?: string;
  repoRoot?: string;
  now?: Date;
}

export interface GenerateTrainChangelogInput {
  plan: ReleaseTrainManifest;
  repoRoot?: string;
  gitCwd?: string;
  from?: string;
  to?: string;
  template?: string;
  locale?: 'en' | 'ru';
  useLlm?: boolean;
  llm?: ILLM;
  logger?: ILogger;
  commits?: CommitSummaryInput[];
  breakingChanges?: BreakingChangeOverride[];
}

export interface TrackExecutionContext {
  plan: ReleaseTrainManifest;
  dryRun: boolean;
  /** Always false on dry-run; live execution reads credentials only in protected runners. */
  credentialsAllowed: boolean;
  /** Safe track flags enforced by the orchestrator. */
  flags: {
    dryRun: boolean;
    pushImages: boolean;
    uploadRelease: boolean;
    deliverCanary: boolean;
  };
  logger?: ILogger;
}

export interface TrackExecutorResult {
  status: 'completed' | 'pending' | 'simulated' | 'skipped';
  digest?: string;
  actions: string[];
  /** True when CI built a candidate but final channel delivery/promotion has not yet been verified. */
  requiresPromotion?: boolean;
}

export type TrackExecutor = (ctx: TrackExecutionContext) => Promise<TrackExecutorResult>;

export type TrainTrackExecutors = Partial<Record<TrainTrackKind, TrackExecutor>>;

export interface DryRunReleaseTrainInput {
  plan: ReleaseTrainManifest;
  executors?: TrainTrackExecutors;
  repoRoot?: string;
  logger?: ILogger;
}

export interface RunReleaseTrainInput {
  plan: ReleaseTrainManifest;
  approval?: ReleaseTrainApproval;
  executors?: TrainTrackExecutors;
  checkpoint?: ReleaseTrainCheckpoint | null;
  repoRoot?: string;
  logger?: ILogger;
  now?: Date;
}

export interface ResumeReleaseTrainInput {
  plan: ReleaseTrainManifest;
  approval?: ReleaseTrainApproval;
  checkpoint: ReleaseTrainCheckpoint;
  executors?: TrainTrackExecutors;
  repoRoot?: string;
  logger?: ILogger;
  now?: Date;
}

export type PointerRestorer = (
  pointerKey: string,
  restoreTo: string,
  plan: ReleaseTrainManifest,
) => Promise<{ restored: boolean }>;

export type ReleaseDomainEventPublisher = (event: {
  type: 'release.rolled_back';
  version: 1;
  requestKey: string;
  subject?: string;
  data: Record<string, unknown>;
}) => Promise<unknown>;

export interface RollbackReleaseTrainInput {
  plan: ReleaseTrainManifest;
  approval?: ReleaseTrainApproval;
  reason: string;
  requestedBy: string;
  pointerRestorer?: PointerRestorer;
  domainEventPublisher?: ReleaseDomainEventPublisher;
  repoRoot?: string;
  logger?: ILogger;
  now?: Date;
}

export class ReleaseTrainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ReleaseTrainError';
    this.code = code;
  }
}

export const TRAIN_EXECUTION_ORDER: readonly TrainTrackKind[] = [
  'marketplace',
  'images',
  'native',
  'platform',
] as const;

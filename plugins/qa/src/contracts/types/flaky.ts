export interface SnapshotGit {
  commit: string;
  branch: string;
  message: string;
}

export interface SnapshotMeta {
  id: string;
  timestamp: string;
  git?: SnapshotGit;
  durationMs: number;
  runContext?: Record<string, unknown>;
}

export type E2eErrorCategory = 'infra-timeout' | 'assertion-race' | 'ws-flake' | 'unknown';

export interface E2eCaseAttempt {
  status: 'passed' | 'failed';
  retry: number;
  durationMs: number;
  errorCategory?: E2eErrorCategory;
  errorMessage?: string;
}

/** Pointer to a per-run CI dossier; raw logs remain in CI artifacts. */
export interface E2eEvidenceRef {
  runId: string;
  path: string;
  summaryPath?: string;
  manifestPath?: string;
}

export interface E2eCaseResult {
  suite: string;
  spec: string;
  testId: string;
  title: string;
  outcome: 'passed' | 'flaky' | 'failed' | 'skipped';
  attempts: E2eCaseAttempt[];
  evidence?: E2eEvidenceRef;
}

export interface E2eFlakySnapshot extends SnapshotMeta {
  kind: 'e2e-flaky';
  cases: E2eCaseResult[];
}

export interface CaseHistoryEntry {
  timestamp: string;
  gitCommit: string;
  status: 'passed' | 'flaky' | 'failed' | 'skipped';
  retries: number;
  errorCategory?: E2eErrorCategory;
  errorMessage?: string;
}

export interface CaseTimeline {
  caseKey: string;
  suite: string;
  spec: string;
  testId: string;
  title: string;
  history: CaseHistoryEntry[];
  flakyScore: number;
  currentStreak: { status: 'passing' | 'failing'; count: number };
  firstFailure?: string;
}

export interface FlakyOverviewEntry {
  case: string;
  flakyScore: number;
  streak: string;
  category: E2eErrorCategory;
}

export interface FlakyOverviewDelta {
  new: string[];
  fixed: string[];
  unchanged: string[];
}

export interface FlakyOverview {
  window: number;
  runsAnalyzed: number;
  totalCases: number;
  flakyCases: number;
  delta: FlakyOverviewDelta;
  byCategory: Record<E2eErrorCategory, number>;
  top: FlakyOverviewEntry[];
}

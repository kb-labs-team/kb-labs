import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ShellAPI } from '@kb-labs/sdk';
import {
  HISTORY_MAX_ENTRIES,
  PATHS,
  TRENDS_WINDOW,
  type CaseHistoryEntry,
  type CaseTimeline,
  type E2eCaseResult,
  type E2eErrorCategory,
  type E2eFlakySnapshot,
  type FlakyOverview,
  type FlakyOverviewEntry,
  type SnapshotGit,
} from '../../contracts/index.js';

export async function captureGit(shell: ShellAPI, cwd: string): Promise<SnapshotGit | undefined> {
  try {
    const [commitRes, branchRes, messageRes] = await Promise.all([
      shell.exec('git', ['rev-parse', '--short', 'HEAD'], { cwd, throwOnError: false }),
      shell.exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, throwOnError: false }),
      shell.exec('git', ['log', '-1', '--format=%s'], { cwd, throwOnError: false }),
    ]);
    if (!commitRes.ok) {
      return undefined;
    }
    return {
      commit: commitRes.stdout.trim(),
      branch: branchRes.stdout.trim() || 'HEAD',
      message: messageRes.stdout.trim(),
    };
  } catch {
    return undefined;
  }
}

export class FlakySnapshotStore {
  private readonly rootDir: string;
  private readonly maxEntries: number;

  constructor(rootDir: string, maxEntries = HISTORY_MAX_ENTRIES) {
    this.rootDir = rootDir;
    this.maxEntries = maxEntries;
  }

  loadE2eFlakyHistory(): E2eFlakySnapshot[] {
    const filePath = join(this.rootDir, PATHS.SNAPSHOTS_E2E_FLAKY);
    if (!existsSync(filePath)) {
      return [];
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as E2eFlakySnapshot[]) : [];
    } catch {
      return [];
    }
  }

  saveE2eFlaky(
    cases: E2eCaseResult[],
    durationMs: number,
    git?: SnapshotGit,
    runContext?: Record<string, unknown>,
  ): E2eFlakySnapshot {
    const snap: E2eFlakySnapshot = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      durationMs,
      ...(git ? { git } : {}),
      ...(runContext ? { runContext } : {}),
      kind: 'e2e-flaky',
      cases,
    };
    const history = this.loadE2eFlakyHistory();
    history.push(snap);
    while (history.length > this.maxEntries) {
      history.shift();
    }
    const targetPath = join(this.rootDir, PATHS.SNAPSHOTS_E2E_FLAKY);
    const dir = dirname(targetPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(targetPath, JSON.stringify(history, null, 2));
    return snap;
  }

  latestE2eFlaky(): E2eFlakySnapshot | null {
    const history = this.loadE2eFlakyHistory();
    return history.length > 0 ? history[history.length - 1]! : null;
  }
}

export function caseKeyOf(caseResult: Pick<E2eCaseResult, 'suite' | 'spec' | 'testId'>): string {
  return `${caseResult.suite}/${caseResult.spec}#${caseResult.testId}`;
}

function lastErrorOf(caseResult: E2eCaseResult): { category?: E2eErrorCategory; message?: string } {
  const failedAttempt = [...caseResult.attempts].reverse().find((a) => a.status === 'failed');
  return { category: failedAttempt?.errorCategory, message: failedAttempt?.errorMessage };
}

export function buildCaseTimeline(
  history: E2eFlakySnapshot[],
  caseKey: string,
): CaseTimeline | null {
  const entries: CaseHistoryEntry[] = [];
  let suite = '';
  let spec = '';
  let testId = '';
  let title = '';

  for (const snap of [...history].reverse()) {
    const match = snap.cases.find((c) => caseKeyOf(c) === caseKey);
    if (!match) {
      continue;
    }
    suite = match.suite;
    spec = match.spec;
    testId = match.testId;
    title = match.title;
    const { category, message } = lastErrorOf(match);
    entries.push({
      timestamp: snap.timestamp,
      gitCommit: snap.git?.commit ?? 'unknown',
      status: match.outcome,
      retries: match.attempts.length > 0 ? match.attempts.length - 1 : 0,
      errorCategory: category,
      errorMessage: message,
    });
  }

  if (entries.length === 0) {
    return null;
  }

  const nonSkipped = entries.filter((e) => e.status !== 'skipped');
  let flips = 0;
  for (let i = 1; i < nonSkipped.length; i += 1) {
    if (nonSkipped[i]!.status !== nonSkipped[i - 1]!.status) {
      flips += 1;
    }
  }
  const flakyScore =
    nonSkipped.length > 1
      ? Math.round((flips / (nonSkipped.length - 1)) * 100) / 100
      : 0;

  const latest = nonSkipped[0];
  let streakStatus: 'passing' | 'failing' = 'passing';
  let streakCount = 0;
  if (latest) {
    streakStatus = latest.status === 'failed' ? 'failing' : 'passing';
    streakCount = 1;
    for (let i = 1; i < nonSkipped.length; i += 1) {
      const s = nonSkipped[i]!.status === 'failed' ? 'failing' : 'passing';
      if (s !== streakStatus) {
        break;
      }
      streakCount += 1;
    }
  }

  let firstFailure: string | undefined;
  for (const entry of [...entries].reverse()) {
    if (entry.status === 'failed' || entry.status === 'flaky') {
      firstFailure = entry.timestamp;
      break;
    }
  }

  return {
    caseKey,
    suite,
    spec,
    testId,
    title,
    history: entries,
    flakyScore,
    currentStreak: { status: streakStatus, count: streakCount },
    firstFailure,
  };
}

export function analyzeFlakyCases(
  history: E2eFlakySnapshot[],
  window: number = TRENDS_WINDOW,
): FlakyOverview {
  const windowSnaps = history.slice(-window);
  if (windowSnaps.length === 0) {
    return {
      window,
      runsAnalyzed: 0,
      totalCases: 0,
      flakyCases: 0,
      delta: { new: [], fixed: [], unchanged: [] },
      byCategory: { 'infra-timeout': 0, 'assertion-race': 0, 'ws-flake': 0, unknown: 0 },
      top: [],
    };
  }

  const caseKeys = new Set<string>();
  for (const snap of windowSnaps) {
    for (const c of snap.cases) {
      caseKeys.add(caseKeyOf(c));
    }
  }

  const byCategory: Record<E2eErrorCategory, number> = {
    'infra-timeout': 0,
    'assertion-race': 0,
    'ws-flake': 0,
    unknown: 0,
  };
  const flakyEntries: FlakyOverviewEntry[] = [];
  const flakyNowKeys = new Set<string>();

  for (const key of caseKeys) {
    const timeline = buildCaseTimeline(windowSnaps, key);
    if (!timeline || timeline.flakyScore === 0) {
      continue;
    }
    flakyNowKeys.add(key);
    const category = timeline.history[0]?.errorCategory ?? 'unknown';
    byCategory[category] += 1;
    flakyEntries.push({
      case: key,
      flakyScore: timeline.flakyScore,
      streak: `${timeline.currentStreak.status} x${timeline.currentStreak.count}`,
      category,
    });
  }

  flakyEntries.sort((a, b) => b.flakyScore - a.flakyScore);

  const previousSnaps = history.slice(-2 * window, -window);
  const previousCaseKeys = new Set<string>();
  for (const snap of previousSnaps) {
    for (const c of snap.cases) {
      previousCaseKeys.add(caseKeyOf(c));
    }
  }
  const flakyPreviousKeys = new Set<string>();
  for (const key of previousCaseKeys) {
    const timeline = buildCaseTimeline(previousSnaps, key);
    if (timeline && timeline.flakyScore > 0) {
      flakyPreviousKeys.add(key);
    }
  }

  const delta = {
    new: [...flakyNowKeys].filter((k) => !flakyPreviousKeys.has(k)),
    fixed: [...flakyPreviousKeys].filter((k) => !flakyNowKeys.has(k)),
    unchanged: [...flakyNowKeys].filter((k) => flakyPreviousKeys.has(k)),
  };

  return {
    window,
    runsAnalyzed: windowSnaps.length,
    totalCases: caseKeys.size,
    flakyCases: flakyNowKeys.size,
    delta,
    byCategory,
    top: flakyEntries.slice(0, 20),
  };
}

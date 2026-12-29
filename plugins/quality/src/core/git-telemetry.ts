import { posix as pathPosix } from 'node:path';
import {
  QUALITY_SCAN_LIMITS,
  type FileRole,
  type HotspotFileEntry,
  type HotspotHistoryPoint,
  type QualityPolicy,
  type QualityTrendPoint,
  type QualityWindow,
} from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';
import { matchZoneForPath } from './polyglot-imports.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { classifyFileRole, detectLanguage, type ScannedWorkspaceFile } from './scanner.js';

export interface NumstatFileDelta {
  oldPath: string;
  newPath: string;
  added: number;
  deleted: number;
}

export interface ParsedGitCommit {
  sha: string;
  timestampSec: number;
  subject: string;
  isFix: boolean;
  files: NumstatFileDelta[];
}

export interface FileChurnStats {
  commits: number;
  fixCommits: number;
  linesAdded: number;
  linesDeleted: number;
  netDelta: number;
}

export interface GitTelemetryResult {
  isShallowRepo: boolean;
  headSha?: string;
  branch?: string;
  availableCommitsInWindow: number;
  churnByFile: Map<string, FileChurnStats>;
  churn30dByFile: Map<string, FileChurnStats>;
  trends: QualityTrendPoint[];
  fileHistories: Map<string, HotspotHistoryPoint[]>;
  deltas: {
    prodLinesDelta: number | null;
    testLinesDelta: number | null;
    filesOverBudgetDelta: number | null;
    testToProdRatioDelta: number | null;
    zoneDeltas: Map<string, number>;
    languageDeltas: Map<string, number>;
  };
}

const FIX_COMMIT_RE = /^(?:fix|hotfix|revert)(?:\([^)]+\))?!?:|\b(?:bugfix|hotfix|fix)\b/i;

const WINDOW_SECONDS: Record<QualityWindow, number> = {
  '7d': 7 * 86_400,
  '30d': 30 * 86_400,
  '90d': 90 * 86_400,
};

/**
 * Expands Git `--numstat -M` rename path expressions:
 *   - `pkg/{old.ts => new.ts}` -> `{ oldPath: 'pkg/old.ts', newPath: 'pkg/new.ts' }`
 *   - `old/file.ts => new/file.ts` -> `{ oldPath: 'old/file.ts', newPath: 'new/file.ts' }`
 *   - `plain/file.ts` -> `{ oldPath: 'plain/file.ts', newPath: 'plain/file.ts' }`
 */
export function parseNumstatPathSpec(rawSpec: string): { oldPath: string; newPath: string } {
  const spec = rawSpec.trim();
  const braceStart = spec.indexOf('{');
  const braceEnd = braceStart >= 0 ? spec.indexOf('}', braceStart) : -1;

  if (braceStart >= 0 && braceEnd > braceStart) {
    const inside = spec.slice(braceStart + 1, braceEnd);
    const arrowIdx = inside.indexOf(' => ');
    if (arrowIdx >= 0) {
      const prefix = spec.slice(0, braceStart);
      const suffix = spec.slice(braceEnd + 1);
      const oldMid = inside.slice(0, arrowIdx);
      const newMid = inside.slice(arrowIdx + 4);
      const oldJoined = toPosixPath(pathPosix.normalize(`${prefix}${oldMid}${suffix}`));
      const newJoined = toPosixPath(pathPosix.normalize(`${prefix}${newMid}${suffix}`));
      return { oldPath: oldJoined, newPath: newJoined };
    }
  }

  const arrowIdx = spec.indexOf(' => ');
  if (arrowIdx >= 0) {
    return {
      oldPath: toPosixPath(spec.slice(0, arrowIdx)),
      newPath: toPosixPath(spec.slice(arrowIdx + 4)),
    };
  }

  const clean = toPosixPath(spec);
  return { oldPath: clean, newPath: clean };
}

export function parseGitNumstatLog(stdout: string): ParsedGitCommit[] {
  const commits: ParsedGitCommit[] = [];
  if (!stdout.trim()) {
    return commits;
  }

  let current: ParsedGitCommit | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) {
      continue;
    }

    if (line.startsWith('commit:')) {
      const rest = line.slice('commit:'.length);
      const firstPipe = rest.indexOf('|');
      const secondPipe = firstPipe >= 0 ? rest.indexOf('|', firstPipe + 1) : -1;
      if (firstPipe > 0 && secondPipe > firstPipe) {
        const sha = rest.slice(0, firstPipe).trim();
        const ts = Number.parseInt(rest.slice(firstPipe + 1, secondPipe), 10);
        const subject = rest.slice(secondPipe + 1).trim();
        current = {
          sha,
          timestampSec: Number.isFinite(ts) ? ts : Math.floor(Date.now() / 1000),
          subject,
          isFix: FIX_COMMIT_RE.test(subject),
          files: [],
        };
        commits.push(current);
      }
      continue;
    }

    if (!current) {
      continue;
    }

    const parts = line.split('\t');
    if (parts.length < 3) {
      continue;
    }
    const [addedStr, deletedStr, ...pathParts] = parts;
    if (addedStr === '-' || deletedStr === '-') {
      continue;
    }
    const added = Number.parseInt(addedStr ?? '0', 10);
    const deleted = Number.parseInt(deletedStr ?? '0', 10);
    if (!Number.isFinite(added) || !Number.isFinite(deleted)) {
      continue;
    }
    const { oldPath, newPath } = parseNumstatPathSpec(pathParts.join('\t'));
    if (!newPath && !oldPath) {
      continue;
    }
    current.files.push({ oldPath, newPath, added, deleted });
  }

  return commits;
}

function formatTrendLabel(timestampSec: number, sha: string): string {
  const iso = new Date(timestampSec * 1000).toISOString();
  return `${iso.slice(5, 10)} ${sha.slice(0, 7)}`;
}

function computeChurnForWindow(commits: ParsedGitCommit[]): Map<string, FileChurnStats> {
  const statsByCurrentPath = new Map<string, FileChurnStats>();
  // Track rename chain from newest path backwards: historicalPath -> modernPath
  const modernPathAlias = new Map<string, string>();

  for (const commit of commits) {
    for (const delta of commit.files) {
      const modernPath = modernPathAlias.get(delta.newPath) ?? delta.newPath;
      if (delta.oldPath !== delta.newPath) {
        modernPathAlias.set(delta.oldPath, modernPath);
      }
      const existing = statsByCurrentPath.get(modernPath) ?? {
        commits: 0,
        fixCommits: 0,
        linesAdded: 0,
        linesDeleted: 0,
        netDelta: 0,
      };
      existing.commits += 1;
      if (commit.isFix) {
        existing.fixCommits += 1;
      }
      existing.linesAdded += delta.added;
      existing.linesDeleted += delta.deleted;
      existing.netDelta = existing.linesAdded - existing.linesDeleted;
      statsByCurrentPath.set(modernPath, existing);
    }
  }

  return statsByCurrentPath;
}

interface ReconstructedFileState {
  lines: number;
  role: FileRole;
  zoneId: string;
  language: string;
  budgetWarn: number;
  modernPath: string;
}

export async function collectGitTelemetry(
  env: QualityExecutionEnv,
  isGitRepo: boolean,
  files: ScannedWorkspaceFile[],
  policy: QualityPolicy,
  window: QualityWindow,
): Promise<GitTelemetryResult> {
  const emptyResult: GitTelemetryResult = {
    isShallowRepo: false,
    availableCommitsInWindow: 0,
    churnByFile: new Map(),
    churn30dByFile: new Map(),
    trends: [],
    fileHistories: new Map(),
    deltas: {
      prodLinesDelta: null,
      testLinesDelta: null,
      filesOverBudgetDelta: null,
      testToProdRatioDelta: null,
      zoneDeltas: new Map(),
      languageDeltas: new Map(),
    },
  };

  if (!isGitRepo) {
    return emptyResult;
  }

  const [shallowRes, headRes, branchRes] = await Promise.all([
    env.shell.exec('git', ['rev-parse', '--is-shallow-repository'], { cwd: env.cwd, timeout: 5_000 }).catch(() => null),
    env.shell.exec('git', ['rev-parse', 'HEAD'], { cwd: env.cwd, timeout: 5_000 }).catch(() => null),
    env.shell.exec('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: env.cwd, timeout: 5_000 }).catch(() => null),
  ]);

  const isShallowRepo = Boolean(shallowRes?.ok && shallowRes.stdout.trim() === 'true');
  const headSha = headRes?.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;
  const branch =
    branchRes?.ok && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : headSha
        ? 'HEAD'
        : undefined;

  if (!headSha) {
    return {
      ...emptyResult,
      isShallowRepo,
    };
  }

  const logRes = await env.shell
    .exec(
      'git',
      [
        'log',
        '--first-parent',
        '--no-merges',
        '-M',
        '--since=90.days',
        `--max-count=${QUALITY_SCAN_LIMITS.GIT_LOG_MAX_COMMITS}`,
        '--numstat',
        '--format=commit:%H|%ct|%s',
        '--',
        '.',
        ':!pnpm-lock.yaml',
        ':!package-lock.json',
        ':!yarn.lock',
        ':!**/CHANGELOG.md',
      ],
      {
        cwd: env.cwd,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
        timeout: 20_000,
      },
    )
    .catch(() => null);

  const allCommits90d = logRes?.ok ? parseGitNumstatLog(logRes.stdout) : [];
  const nowSec = Math.max(
    Math.floor(Date.now() / 1000),
    allCommits90d[0]?.timestampSec ?? 0,
  );
  const cutoffWindowSec = nowSec - WINDOW_SECONDS[window];
  const cutoff30dSec = nowSec - WINDOW_SECONDS['30d'];

  const commitsInWindow = allCommits90d.filter((c) => c.timestampSec >= cutoffWindowSec);
  const commits30d = allCommits90d.filter((c) => c.timestampSec >= cutoff30dSec);

  const churnByFile = computeChurnForWindow(commitsInWindow);
  const churn30dByFile = window === '30d' ? churnByFile : computeChurnForWindow(commits30d);

  // Build mutable state map at HEAD for reverse --numstat spine reconstruction
  const stateMap = new Map<string, ReconstructedFileState>();
  for (const file of files) {
    const budgetWarn =
      file.role === 'test' ? policy.budgets.testFileLines.warn : policy.budgets.prodFileLines.warn;
    stateMap.set(file.path, {
      lines: file.codeLines,
      role: file.role,
      zoneId: file.zoneId,
      language: file.language,
      budgetWarn,
      modernPath: file.path,
    });
  }

  const summarizeCurrentState = () => {
    let prodLines = 0;
    let testLines = 0;
    let filesOverBudget = 0;
    const byZone = new Map<string, number>();
    const byLang = new Map<string, number>();

    for (const st of stateMap.values()) {
      if (st.lines <= 0) {
        continue;
      }
      if (st.role === 'prod') {
        prodLines += st.lines;
        if (st.lines >= st.budgetWarn) {
          filesOverBudget += 1;
        }
        byZone.set(st.zoneId, (byZone.get(st.zoneId) ?? 0) + st.lines);
        byLang.set(st.language, (byLang.get(st.language) ?? 0) + st.lines);
      } else if (st.role === 'test') {
        testLines += st.lines;
        if (st.lines >= st.budgetWarn) {
          filesOverBudget += 1;
        }
        byZone.set(st.zoneId, (byZone.get(st.zoneId) ?? 0) + st.lines);
        byLang.set(st.language, (byLang.get(st.language) ?? 0) + st.lines);
      } else if (st.role === 'docs' || st.role === 'config') {
        byLang.set(st.language, (byLang.get(st.language) ?? 0) + st.lines);
      }
    }

    return { prodLines, testLines, filesOverBudget, byZone, byLang };
  };

  const headSummary = summarizeCurrentState();

  if (commitsInWindow.length === 0) {
    const singlePoint: QualityTrendPoint = {
      commitSha: headSha,
      timestamp: new Date(nowSec * 1000).toISOString(),
      label: formatTrendLabel(nowSec, headSha),
      prodLines: headSummary.prodLines,
      testLines: headSummary.testLines,
      filesOverBudget: headSummary.filesOverBudget,
      debtRemaining: null,
      violationsTotal: null,
    };
    const zeroZoneDeltas = new Map<string, number>();
    for (const key of headSummary.byZone.keys()) {
      zeroZoneDeltas.set(key, 0);
    }
    const zeroLangDeltas = new Map<string, number>();
    for (const key of headSummary.byLang.keys()) {
      zeroLangDeltas.set(key, 0);
    }

    return {
      isShallowRepo,
      headSha,
      branch,
      availableCommitsInWindow: 0,
      churnByFile,
      churn30dByFile,
      trends: [singlePoint],
      fileHistories: new Map(),
      deltas: {
        prodLinesDelta: 0,
        testLinesDelta: 0,
        filesOverBudgetDelta: 0,
        testToProdRatioDelta: 0,
        zoneDeltas: zeroZoneDeltas,
        languageDeltas: zeroLangDeltas,
      },
    };
  }

  // Sample up to 24 evenly-spaced commit checkpoints across commitsInWindow for chart rendering
  const maxPoints = 24;
  const step = commitsInWindow.length <= maxPoints ? 1 : Math.ceil(commitsInWindow.length / maxPoints);
  const reversePoints: QualityTrendPoint[] = [];
  const reverseFileHistories = new Map<string, HotspotHistoryPoint[]>();

  const classifyHistoricalPath = (p: string): Omit<ReconstructedFileState, 'lines' | 'modernPath'> => {
    const language = detectLanguage(p);
    const role = classifyFileRole(p, language, policy.classification);
    const zone = matchZoneForPath(p, policy.zones);
    const budgetWarn =
      role === 'test' ? policy.budgets.testFileLines.warn : policy.budgets.prodFileLines.warn;
    return { role, zoneId: zone.id, language, budgetWarn };
  };

  for (let i = 0; i < commitsInWindow.length; i += 1) {
    const commit = commitsInWindow[i]!;
    const isSampled = i === 0 || i === commitsInWindow.length - 1 || i % step === 0;

    if (isSampled) {
      const snap = summarizeCurrentState();
      const iso = new Date(commit.timestampSec * 1000).toISOString();
      const label = formatTrendLabel(commit.timestampSec, commit.sha);
      reversePoints.push({
        commitSha: commit.sha,
        timestamp: iso,
        label,
        prodLines: snap.prodLines,
        testLines: snap.testLines,
        filesOverBudget: snap.filesOverBudget,
        debtRemaining: null,
        violationsTotal: null,
      });

      for (const st of stateMap.values()) {
        if (st.role !== 'prod' && st.role !== 'test') {
          continue;
        }
        let arr = reverseFileHistories.get(st.modernPath);
        if (!arr) {
          arr = [];
          reverseFileHistories.set(st.modernPath, arr);
        }
        arr.push({
          timestamp: iso,
          label,
          codeLines: st.lines,
        });
      }
    }

    // Reverse commit[i]: prev = curr - added + deleted
    for (const delta of commit.files) {
      const currentEntry = stateMap.get(delta.newPath);
      const inferred = currentEntry ?? {
        ...classifyHistoricalPath(delta.newPath),
        lines: 0,
        modernPath: delta.newPath,
      };
      if (inferred.role === 'ignored') {
        continue;
      }

      const prevLines = Math.max(0, inferred.lines - delta.added + delta.deleted);
      if (delta.oldPath !== delta.newPath) {
        stateMap.delete(delta.newPath);
        if (prevLines > 0) {
          const oldClassification = classifyHistoricalPath(delta.oldPath);
          stateMap.set(delta.oldPath, {
            ...oldClassification,
            lines: prevLines,
            modernPath: inferred.modernPath,
          });
        }
      } else if (prevLines === 0) {
        stateMap.set(delta.newPath, {
          ...inferred,
          lines: 0,
        });
      } else {
        stateMap.set(delta.newPath, {
          ...inferred,
          lines: prevLines,
        });
      }
    }
  }

  // State after reversing all commits in window = baseline at start of window
  const baselineSummary = summarizeCurrentState();
  const prodLinesDelta = headSummary.prodLines - baselineSummary.prodLines;
  const testLinesDelta = headSummary.testLines - baselineSummary.testLines;
  const filesOverBudgetDelta = headSummary.filesOverBudget - baselineSummary.filesOverBudget;

  const currRatio = headSummary.prodLines > 0 ? headSummary.testLines / headSummary.prodLines : 0;
  const baseRatio =
    baselineSummary.prodLines > 0 ? baselineSummary.testLines / baselineSummary.prodLines : 0;
  const testToProdRatioDelta = Math.round((currRatio - baseRatio) * 100) / 100;

  const zoneDeltas = new Map<string, number>();
  const allZones = new Set([...headSummary.byZone.keys(), ...baselineSummary.byZone.keys()]);
  for (const z of allZones) {
    zoneDeltas.set(z, (headSummary.byZone.get(z) ?? 0) - (baselineSummary.byZone.get(z) ?? 0));
  }

  const languageDeltas = new Map<string, number>();
  const allLangs = new Set([...headSummary.byLang.keys(), ...baselineSummary.byLang.keys()]);
  for (const lang of allLangs) {
    languageDeltas.set(lang, (headSummary.byLang.get(lang) ?? 0) - (baselineSummary.byLang.get(lang) ?? 0));
  }

  const trends = reversePoints.reverse();
  const fileHistories = new Map<string, HotspotHistoryPoint[]>();
  for (const [modernPath, pts] of reverseFileHistories.entries()) {
    fileHistories.set(modernPath, [...pts].reverse());
  }

  return {
    isShallowRepo,
    headSha,
    branch,
    availableCommitsInWindow: commitsInWindow.length,
    churnByFile,
    churn30dByFile,
    trends,
    fileHistories,
    deltas: {
      prodLinesDelta,
      testLinesDelta,
      filesOverBudgetDelta,
      testToProdRatioDelta,
      zoneDeltas,
      languageDeltas,
    },
  };
}

export function buildHotspotEntries(
  files: ScannedWorkspaceFile[],
  policy: QualityPolicy,
  telemetry: GitTelemetryResult,
): HotspotFileEntry[] {
  const prodRatchet = policy.ratchets['budgets:prod-file-error'];
  const testRatchet = policy.ratchets['budgets:test-file-error'];

  const hotspots: HotspotFileEntry[] = [];

  for (const file of files) {
    if (file.role !== 'prod' && file.role !== 'test') {
      continue;
    }

    const budget = file.role === 'prod' ? policy.budgets.prodFileLines : policy.budgets.testFileLines;
    const ratchet = file.role === 'prod' ? prodRatchet : testRatchet;
    const underCeiling = Boolean(
      ratchet &&
        (ratchet.granularity === 'scoped' ? (ratchet.entries[file.path] ?? 0) > 0 : ratchet.ceilingTotal > 0),
    );

    let budgetStatus: HotspotFileEntry['budgetStatus'] = 'within';
    if (file.codeLines >= budget.error) {
      budgetStatus = underCeiling ? 'under-ceiling' : 'error';
    } else if (file.codeLines >= budget.warn) {
      budgetStatus = 'warn';
    }

    const churn = telemetry.churnByFile.get(file.path) ?? {
      commits: 0,
      fixCommits: 0,
      linesAdded: 0,
      linesDeleted: 0,
      netDelta: 0,
    };

    const sizeScore = Math.min(45, Math.round((file.codeLines / Math.max(1, budget.warn)) * 22));
    const churnScore = Math.min(30, Math.round(Math.log2(1 + churn.commits) * 9 + churn.fixCommits * 4));
    const nestingScore =
      file.maxIndent >= policy.budgets.maxNestingWarn
        ? Math.min(20, 10 + (file.maxIndent - policy.budgets.maxNestingWarn) * 3 + Math.floor(file.deepLinesCount / 4))
        : Math.min(8, Math.max(0, (file.maxIndent - 3) * 2));
    const growthScore = churn.netDelta > 20 ? Math.min(10, Math.round(churn.netDelta / 25)) : 0;
    const pressureScore = Math.min(100, sizeScore + churnScore + nestingScore + growthScore);

    let trend: HotspotFileEntry['trend'] = 'steady';
    if (churn.commits >= 2 && (churn.netDelta > 40 || (churn.commits >= 3 && churn.netDelta > 0))) {
      trend = 'rising';
    } else if (churn.commits >= 2 && churn.netDelta < -10) {
      trend = 'stabilizing';
    }

    const reasons: string[] = [];
    if (budgetStatus === 'error') {
      reasons.push(`Exceeds ${file.role} line budget (${file.codeLines} / ${budget.error})`);
    } else if (budgetStatus === 'under-ceiling') {
      reasons.push(`Over ${file.role} budget under debt ceiling (${file.codeLines} / ${budget.error})`);
    } else if (budgetStatus === 'warn') {
      reasons.push(`Approaching ${file.role} error budget (${file.codeLines} / ${budget.error})`);
    }
    if (churn.commits >= 3) {
      reasons.push(
        churn.fixCommits > 0
          ? `Frequent churn (${churn.commits} commits, ${churn.fixCommits} fixes)`
          : `Active churn (${churn.commits} commits)`,
      );
    }
    if (file.maxIndent >= policy.budgets.maxNestingWarn) {
      reasons.push(`Deep nesting (max indent ${file.maxIndent}, ${file.deepLinesCount} deep lines)`);
    }
    if (churn.netDelta >= 40) {
      reasons.push(`Rapid net growth (+${churn.netDelta} lines)`);
    }
    if (reasons.length === 0) {
      reasons.push('Within modularity and nesting budgets');
    }

    const zoneRule = policy.zones.find((z) => z.id === file.zoneId);
    const zoneConstraintLine = zoneRule
      ? `Zone: ${file.zoneLabel} (${file.zoneId})${zoneRule.allowOnly?.length ? ` · Allowed imports: ${zoneRule.allowOnly.join(', ')}` : ''}${zoneRule.isolateSiblings ? ' · Siblings isolated' : ''}`
      : `Zone: ${file.zoneLabel} (${file.zoneId})`;

    const agentBrief = [
      `Refactor target: ${file.path} (${file.role}, ${file.language})`,
      `Metrics: ${file.codeLines} code lines (warn ${budget.warn}, error ${budget.error}), max nesting ${file.maxIndent}, ${churn.commits} commits (${churn.netDelta >= 0 ? `+${churn.netDelta}` : churn.netDelta} lines).`,
      zoneConstraintLine,
      file.codeLines >= budget.warn
        ? `Goal: Decompose cohesive responsibilities into focused modules under ${budget.warn} code lines and flatten control flow below indent ${policy.budgets.maxNestingWarn}.`
        : `Goal: Keep module under ${budget.warn} code lines and max nesting <= ${policy.budgets.maxNestingWarn}.`,
    ].join('\n');

    const history = telemetry.fileHistories.get(file.path);

    hotspots.push({
      path: file.path,
      role: file.role,
      language: file.language,
      zoneId: file.zoneId,
      zoneLabel: file.zoneLabel,
      ...(file.packageName ? { packageName: file.packageName } : {}),
      codeLines: file.codeLines,
      commentLines: file.commentLines,
      blankLines: file.blankLines,
      budgetWarn: budget.warn,
      budgetError: budget.error,
      budgetStatus,
      commits: churn.commits,
      fixCommits: churn.fixCommits,
      linesAdded: churn.linesAdded,
      linesDeleted: churn.linesDeleted,
      netDelta: churn.netDelta,
      maxIndent: file.maxIndent,
      p95Indent: file.p95Indent,
      deepLinesCount: file.deepLinesCount,
      pressureScore,
      trend,
      reasons,
      ...(history && history.length > 0 ? { history } : {}),
      agentBrief,
    });
  }

  return hotspots.sort(
    (a, b) =>
      b.pressureScore - a.pressureScore ||
      b.codeLines - a.codeLines ||
      a.path.localeCompare(b.path),
  );
}

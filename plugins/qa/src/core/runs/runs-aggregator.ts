import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/sdk';
import {
  PATHS,
  QA_COLLECTIONS,
  TRENDS_WINDOW,
  type QACaseMode,
  type QARunComparisonState,
  type QARunFailureItem,
  type QARunSummaryItem,
  type QARunsResponse,
} from '../../contracts/index.js';
import { loadCiDossiers } from '../ci/index.js';
import { FlakySnapshotStore, analyzeFlakyCases, buildCaseTimeline } from '../flaky/flaky-store.js';

export interface QARunDocument extends BaseDocument {
  projectId: string;
  runId: string;
  runner: QARunSummaryItem['runner'];
  profileId: string;
  mode: QACaseMode;
  commitSha: string | null;
  branch: string | null;
  verifiedCount: number;
  failedCount: number;
  skippedCount: number;
  durationMs: number | null;
  finishedAt: string | null;
  status: QARunSummaryItem['status'];
  artifactPath?: string;
  claimStatuses?: Record<string, 'PASS' | 'FAIL'>;
  failures: QARunFailureItem[];
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time);
}

function resolveProfileIdFromRecord(
  mode: QACaseMode,
  profile: Record<string, unknown> | undefined,
): string {
  if (mode === 'secured') {
    return 'secured-linux';
  }
  const os = typeof profile?.os === 'string' ? profile.os.toLowerCase() : '';
  if (os.includes('mac') || os.includes('darwin')) {
    return 'local-macos';
  }
  return 'local-linux';
}

function loadDiskCaseRunRecords(cwd: string): QARunSummaryItem[] {
  const dirs = [
    join(cwd, '.kb', 'qa', 'runs'),
    join(cwd, 'tools', 'kb-journey', 'reports'),
  ];
  const summaries: QARunSummaryItem[] = [];

  for (const dir of dirs) {
    if (!existsSync(dir)) {
      continue;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      try {
        const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
        const candidate =
          typeof raw.case_run === 'object' && raw.case_run !== null
            ? (raw.case_run as Record<string, unknown>)
            : raw;
        if (candidate.schema !== 'kb.qa-case-run/v3') {
          continue;
        }
        const runId = typeof candidate.runId === 'string' ? candidate.runId : entry.name.replace(/\.json$/, '');
        const mode: QACaseMode = candidate.mode === 'secured' ? 'secured' : 'local';
        const profileObj =
          typeof candidate.profile === 'object' && candidate.profile !== null
            ? (candidate.profile as Record<string, unknown>)
            : undefined;
        const profileId = resolveProfileIdFromRecord(mode, profileObj);
        const claims = Array.isArray(candidate.claims)
          ? (candidate.claims as Array<Record<string, unknown>>)
          : [];
        let verifiedCount = 0;
        let failedCount = 0;
        const failures: QARunFailureItem[] = [];
        const fileStat = statSync(fullPath);
        const finishedAt = isValidIsoTimestamp(raw.finishedAt)
          ? raw.finishedAt
          : new Date(fileStat.mtimeMs).toISOString();
        const relArtifact = relative(cwd, fullPath).replaceAll('\\', '/');

        for (const claim of claims) {
          const claimId = typeof claim.claimId === 'string' ? claim.claimId : '';
          const status = claim.status === 'FAIL' ? 'FAIL' : claim.status === 'PASS' ? 'PASS' : null;
          if (!claimId || !status) {
            continue;
          }
          if (status === 'PASS') {
            verifiedCount += 1;
          } else {
            failedCount += 1;
            const caseId = claimId.split('.')[0];
            failures.push({
              id: `${runId}:${claimId}`,
              runId,
              caseId,
              stepId: claimId,
              title: `Step ${claimId} failed`,
              specPath: typeof claim.logRef === 'string' ? claim.logRef : relArtifact,
              profileId,
              reason: 'failed',
              artifactPath: relArtifact,
              lastSeenAt: finishedAt,
            });
          }
        }

        summaries.push({
          runId,
          runner: 'kb-journey',
          profileId,
          mode,
          commitSha: typeof candidate.candidateId === 'string' ? candidate.candidateId.replace(/^sha256:/, '').slice(0, 12) : null,
          branch: null,
          verifiedCount,
          failedCount,
          skippedCount: 0,
          durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : null,
          finishedAt,
          status: failedCount > 0 ? 'failed' : 'passed',
          artifactPath: relArtifact,
          failures,
        });
      } catch {
        // Ignore unreadable or non-QA JSON files safely.
      }
    }
  }

  return summaries;
}

function loadCiDossierRuns(cwd: string): QARunSummaryItem[] {
  const dossiers = loadCiDossiers(join(cwd, PATHS.CI_EVIDENCE_DIR));
  return dossiers.map((dossier) => {
    let passedJobs = 0;
    let failedJobs = 0;
    let skippedJobs = 0;
    let durationMs = 0;
    const failures: QARunFailureItem[] = [];
    const finishedAt = isValidIsoTimestamp(dossier.run.completedAt)
      ? dossier.run.completedAt
      : isValidIsoTimestamp(dossier.collectedAt)
        ? dossier.collectedAt
        : null;

    for (const job of dossier.jobs) {
      if (typeof job.durationMs === 'number') {
        durationMs += job.durationMs;
      }
      const osLabel = job.runner?.os?.toLowerCase().includes('mac') ? 'local-macos' : 'local-linux';
      if (job.conclusion === 'success') {
        passedJobs += 1;
      } else if (job.conclusion === 'skipped') {
        skippedJobs += 1;
        failures.push({
          id: `${dossier.run.id}:${job.id}:skip`,
          runId: dossier.run.id,
          title: job.name,
          specPath: dossier.workflow.path ?? dossier.workflow.name,
          profileId: osLabel,
          reason: 'skipped',
          artifactPath: dossier.run.htmlUrl,
          lastSeenAt: finishedAt,
        });
      } else if (job.conclusion && job.conclusion !== 'neutral') {
        failedJobs += 1;
        failures.push({
          id: `${dossier.run.id}:${job.id}:fail`,
          runId: dossier.run.id,
          title: job.failure?.summary ?? job.name,
          specPath: dossier.workflow.path ?? dossier.workflow.name,
          profileId: osLabel,
          reason: 'failed',
          excerpt: job.failure?.excerpt,
          artifactPath: job.htmlUrl || dossier.run.htmlUrl,
          lastSeenAt: finishedAt,
        });
      }
    }

    return {
      runId: dossier.run.id,
      runner: 'ci-dossier' as const,
      profileId: 'local-linux',
      mode: 'local' as const,
      commitSha: dossier.run.headSha ? dossier.run.headSha.slice(0, 12) : null,
      branch: dossier.run.headBranch,
      verifiedCount: passedJobs,
      failedCount: failedJobs,
      skippedCount: skippedJobs,
      durationMs: durationMs > 0 ? durationMs : null,
      finishedAt,
      status: failedJobs > 0 ? 'failed' : skippedJobs > 0 ? 'skipped' : 'passed',
      artifactPath: dossier.run.htmlUrl,
      failures,
    };
  });
}

async function loadDbRuns(
  db: IDocumentDatabase | undefined,
  projectId: string,
  expectedCandidateId?: string,
): Promise<{
  summaries: QARunSummaryItem[];
  stepStatusesByProfile: Map<string, Map<string, 'PASS' | 'FAIL'>>;
  dbCandidateIds: string[];
}> {
  const stepStatusesByProfile = new Map<string, Map<string, 'PASS' | 'FAIL'>>();
  const dbCandidates = new Set<string>();
  if (!db) {
    return { summaries: [], stepStatusesByProfile, dbCandidateIds: [] };
  }
  try {
    const maybeEnsure = (db as { ensureCollection?: (name: string) => Promise<void> }).ensureCollection;
    if (typeof maybeEnsure === 'function') {
      await maybeEnsure.call(db, QA_COLLECTIONS.RUNS);
    }
    const docs = await db.find<QARunDocument>(
      QA_COLLECTIONS.RUNS,
      { projectId },
      { sort: { createdAt: -1 }, limit: 50 },
    );
    const summaries: QARunSummaryItem[] = [];
    for (const doc of docs) {
      const candidateSha = typeof doc.commitSha === 'string' && doc.commitSha.trim() ? doc.commitSha.trim() : null;
      if (candidateSha) {
        dbCandidates.add(candidateSha);
      }
      const candidateMatches = Boolean(candidateSha) && (!expectedCandidateId || candidateSha === expectedCandidateId);
      if (doc.claimStatuses) {
        const byStep = stepStatusesByProfile.get(doc.profileId) ?? new Map<string, 'PASS' | 'FAIL'>();
        for (const [stepId, status] of Object.entries(doc.claimStatuses)) {
          if (status === 'FAIL') {
            recordStepStatus(byStep, stepId, 'FAIL');
          } else if (status === 'PASS' && candidateMatches) {
            recordStepStatus(byStep, stepId, 'PASS');
          }
        }
        stepStatusesByProfile.set(doc.profileId, byStep);
      }
      summaries.push({
        runId: doc.runId,
        runner: doc.runner,
        profileId: doc.profileId,
        mode: doc.mode,
        commitSha: doc.commitSha,
        branch: doc.branch,
        verifiedCount: doc.verifiedCount,
        failedCount: doc.failedCount,
        skippedCount: doc.skippedCount,
        durationMs: doc.durationMs,
        finishedAt: isValidIsoTimestamp(doc.finishedAt)
          ? doc.finishedAt
          : new Date(doc.createdAt).toISOString(),
        status: doc.status,
        ...(doc.artifactPath ? { artifactPath: doc.artifactPath } : {}),
        failures: doc.failures ?? [],
      });
    }
    return { summaries, stepStatusesByProfile, dbCandidateIds: [...dbCandidates].sort() };
  } catch {
    return { summaries: [], stepStatusesByProfile, dbCandidateIds: [] };
  }
}

function recordStepStatus(
  byStep: Map<string, 'PASS' | 'FAIL'>,
  stepId: string,
  status: 'PASS' | 'FAIL',
): void {
  const existing = byStep.get(stepId);
  // FAIL always dominates PASS so a failing check is never masked by another run
  if (!existing || status === 'FAIL') {
    byStep.set(stepId, status);
  }
}

export async function aggregateQARuns(options: {
  cwd: string;
  projectId: string;
  db?: IDocumentDatabase;
  historyMaxEntries?: number;
  runFiles?: readonly string[];
  expectedCandidateId?: string;
}): Promise<{
  response: QARunsResponse;
  stepStatusesByProfile: Map<string, Map<string, 'PASS' | 'FAIL'>>;
  observedCandidateIds: string[];
  missingCandidateRunFiles: string[];
}> {
  const { cwd, projectId, db, historyMaxEntries, runFiles, expectedCandidateId } = options;
  const {
    summaries: dbRuns,
    stepStatusesByProfile: rawDbStatuses,
    dbCandidateIds,
  } = await loadDbRuns(db, projectId, expectedCandidateId);
  const stepStatusesByProfile = new Map<string, Map<string, 'PASS' | 'FAIL'>>();
  const observedCandidates = new Set<string>();
  const missingCandidateRunFiles: string[] = [];

  if (!runFiles || runFiles.length === 0) {
    for (const [profileId, map] of rawDbStatuses.entries()) {
      stepStatusesByProfile.set(profileId, new Map(map));
    }
    for (const cid of dbCandidateIds) {
      observedCandidates.add(cid);
    }
  }
  const diskRuns = runFiles && runFiles.length > 0 ? [] : loadDiskCaseRunRecords(cwd);
  const ciRuns = runFiles && runFiles.length > 0 ? [] : loadCiDossierRuns(cwd);

  const explicitFiles: string[] = [];
  if (runFiles && runFiles.length > 0) {
    for (const rf of runFiles) {
      const resolved = rf.startsWith('/') ? rf : join(cwd, rf);
      explicitFiles.push(resolved);
    }
  } else {
    for (const dir of [join(cwd, '.kb', 'qa', 'runs'), join(cwd, 'tools', 'kb-journey', 'reports')]) {
      if (!existsSync(dir)) {
        continue;
      }
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith('.json')) {
            explicitFiles.push(join(dir, entry.name));
          }
        }
      } catch {
        // Ignore unreadable dir.
      }
    }
  }

  for (const fullPath of explicitFiles) {
    if (!existsSync(fullPath)) {
      continue;
    }
    try {
      const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
      const candidate =
        typeof raw.case_run === 'object' && raw.case_run !== null
          ? (raw.case_run as Record<string, unknown>)
          : raw;
      if (candidate.schema !== 'kb.qa-case-run/v3') {
        continue;
      }
      const candidateId =
        typeof candidate.candidateId === 'string' && candidate.candidateId.trim()
          ? candidate.candidateId.trim()
          : undefined;
      if (candidateId) {
        observedCandidates.add(candidateId);
      } else {
        missingCandidateRunFiles.push(relative(cwd, fullPath).replaceAll('\\', '/'));
      }
      const candidateMatches = Boolean(candidateId) && (!expectedCandidateId || candidateId === expectedCandidateId);
      const mode: QACaseMode = candidate.mode === 'secured' ? 'secured' : 'local';
      const profileObj =
        typeof candidate.profile === 'object' && candidate.profile !== null
          ? (candidate.profile as Record<string, unknown>)
          : undefined;
      const profileId = resolveProfileIdFromRecord(mode, profileObj);
      const byStep = stepStatusesByProfile.get(profileId) ?? new Map<string, 'PASS' | 'FAIL'>();
      const claims = Array.isArray(candidate.claims) ? (candidate.claims as Array<Record<string, unknown>>) : [];
      for (const claim of claims) {
        const claimId = typeof claim.claimId === 'string' ? claim.claimId : '';
        const rawStatus = typeof claim.status === 'string' ? claim.status.toUpperCase() : '';
        if (!claimId) {
          continue;
        }
        if (rawStatus === 'FAIL' || rawStatus === 'SKIPPED' || rawStatus === 'BLOCKED') {
          recordStepStatus(byStep, claimId, 'FAIL');
        } else if (rawStatus === 'PASS' && candidateMatches) {
          recordStepStatus(byStep, claimId, 'PASS');
        }
      }
      stepStatusesByProfile.set(profileId, byStep);
    } catch {
      // Safe fallback.
    }
  }

  const byRunId = new Map<string, QARunSummaryItem>();
  for (const item of [...dbRuns, ...diskRuns, ...ciRuns]) {
    if (!byRunId.has(item.runId)) {
      byRunId.set(item.runId, item);
    }
  }

  const recent = [...byRunId.values()].sort((a, b) => {
    const ta = a.finishedAt ? Date.parse(a.finishedAt) : 0;
    const tb = b.finishedAt ? Date.parse(b.finishedAt) : 0;
    return tb - ta;
  });

  const flakyStore = new FlakySnapshotStore(cwd, historyMaxEntries);
  const flakyHistory = flakyStore.loadE2eFlakyHistory();
  const flakyOverview = analyzeFlakyCases(flakyHistory, TRENDS_WINDOW);
  const flaky = flakyOverview.top.map((entry) => {
    const timeline = buildCaseTimeline(flakyHistory.slice(-TRENDS_WINDOW), entry.case);
    const failuresInWindow =
      timeline?.history.filter((h) => h.status === 'failed' || h.status === 'flaky').length ?? 0;
    const lastSeenAt = timeline?.history[0]?.timestamp ?? null;
    return {
      ...entry,
      failuresInWindow,
      windowSize: Math.min(flakyHistory.length, TRENDS_WINDOW),
      lastSeenAt: isValidIsoTimestamp(lastSeenAt) ? lastSeenAt : null,
    };
  });

  // Also include failed/skipped items from latest flaky snapshot if no runs recorded failures yet
  const latestFlaky = flakyStore.latestE2eFlaky();
  const flakyFailures: QARunFailureItem[] = (latestFlaky?.cases ?? [])
    .filter((c) => c.outcome === 'failed' || c.outcome === 'skipped')
    .map((c) => ({
      id: `${latestFlaky!.id}:${c.suite}/${c.spec}#${c.testId}`,
      runId: latestFlaky!.id,
      title: c.title,
      specPath: `${c.suite}/${c.spec}`,
      profileId: 'local-linux',
      reason: c.outcome === 'skipped' ? ('skipped' as const) : ('failed' as const),
      excerpt: [...c.attempts].reverse().find((a) => a.errorMessage)?.errorMessage,
      lastSeenAt: isValidIsoTimestamp(latestFlaky!.timestamp) ? latestFlaky!.timestamp : null,
    }));

  const failuresAndSkipped = [
    ...recent.flatMap((r) => r.failures),
    ...flakyFailures,
  ].slice(0, 200);

  let comparisonState: QARunComparisonState;
  let comparedAt: string | null = null;
  let previousComparedAt: string | null = null;
  let hasRegressions = false;

  if (recent.length === 0) {
    comparisonState = 'empty';
  } else if (recent.length === 1) {
    comparisonState = 'insufficientHistory';
    comparedAt = recent[0]!.finishedAt;
  } else {
    comparisonState = 'compared';
    comparedAt = recent[0]!.finishedAt;
    previousComparedAt = recent[1]!.finishedAt;
    hasRegressions =
      recent[0]!.failedCount > recent[1]!.failedCount ||
      recent[0]!.skippedCount > recent[1]!.skippedCount;
  }

  return {
    response: {
      schema: 'kb.qa-runs/v2',
      comparisonState,
      comparedAt,
      previousComparedAt,
      hasRegressions,
      recent: recent.slice(0, 50),
      failuresAndSkipped,
      flaky,
    },
    stepStatusesByProfile,
    observedCandidateIds: [...observedCandidates].sort(),
    missingCandidateRunFiles,
  };
}

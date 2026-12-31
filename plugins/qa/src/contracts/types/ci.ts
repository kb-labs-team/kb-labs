import { z } from 'zod';

/** Provider-neutral evidence produced for one CI workflow run. */
export interface CiRunDossier {
  schemaVersion: 1;
  provider: 'github-actions';
  collectedAt: string;
  collectionStatus: 'complete' | 'partial';
  run: CiRunRef;
  workflow: CiWorkflowRef;
  jobs: CiJobEvidence[];
  sourceRefs: CiSourceRef[];
}

export interface CiRunRef {
  id: string;
  attempt: number;
  event: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  headSha: string;
  headBranch: string | null;
  htmlUrl: string;
}

export interface CiWorkflowRef {
  name: string;
  path?: string;
  sha?: string;
}

export interface CiJobEvidence {
  id: string;
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  runner?: { name?: string; group?: string; os?: string };
  steps: CiStepEvidence[];
  failure?: CiFailureEvidence;
  htmlUrl: string;
}

export interface CiStepEvidence {
  number: number;
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string |null;
  durationMs: number | null;
}

export interface CiFailureEvidence {
  phase: 'setup' | 'build' | 'test' | 'publish' | 'unknown';
  fingerprint: string;
  summary: string;
  excerpt?: string;
  confidence: number;
}

export interface CiSourceRef {
  kind: 'run' | 'job-log' | 'artifact';
  url: string;
  label: string;
}

export interface CiReliabilityFinding {
  fingerprint: string;
  phase: CiFailureEvidence['phase'];
  summary: string;
  confidence: number;
  occurrences: number;
  affectedJobs: string[];
  sampleRunIds: string[];
  firstSeenAt: string;
  lastSeenAt: string;
}

/** Compact, agent-ready result. It deliberately links to evidence instead of embedding logs. */
export interface CiReliabilityOverview {
  schemaVersion: 1;
  generatedAt: string;
  runsAnalyzed: number;
  failedRuns: number;
  failedBeforeTests: number;
  collection: { complete: number; partial: number };
  findings: CiReliabilityFinding[];
  drillDown: { runIds: string[] };
  slo?: CiSloSnapshotSummary | null;
}

export interface CiEvidenceSyncResult {
  requestedRuns: number;
  downloadedRunIds: string[];
  cachedRunIds: string[];
  unavailableRunIds: string[];
  sloIngest?: CiSloIngestResult;
}

export const CI_SLO_SCHEMA_VERSION = 'kb.ci-slo-snapshot/v1' as const;
export const CI_SLO_BREACH_ALERT_THRESHOLD = 2;

export const ciSloStatusSchema = z.enum(['GREEN', 'WARN', 'BREACH', 'NO_DATA']);
export type CiSloStatus = z.infer<typeof ciSloStatusSchema>;

export const ciSloGroupSchema = z.enum(['ci', 'release', 'resources']);
export type CiSloGroup = z.infer<typeof ciSloGroupSchema>;

export const ciSloCacheUsageSchema = z.object({
  bytes: z.number().finite().min(0),
  gb: z.number().finite().min(0),
  count: z.number().int().min(0),
});
export type CiSloCacheUsage = z.infer<typeof ciSloCacheUsageSchema>;

export const ciSloMetricSchema = z.object({
  id: z.string().min(1),
  group: ciSloGroupSchema,
  label: z.string().min(1),
  value: z.number().finite().nullable(),
  unit: z.string().min(1),
  status: ciSloStatusSchema,
  target: z.number().finite(),
  warn: z.number().finite(),
  breach: z.number().finite(),
  consecutiveBreaches: z.number().int().min(0).optional(),
});
export type CiSloMetric = z.infer<typeof ciSloMetricSchema>;

export const ciSloSnapshotSchema = z.object({
  schemaVersion: z.literal(CI_SLO_SCHEMA_VERSION),
  generatedAt: z.string().min(1),
  repo: z.string().min(1),
  windowDays: z.number().int().positive(),
  overallStatus: ciSloStatusSchema,
  metrics: z.array(ciSloMetricSchema),
  cacheUsage: ciSloCacheUsageSchema.optional(),
});
export type CiSloSnapshot = z.infer<typeof ciSloSnapshotSchema>;

export function parseCiSloSnapshot(raw: unknown): CiSloSnapshot {
  const result = ciSloSnapshotSchema.safeParse(raw);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const path = firstIssue?.path.length ? firstIssue.path.join('.') : 'root';
    throw new Error(`Invalid CI SLO snapshot (${CI_SLO_SCHEMA_VERSION}) at "${path}": ${firstIssue?.message ?? 'validation failed'}`);
  }
  return result.data;
}

export interface CiSloSnapshotSummary {
  schemaVersion: typeof CI_SLO_SCHEMA_VERSION;
  generatedAt: string;
  repo: string;
  windowDays: number;
  overallStatus: CiSloStatus;
  breachCount: number;
  warnCount: number;
  consecutiveBreachAlerts: string[];
  metrics: CiSloMetric[];
  cacheUsage?: CiSloCacheUsage;
}

export interface CiSloIngestResult {
  id: string;
  repo: string;
  generatedAt: string;
  overallStatus: CiSloStatus;
  metricsCount: number;
  breachCount: number;
  consecutiveBreachAlerts: string[];
  duplicate: boolean;
  activityId?: string;
}

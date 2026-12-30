/**
 * @module @kb-labs/core-contracts
 *
 * Execution backend interfaces - contract for execution layer.
 */

/**
 * Health status for execution backend.
 */
export const RESOLVED_EXECUTION_MODES = [
  'in-process',
  'subprocess',
  'worker-pool',
  'container',
] as const;

/** Execution modes intentionally unavailable until the roadmap release. */
export const ROADMAP_EXECUTION_MODES = ['remote'] as const;

/** Concrete local execution mode reported by a plane. */
export type ResolvedExecutionMode = (typeof RESOLVED_EXECUTION_MODES)[number];

export interface HealthStatus {
  /** Backend is healthy */
  healthy: boolean;

  /** Backend type */
  backend: ResolvedExecutionMode;

  /** Additional health details */
  details?: Record<string, unknown>;
}

/**
 * Execution statistics.
 */
export interface ExecutionStats {
  /** Total executions */
  totalExecutions: number;

  /** Successful executions */
  successCount: number;

  /** Failed executions */
  errorCount: number;

  /** Average execution time in ms */
  avgExecutionTimeMs: number;

  /** P95 execution time in ms */
  p95ExecutionTimeMs?: number;

  /** P99 execution time in ms */
  p99ExecutionTimeMs?: number;
}

/** State of a single local worker-pool process. */
export type ExecutionWorkerState =
  | 'starting'
  | 'idle'
  | 'busy'
  | 'draining'
  | 'stopped';

/** Read-only snapshot of a single local worker-pool process. */
export interface ExecutionWorkerSnapshot {
  id: string;
  state: ExecutionWorkerState;
  pid?: number;
  healthy: boolean;
  createdAt: number;
  uptimeMs: number;
  requestCount: number;
  lastRequestStartedAt?: number;
  currentExecutionId?: string;
  lastHealthCheckAt?: number;
  lastError?: string;
}

/** Read-only worker-pool sizing and recycling limits. */
export interface ExecutionWorkerLimits {
  min: number;
  max: number;
  maxRequestsPerWorker: number;
  maxUptimeMsPerWorker: number;
  maxQueueSize: number;
  acquireTimeoutMs: number;
  healthCheckIntervalMs: number;
}

/** Sanitized summary of the latest worker-pool startup failure. */
export interface ExecutionWorkerFailureSummary {
  code: string;
  message: string;
  at: string;
  attempt: number;
  retryInMs: number;
}

/** Aggregate counts for the local worker pool. */
export interface ExecutionWorkerPoolSummary {
  total: number;
  idle: number;
  busy: number;
  draining: number;
  starting: number;
  stopped: number;
  queued: number;
  treeUnverified: number;
  workersRecycled: number;
  workerCrashes: number;
  acquireTimeouts: number;
  queueFullRejections: number;
}

/** Result of attempting an atomic manual recycle on a single local worker. */
export type ExecutionWorkerRecycleResult =
  | { ok: true; workerId: string; state: 'draining' }
  | {
      ok: false;
      reason: 'not_found' | 'busy' | 'unsupported';
      state?: ExecutionWorkerState;
    };

/** Internal inspection payload returned by worker-pool backends. */
export interface ExecutionWorkersInspection {
  workers: ExecutionWorkerSnapshot[];
  limits: ExecutionWorkerLimits;
  queueLength: number;
  treeUnverifiedWorkers: number;
  workersRecycled: number;
  workerCrashes: number;
  acquireTimeouts: number;
  queueFullRejections: number;
  lastStartFailure?: ExecutionWorkerFailureSummary;
}

/** Public DTO for `GET /api/v1/projects/:projectId/rest/execution/workers` (`kb.execution.workers/1`). */
export interface ExecutionWorkersSnapshotPayload {
  schema: 'kb.execution.workers/1';
  ts: string;
  projectId: string | null;
  runtimeState: string;
  runtimeGeneration: string | null;
  mode: ResolvedExecutionMode | 'unavailable';
  healthy: boolean;
  summary: ExecutionWorkerPoolSummary;
  limits: ExecutionWorkerLimits | null;
  stats: ExecutionStats | null;
  lastStartFailure: ExecutionWorkerFailureSummary | null;
  workers: ExecutionWorkerSnapshot[];
}

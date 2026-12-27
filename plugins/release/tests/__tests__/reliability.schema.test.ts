import { describe, expect, it } from 'vitest';
import {
  FailureTaxonomyItemSchema,
  RELIABILITY_COLLECTIONS,
  ReliabilityAnalyticsResponseSchema,
  ReliabilityQuerySchema,
  ReliabilitySyncRequestSchema,
  ReliabilitySyncResponseSchema,
  ReleaseAttemptRecordSchema,
  ReleaseEventRecordSchema,
  ReleaseExecutionRecordSchema,
  ReleaseFailureClassSchema,
  ReleaseOperationSchema,
  ReleaseTrackSchema,
} from '../../src/contracts/schema/reliability.schema.js';

describe('reliability.schema contracts (S-461.1, S-461.2)', () => {
  it('defines canonical 3-entity collection names and enums', () => {
    expect(RELIABILITY_COLLECTIONS).toEqual({
      executions: 'release_executions',
      attempts: 'release_attempts',
      events: 'release_events',
    });
    expect(ReleaseOperationSchema.parse('publish')).toBe('publish');
    expect(ReleaseTrackSchema.parse('npm')).toBe('npm');
    expect(ReleaseFailureClassSchema.parse('suspected-flake')).toBe('suspected-flake');
    expect(() => ReleaseOperationSchema.parse('deploy-prod')).toThrow();
    expect(() => ReleaseTrackSchema.parse('custom-invalid')).toThrow();
    expect(() => ReleaseFailureClassSchema.parse('cosmic-ray')).toThrow();
  });

  it('validates canonical execution, attempt, and event records strictly', () => {
    const execution = ReleaseExecutionRecordSchema.parse({
      executionId: 'exec_abc123',
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/widget',
      externalRunId: '777001',
      workflow: 'Publish packages',
      operation: 'publish',
      track: 'npm',
      channel: 'canary',
      version: '2.1.0-canary.1',
      commitSha: 'a'.repeat(40),
      runUrl: 'https://github.com/acme/widget/actions/runs/777001',
      startedAt: '2026-12-26T10:00:00.000Z',
      completedAt: '2026-12-26T10:05:00.000Z',
      durationMs: 300_000,
      attemptCount: 2,
      firstAttemptOutcome: 'failure',
      finalOutcome: 'success',
      recoveredOnRetry: true,
      isRollback: false,
      failureClass: 'ci-infrastructure',
      failureSummary: 'Transient runner timeout',
      syncedAt: '2026-12-27T12:00:00.000Z',
    });
    expect(execution.recoveredOnRetry).toBe(true);

    expect(() =>
      ReleaseExecutionRecordSchema.parse({
        ...execution,
        attemptCount: 0,
      }),
    ).toThrow();
    expect(() =>
      ReleaseExecutionRecordSchema.parse({
        ...execution,
        runUrl: 'not-a-url',
      }),
    ).toThrow();
    expect(() =>
      ReleaseExecutionRecordSchema.parse({
        ...execution,
        failureSummary: 'x'.repeat(241),
      }),
    ).toThrow();

    const attempt = ReleaseAttemptRecordSchema.parse({
      attemptId: 'att_abc123',
      executionId: execution.executionId,
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/widget',
      externalRunId: '777001',
      attempt: 1,
      status: 'completed',
      outcome: 'failure',
      startedAt: '2026-12-26T10:00:00.000Z',
      classifierVersion: '1',
      syncedAt: '2026-12-27T12:00:00.000Z',
    });
    expect(attempt.attempt).toBe(1);

    const event = ReleaseEventRecordSchema.parse({
      eventId: 'evt_abc123',
      executionId: execution.executionId,
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/widget',
      externalRunId: '777001',
      attempt: 1,
      kind: 'attempt_failed',
      occurredAt: '2026-12-26T10:02:00.000Z',
      summary: 'Attempt #1 failed',
      metadata: { retryable: true, code: 503, label: 'runner' },
      syncedAt: '2026-12-27T12:00:00.000Z',
    });
    expect(event.kind).toBe('attempt_failed');
  });

  it('parses query and sync request defaults and rejects invalid values', () => {
    expect(ReliabilityQuerySchema.parse({})).toEqual({ window: '30d' });
    expect(ReliabilityQuerySchema.parse({ window: '7d', limit: '25', channel: 'canary' })).toEqual({
      window: '7d',
      limit: 25,
      channel: 'canary',
    });
    expect(() => ReliabilityQuerySchema.parse({ window: '365d' })).toThrow();
    expect(() => ReliabilityQuerySchema.parse({ limit: 500 })).toThrow();

    expect(ReliabilitySyncRequestSchema.parse({})).toEqual({ limit: 60 });
    expect(ReliabilitySyncRequestSchema.parse({ repo: 'acme/app', limit: '15' })).toEqual({
      repo: 'acme/app',
      limit: 15,
    });
    expect(() => ReliabilitySyncRequestSchema.parse({ repo: 'invalid-repo-name' })).toThrow();
    expect(() => ReliabilitySyncRequestSchema.parse({ limit: 101 })).toThrow();
  });

  it('validates analytics, taxonomy, and sync responses including degraded unavailable state', () => {
    expect(
      FailureTaxonomyItemSchema.parse({
        failureClass: 'environment',
        count: 2,
        share: 0.5,
        topSummary: 'Missing token',
      }).count,
    ).toBe(2);

    const degraded = ReliabilityAnalyticsResponseSchema.parse({
      storageStatus: 'unavailable',
      healthState: 'degraded',
      window: '30d',
      windowStart: '2026-11-27T12:00:00.000Z',
      windowEnd: '2026-12-27T12:00:00.000Z',
      lastSyncedAt: null,
      stale: true,
      minSampleSize: 5,
      sampleSize: 0,
      repo: null,
      metrics: null,
      priorWindowMetrics: null,
      deltas: null,
      matrix: [],
      failureTaxonomy: [],
      executions: [],
    });
    expect(degraded.metrics).toBeNull();

    const syncRes = ReliabilitySyncResponseSchema.parse({
      ok: false,
      storageStatus: 'unavailable',
      healthState: 'degraded',
      syncedAt: '2026-12-27T12:00:00.000Z',
      repo: null,
      executionsSynced: 0,
      attemptsSynced: 0,
      eventsSynced: 0,
      warnings: ['documentDatabase unavailable'],
    });
    expect(syncRes.ok).toBe(false);
  });
});

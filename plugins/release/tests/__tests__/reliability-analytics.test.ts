import { describe, it, expect } from 'vitest';
import {
  classifyReliabilityFailure,
  computeReliabilityAnalytics,
  redactAndTruncateSummary,
} from '../../src/core/reliability-analytics.js';
import type {
  ReleaseAttemptRecord,
  ReleaseExecutionRecord,
} from '../../src/contracts/schema/reliability.schema.js';

function makeExecution(overrides: Partial<ReleaseExecutionRecord>): ReleaseExecutionRecord {
  const baseId = overrides.executionId ?? `exec-${Math.random().toString(36).slice(2, 8)}`;
  return {
    executionId: baseId,
    projectScope: 'root',
    provider: 'github-actions',
    repo: 'acme/service',
    externalRunId: baseId,
    workflow: 'Release workflow',
    operation: 'publish',
    track: 'npm',
    channel: 'stable',
    startedAt: '2026-12-20T10:00:00.000Z',
    completedAt: '2026-12-20T10:05:00.000Z',
    durationMs: 300_000,
    attemptCount: 1,
    firstAttemptOutcome: 'success',
    finalOutcome: 'success',
    recoveredOnRetry: false,
    isRollback: false,
    syncedAt: '2026-12-27T11:00:00.000Z',
    ...overrides,
  };
}

describe('reliability-analytics (S-461.2, S-461.3)', () => {
  // case: S-461.2
  it('returns degraded state with null metrics when storage is unavailable', () => {
    const res = computeReliabilityAnalytics({
      storageStatus: 'unavailable',
      window: '30d',
      executions: [],
      attempts: [],
      events: [],
      lastSyncedAt: null,
      now: new Date('2026-12-27T12:00:00.000Z'),
    });

    expect(res.healthState).toBe('degraded');
    expect(res.storageStatus).toBe('unavailable');
    expect(res.stale).toBe(true);
    expect(res.metrics).toBeNull();
    expect(res.priorWindowMetrics).toBeNull();
    expect(res.deltas).toBeNull();
    expect(res.sampleSize).toBe(0);
  });

  // case: S-461.2
  it('marks sampleSize < 5 as insufficient-data and flags stale when lastSyncedAt is null or > 24h', () => {
    const res = computeReliabilityAnalytics({
      storageStatus: 'available',
      window: '30d',
      executions: [
        makeExecution({ executionId: 'e1', startedAt: '2026-12-25T10:00:00.000Z' }),
        makeExecution({ executionId: 'e2', startedAt: '2026-12-26T10:00:00.000Z' }),
      ],
      attempts: [],
      events: [],
      lastSyncedAt: '2026-12-25T00:00:00.000Z', // > 24h before now
      now: new Date('2026-12-27T12:00:00.000Z'),
    });

    expect(res.healthState).toBe('insufficient-data');
    expect(res.stale).toBe(true);
    expect(res.sampleSize).toBe(2);
    expect(res.metrics?.firstPassSuccessRate).toEqual({
      value: 1,
      numerator: 2,
      denominator: 2,
    });

    const nullSync = computeReliabilityAnalytics({
      storageStatus: 'available',
      window: '7d',
      executions: [],
      attempts: [],
      events: [],
      lastSyncedAt: null,
      now: new Date('2026-12-27T12:00:00.000Z'),
    });
    expect(nullSync.stale).toBe(true);
    expect(nullSync.healthState).toBe('insufficient-data');
    expect(nullSync.metrics?.firstPassSuccessRate).toEqual({
      value: null,
      numerator: 0,
      denominator: 0,
    });
  });

  // case: S-461.3
  it('computes rates, percentiles, rollbacks, matrix, taxonomy, and prior-window deltas accurately', () => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    const executions: ReleaseExecutionRecord[] = [
      // Current 30d window (6 executions: 3 first-pass ok, 1 retry recovery, 1 hard fail, 1 rollback ok)
      makeExecution({ executionId: 'c1', startedAt: '2026-12-20T10:00:00.000Z', durationMs: 100_000, operation: 'publish', track: 'npm' }),
      makeExecution({ executionId: 'c2', startedAt: '2026-12-21T10:00:00.000Z', durationMs: 200_000, operation: 'publish', track: 'npm' }),
      makeExecution({ executionId: 'c3', startedAt: '2026-12-22T10:00:00.000Z', durationMs: 300_000, operation: 'publish', track: 'images' }),
      makeExecution({
        executionId: 'c4',
        startedAt: '2026-12-23T10:00:00.000Z',
        durationMs: 400_000,
        operation: 'publish',
        track: 'npm',
        attemptCount: 2,
        firstAttemptOutcome: 'failure',
        finalOutcome: 'success',
        recoveredOnRetry: true,
        failureClass: 'suspected-flake',
        failureSummary: 'ETIMEDOUT during registry upload',
      }),
      makeExecution({
        executionId: 'c5',
        startedAt: '2026-12-24T10:00:00.000Z',
        durationMs: 500_000,
        operation: 'verify',
        track: 'npm',
        firstAttemptOutcome: 'failure',
        finalOutcome: 'failure',
        failureClass: 'package-content',
        failureSummary: 'workspace-only dependency protocol found',
      }),
      makeExecution({
        executionId: 'c6',
        startedAt: '2026-12-25T10:00:00.000Z',
        durationMs: 150_000,
        operation: 'rollback',
        track: 'npm',
        isRollback: true,
        firstAttemptOutcome: 'success',
        finalOutcome: 'success',
      }),
      // Prior 30d window (2 executions: 1 ok, 1 fail)
      makeExecution({ executionId: 'p1', startedAt: '2026-11-15T10:00:00.000Z', durationMs: 200_000 }),
      makeExecution({
        executionId: 'p2',
        startedAt: '2026-11-18T10:00:00.000Z',
        durationMs: 600_000,
        firstAttemptOutcome: 'failure',
        finalOutcome: 'failure',
        failureClass: 'ci-infrastructure',
      }),
    ];

    const attempts: ReleaseAttemptRecord[] = [
      {
        attemptId: 'a-c4-1',
        executionId: 'c4',
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/service',
        externalRunId: 'c4',
        attempt: 1,
        status: 'completed',
        outcome: 'failure',
        startedAt: '2026-12-23T10:00:00.000Z',
        durationMs: 180_000,
        failureClass: 'suspected-flake',
        failureSummary: 'ETIMEDOUT during registry upload',
        classifierVersion: '1.0',
        syncedAt: '2026-12-27T11:00:00.000Z',
      },
    ];

    const res = computeReliabilityAnalytics({
      storageStatus: 'available',
      window: '30d',
      cfrScope: 'all',
      executions,
      attempts,
      events: [],
      lastSyncedAt: '2026-12-27T11:00:00.000Z',
      now,
    });

    expect(res.healthState).toBe('ok');
    expect(res.stale).toBe(false);
    expect(res.sampleSize).toBe(6);
    expect(res.metrics?.firstPassSuccessRate).toEqual({ value: 4 / 6, numerator: 4, denominator: 6 });
    expect(res.metrics?.effectiveSuccessRate).toEqual({ value: 5 / 6, numerator: 5, denominator: 6 });
    expect(res.metrics?.retryRecoveryRate).toEqual({ value: 1 / 2, numerator: 1, denominator: 2 });
    expect(res.metrics?.changeFailureRate).toEqual({ value: 2 / 6, numerator: 2, denominator: 6 });
    expect(res.metrics?.rollbackCount).toBe(1);
    expect(res.metrics?.rollbackSuccessRate).toEqual({ value: 1, numerator: 1, denominator: 1 });
    expect(res.metrics?.medianMs).toBe(250_000);
    expect(res.metrics?.maxMs).toBe(500_000);
    expect(res.metrics?.p95Ms).toBeGreaterThanOrEqual(400_000);

    expect(res.priorWindowMetrics?.firstPassSuccessRate).toEqual({ value: 0.5, numerator: 1, denominator: 2 });
    expect(res.deltas?.firstPassSuccessRate).toBeCloseTo(4 / 6 - 0.5, 5);

    const publishNpm = res.matrix.find((r) => r.operation === 'publish' && r.track === 'npm');
    expect(publishNpm?.sampleSize).toBe(3);
    expect(publishNpm?.recoveredCount).toBe(1);

    expect(res.failureTaxonomy).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ failureClass: 'package-content', count: 1 }),
        expect.objectContaining({ failureClass: 'suspected-flake', count: 1 }),
      ]),
    );
  });

  // case: S-461.3
  it('classifies all deterministic failure classes and redacts/truncates summaries to <= 240 chars', () => {
    expect(classifyReliabilityFailure({ error: 'EUNSUPPORTEDPROTOCOL workspace:*' }).failureClass).toBe('package-content');
    expect(classifyReliabilityFailure({ error: 'ENOSPC: no space left on device' }).failureClass).toBe('ci-infrastructure');
    expect(classifyReliabilityFailure({ error: 'Cannot connect to the Docker daemon' }).failureClass).toBe('environment');
    expect(classifyReliabilityFailure({ error: 'Approval required before promoting to stable' }).failureClass).toBe('policy-gate');
    expect(classifyReliabilityFailure({ error: 'ETIMEDOUT registry upload' }).failureClass).toBe('suspected-flake');
    expect(classifyReliabilityFailure({ error: 'Playwright test suite assertion failed in e2e' }).failureClass).toBe('test-harness');
    expect(classifyReliabilityFailure({ error: 'something completely mysterious' }).failureClass).toBe('unknown');

    const fakeGh = `ghp_${'a'.repeat(24)}`;
    const fakeNpm = `npm_${'b'.repeat(24)}`;
    const fakeBearer = `Bearer eyJ${'c'.repeat(24)}.payload.sig`;
    const leaky = `Failed with token ${fakeGh} and ${fakeNpm} and ${fakeBearer} ${'x'.repeat(280)}`;
    const safe = redactAndTruncateSummary(leaky);
    expect(safe.length).toBeLessThanOrEqual(240);
    expect(safe).not.toContain(fakeGh);
    expect(safe).not.toContain(fakeNpm);
    expect(safe).not.toContain('eyJccc');
    expect(safe).toContain('[REDACTED]');
  });

  // case: S-461.3
  it('classifies GitHub job and step signals deterministically with zero-step and step priority', () => {
    expect(
      classifyReliabilityFailure({
        failedJobs: [{ name: 'Build packages', conclusion: 'failure', stepsCount: 0 }],
      }),
    ).toMatchObject({
      failureClass: 'ci-infrastructure',
      rule: 'zero-step-runner-starvation',
      summary: 'Build packages (0 steps — runner starvation)',
    });

    expect(
      classifyReliabilityFailure({
        error: 'Build and release: Run e2e smoke check',
        failedJobs: [
          {
            name: 'Build and release',
            conclusion: 'failure',
            stepsCount: 4,
            failedStepName: 'Run e2e smoke check',
          },
        ],
      }).failureClass,
    ).toBe('test-harness');

    expect(
      classifyReliabilityFailure({
        failedJobs: [
          {
            name: 'Publish',
            conclusion: 'failure',
            stepsCount: 3,
            failedStepName: 'Deliver tarball to npm registry (HTTP 429)',
          },
        ],
      }).failureClass,
    ).toBe('environment');

    expect(
      classifyReliabilityFailure({
        failedJobs: [
          {
            name: 'Publish',
            conclusion: 'failure',
            stepsCount: 3,
            failedStepName: 'Verify provenance SHA mismatch',
          },
        ],
      }).failureClass,
    ).toBe('policy-gate');

    expect(
      classifyReliabilityFailure({
        failedJobs: [
          {
            name: 'Release CI',
            conclusion: 'failure',
            stepsCount: 5,
            failedStepName: 'pnpm typecheck and bundle',
          },
        ],
      }).failureClass,
    ).toBe('package-content');

    expect(
      classifyReliabilityFailure({
        error: 'Generic failure on attempt 1',
        failedJobs: [
          {
            name: 'Custom job',
            conclusion: 'failure',
            stepsCount: 2,
            failedStepName: 'Custom step',
          },
        ],
        recoveredOnLaterAttempt: true,
      }),
    ).toMatchObject({
      failureClass: 'suspected-flake',
      rule: 'recovered-on-retry',
    });

    expect(
      classifyReliabilityFailure({
        error: 'Generic failure',
        failedJobs: [
          {
            name: 'Custom job',
            conclusion: 'failure',
            stepsCount: 2,
            failedStepName: 'Custom step',
          },
        ],
        recoveredOnLaterAttempt: false,
      }).failureClass,
    ).toBe('unknown');
  });

  // case: S-462.3
  it('scopes changeFailureRate to production executions by default and supports all scope', () => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    const executions: ReleaseExecutionRecord[] = [
      // Production: promote success, publish stable failure (1/2 = 0.5)
      makeExecution({ executionId: 'prod-1', operation: 'promote', channel: 'stable', finalOutcome: 'success', firstAttemptOutcome: 'success' }),
      makeExecution({ executionId: 'prod-2', operation: 'publish', channel: 'stable', finalOutcome: 'failure', firstAttemptOutcome: 'failure' }),
      // Non-production: canary publish failure, verify failure, smoke success
      makeExecution({ executionId: 'non-1', operation: 'publish', channel: 'canary', finalOutcome: 'failure', firstAttemptOutcome: 'failure' }),
      makeExecution({ executionId: 'non-2', operation: 'verify', channel: 'unknown', finalOutcome: 'failure', firstAttemptOutcome: 'failure' }),
      makeExecution({ executionId: 'non-3', operation: 'smoke', channel: 'canary', finalOutcome: 'success', firstAttemptOutcome: 'success' }),
    ];

    const prodRes = computeReliabilityAnalytics({
      storageStatus: 'available',
      window: '30d',
      executions,
      attempts: [],
      events: [],
      lastSyncedAt: now.toISOString(),
      now,
    });
    expect(prodRes.cfrScope).toBe('production');
    expect(prodRes.metrics?.changeFailureRate).toEqual({
      value: 0.5,
      numerator: 1,
      denominator: 2,
    });

    const allRes = computeReliabilityAnalytics({
      storageStatus: 'available',
      window: '30d',
      cfrScope: 'all',
      executions,
      attempts: [],
      events: [],
      lastSyncedAt: now.toISOString(),
      now,
    });
    expect(allRes.cfrScope).toBe('all');
    expect(allRes.metrics?.changeFailureRate).toEqual({
      value: 3 / 5,
      numerator: 3,
      denominator: 5,
    });
  });

  // case: S-462.3
  it('computes honest healthTone thresholds from sampleSize, firstPass, and effective success rates', () => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    const makeBatch = (count: number, firstOk: number, finalOk: number) =>
      Array.from({ length: count }, (_, idx) =>
        makeExecution({
          executionId: `ht-${idx}`,
          firstAttemptOutcome: idx < firstOk ? 'success' : 'failure',
          finalOutcome: idx < finalOk ? 'success' : 'failure',
          recoveredOnRetry: idx >= firstOk && idx < finalOk,
        }),
      );

    expect(
      computeReliabilityAnalytics({
        storageStatus: 'available',
        window: '30d',
        executions: makeBatch(4, 4, 4),
        attempts: [],
        events: [],
        lastSyncedAt: now.toISOString(),
        now,
      }).healthTone,
    ).toBe('muted');

    expect(
      computeReliabilityAnalytics({
        storageStatus: 'available',
        window: '30d',
        executions: makeBatch(10, 4, 9),
        attempts: [],
        events: [],
        lastSyncedAt: now.toISOString(),
        now,
      }).healthTone,
    ).toBe('error');

    expect(
      computeReliabilityAnalytics({
        storageStatus: 'available',
        window: '30d',
        executions: makeBatch(10, 8, 6),
        attempts: [],
        events: [],
        lastSyncedAt: now.toISOString(),
        now,
      }).healthTone,
    ).toBe('error');

    expect(
      computeReliabilityAnalytics({
        storageStatus: 'available',
        window: '30d',
        executions: makeBatch(10, 7, 9),
        attempts: [],
        events: [],
        lastSyncedAt: now.toISOString(),
        now,
      }).healthTone,
    ).toBe('warning');

    expect(
      computeReliabilityAnalytics({
        storageStatus: 'available',
        window: '30d',
        executions: makeBatch(10, 9, 9),
        attempts: [],
        events: [],
        lastSyncedAt: now.toISOString(),
        now,
      }).healthTone,
    ).toBe('success');
  });
});

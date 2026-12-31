import { describe, expect, it, vi } from 'vitest';
import { InMemoryDocumentDatabase, createMockContext } from '@kb-labs/sdk/testing';
import {
  CI_SLO_SCHEMA_VERSION,
  parseCiSloSnapshot,
  type CiSloSnapshot,
} from '../../../src/contracts/index.js';
import { getLatestCiSloSummary, ingestCiSloSnapshot } from '../../../src/core/ci/slo-store.js';

function makeSnapshot(overrides: Partial<CiSloSnapshot> = {}): CiSloSnapshot {
  return {
    schemaVersion: CI_SLO_SCHEMA_VERSION,
    generatedAt: '2026-12-30T10:00:00.000Z',
    repo: 'kb-labs-team/kb-labs',
    windowDays: 7,
    overallStatus: 'GREEN',
    metrics: [
      {
        id: 'pr_small_p95_min',
        group: 'ci',
        label: 'PR (≤15 pkgs) p95 wall time',
        value: 5.2,
        unit: 'min',
        status: 'GREEN',
        target: 6,
        warn: 9,
        breach: 12,
      },
      {
        id: 'cache_usage_gb',
        group: 'resources',
        label: 'GitHub Actions cache usage (10 GB cap)',
        value: 4.1,
        unit: 'gb',
        status: 'GREEN',
        target: 5,
        warn: 6.5,
        breach: 8,
      },
    ],
    cacheUsage: { bytes: 4_402_341_478, gb: 4.1, count: 42 },
    ...overrides,
  };
}

function makeCtx(options: { db?: InMemoryDocumentDatabase; activity?: Record<string, unknown> } = {}) {
  const base = createMockContext({ cwd: '/repo/test' });
  const platform = {
    ...base.platform,
    documentDatabase: options.db,
    ...(options.activity ? { activity: options.activity } : {}),
  };
  return {
    ...base,
    tenantId: 'tenant-1',
    projectId: 'project-1',
    platform,
  } as unknown as Parameters<typeof ingestCiSloSnapshot>[0];
}

describe('ci slo-store', () => {
  it('validates kb.ci-slo-snapshot/v1 payloads', () => {
    expect(parseCiSloSnapshot(makeSnapshot()).repo).toBe('kb-labs-team/kb-labs');
    expect(() => parseCiSloSnapshot({ schemaVersion: 'wrong' })).toThrow(/Invalid CI SLO snapshot/);
  });

  it('fails closed on ingest when documentDatabase is missing and returns null on read', async () => {
    const ctx = makeCtx({ db: undefined });
    await expect(ingestCiSloSnapshot(ctx, makeSnapshot())).rejects.toMatchObject({
      code: 'KB_ADAPTER_NOT_CONFIGURED',
      statusCode: 503,
    });
    expect(await getLatestCiSloSummary(ctx)).toBeNull();
  });

  it('tracks consecutive breach counts, emits activity on >=2 consecutive breaches, and resets on GREEN', async () => {
    const db = new InMemoryDocumentDatabase();
    const createActivity = vi.fn(async () => ({ id: 'act-1', version: 1 }));
    const updateActivity = vi.fn(async () => ({ id: 'act-1', version: 2 }));
    const ctx = makeCtx({
      db,
      activity: { create: createActivity, update: updateActivity },
    });

    const breachSnap1 = makeSnapshot({
      generatedAt: '2026-12-29T10:00:00.000Z',
      overallStatus: 'BREACH',
      metrics: [
        {
          id: 'cache_usage_gb',
          group: 'resources',
          label: 'GitHub Actions cache usage (10 GB cap)',
          value: 8.7,
          unit: 'gb',
          status: 'BREACH',
          target: 5,
          warn: 6.5,
          breach: 8,
        },
      ],
    });
    const r1 = await ingestCiSloSnapshot(ctx, breachSnap1);
    expect(r1.consecutiveBreachAlerts).toEqual([]);
    expect(r1.duplicate).toBe(false);
    expect(createActivity).not.toHaveBeenCalled();

    // Duplicate ingest is idempotent and must not double-count breaches
    const r1Dup = await ingestCiSloSnapshot(ctx, breachSnap1);
    expect(r1Dup.duplicate).toBe(true);
    expect(r1Dup.consecutiveBreachAlerts).toEqual([]);
    expect(createActivity).not.toHaveBeenCalled();

    // Second consecutive breach emits attention entry
    const breachSnap2 = makeSnapshot({
      generatedAt: '2026-12-30T10:00:00.000Z',
      overallStatus: 'BREACH',
      metrics: breachSnap1.metrics,
    });
    const r2 = await ingestCiSloSnapshot(ctx, breachSnap2);
    expect(r2.consecutiveBreachAlerts).toEqual(['cache_usage_gb']);
    expect(r2.activityId).toBe('act-1');
    expect(createActivity).toHaveBeenCalledTimes(1);
    expect(updateActivity).toHaveBeenCalledTimes(1);

    const latest = await getLatestCiSloSummary(ctx);
    expect(latest?.consecutiveBreachAlerts).toEqual(['cache_usage_gb']);
    expect(latest?.metrics[0]?.consecutiveBreaches).toBe(2);

    // Out-of-order older backfill must not increment on top of newer streaks
    const olderBackfill = makeSnapshot({
      generatedAt: '2026-12-28T10:00:00.000Z',
      overallStatus: 'BREACH',
      metrics: breachSnap1.metrics,
    });
    const rOlder = await ingestCiSloSnapshot(ctx, olderBackfill);
    expect(rOlder.consecutiveBreachAlerts).toEqual([]);
    expect(createActivity).toHaveBeenCalledTimes(1);

    // Entity ref id must be sanitized (no slash)
    const createArgs = createActivity.mock.calls[0]?.[0] as { references?: Array<{ entityRef?: { kind: string; id: string } }> };
    expect(createArgs.references?.[0]?.entityRef).toEqual({
      kind: 'qa-ci-slo',
      id: 'kb-labs-team_kb-labs',
    });

    // Recovery resets consecutive breach counter and closes the open activity
    const greenSnap = makeSnapshot({
      generatedAt: '2026-12-31T10:00:00.000Z',
      overallStatus: 'GREEN',
    });
    const r3 = await ingestCiSloSnapshot(ctx, greenSnap);
    expect(r3.consecutiveBreachAlerts).toEqual([]);
    expect(updateActivity).toHaveBeenCalledTimes(2);
    expect(updateActivity.mock.calls[1]?.[0]).toMatchObject({
      id: 'act-1',
      patch: { status: 'completed' },
    });
    const latestAfter = await getLatestCiSloSummary(ctx);
    expect(latestAfter?.metrics.find((m) => m.id === 'cache_usage_gb')?.consecutiveBreaches).toBe(0);
  });
});

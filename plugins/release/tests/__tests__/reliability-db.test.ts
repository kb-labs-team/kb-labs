import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createInMemoryReleaseDb } from './helpers/in-memory-db.js';
import {
  buildAttemptKey,
  buildExecutionKey,
  listReliabilityLedger,
  upsertReleaseAttempts,
  upsertReleaseEvents,
  upsertReleaseExecutions,
} from '../../src/core/reliability-db.js';
import { manifest } from '../../src/manifest.js';
import { RELIABILITY_COLLECTIONS } from '../../src/contracts/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const root = join(tmpdir(), `kb-rel-ledger-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

describe('reliability-db canonical ledger (S-461.1, S-461.2)', () => {
  // case: S-461.1
  it('preserves attempt #1 failure and attempt #2 recovery separately and upserts idempotently', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const syncedAt = '2026-12-27T12:00:00.000Z';

    const executionId = buildExecutionKey({
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/demo-app',
      externalRunId: '9001',
    });

    const attempt1Id = buildAttemptKey({
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/demo-app',
      externalRunId: '9001',
      attempt: 1,
    });

    const attempt2Id = buildAttemptKey({
      projectScope: 'root',
      provider: 'github-actions',
      repo: 'acme/demo-app',
      externalRunId: '9001',
      attempt: 2,
    });

    expect(attempt1Id).not.toBe(attempt2Id);

    const execution = {
      executionId,
      projectScope: 'root',
      provider: 'github-actions' as const,
      repo: 'acme/demo-app',
      externalRunId: '9001',
      workflow: 'Publish packages',
      operation: 'publish' as const,
      track: 'npm' as const,
      channel: 'canary' as const,
      version: '1.2.0-canary.1',
      commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
      runUrl: 'https://github.com/acme/demo-app/actions/runs/9001',
      startedAt: '2026-12-26T10:00:00.000Z',
      completedAt: '2026-12-26T10:12:00.000Z',
      durationMs: 720_000,
      attemptCount: 2,
      firstAttemptOutcome: 'failure' as const,
      finalOutcome: 'success' as const,
      recoveredOnRetry: true,
      isRollback: false,
      failureClass: 'suspected-flake' as const,
      failureSummary: 'Transient network error (ETIMEDOUT) on attempt 1',
      syncedAt,
    };

    const attempts = [
      {
        attemptId: attempt1Id,
        executionId,
        projectScope: 'root',
        provider: 'github-actions' as const,
        repo: 'acme/demo-app',
        externalRunId: '9001',
        attempt: 1,
        status: 'completed',
        outcome: 'failure' as const,
        startedAt: '2026-12-26T10:00:00.000Z',
        completedAt: '2026-12-26T10:05:00.000Z',
        durationMs: 300_000,
        failureClass: 'suspected-flake' as const,
        failureRule: 'transient-network',
        failureSummary: 'Transient network error (ETIMEDOUT) on attempt 1',
        classifierVersion: '1.0',
        syncedAt,
      },
      {
        attemptId: attempt2Id,
        executionId,
        projectScope: 'root',
        provider: 'github-actions' as const,
        repo: 'acme/demo-app',
        externalRunId: '9001',
        attempt: 2,
        status: 'completed',
        outcome: 'success' as const,
        startedAt: '2026-12-26T10:07:00.000Z',
        completedAt: '2026-12-26T10:12:00.000Z',
        durationMs: 300_000,
        classifierVersion: '1.0',
        syncedAt,
      },
    ];

    const events = [
      {
        eventId: 'evt-1',
        executionId,
        projectScope: 'root',
        provider: 'github-actions' as const,
        repo: 'acme/demo-app',
        externalRunId: '9001',
        attempt: 1,
        kind: 'attempt_failed' as const,
        occurredAt: '2026-12-26T10:05:00.000Z',
        summary: 'Attempt 1 failed: ETIMEDOUT',
        syncedAt,
      },
      {
        eventId: 'evt-2',
        executionId,
        projectScope: 'root',
        provider: 'github-actions' as const,
        repo: 'acme/demo-app',
        externalRunId: '9001',
        attempt: 2,
        kind: 'succeeded' as const,
        occurredAt: '2026-12-26T10:12:00.000Z',
        summary: 'Attempt 2 succeeded after retry',
        syncedAt,
      },
    ];

    // Write twice to prove idempotent upsert without duplicates
    await upsertReleaseExecutions({ repoRoot, db }, [execution]);
    await upsertReleaseAttempts({ repoRoot, db }, attempts);
    await upsertReleaseEvents({ repoRoot, db }, events);

    await upsertReleaseExecutions({ repoRoot, db }, [{ ...execution, syncedAt: '2026-12-27T13:00:00.000Z' }]);
    await upsertReleaseAttempts({ repoRoot, db }, attempts);
    await upsertReleaseEvents({ repoRoot, db }, events);

    const ledger = await listReliabilityLedger({ repoRoot, db });
    expect(ledger.storageStatus).toBe('available');
    expect(ledger.executions).toHaveLength(1);
    expect(ledger.executions[0]?.recoveredOnRetry).toBe(true);
    expect(ledger.executions[0]?.firstAttemptOutcome).toBe('failure');
    expect(ledger.executions[0]?.finalOutcome).toBe('success');
    expect(ledger.executions[0]?.attemptCount).toBe(2);
    expect(ledger.attempts).toHaveLength(2);
    expect(ledger.attempts.map((a) => [a.attempt, a.outcome])).toEqual([
      [1, 'failure'],
      [2, 'success'],
    ]);
    expect(ledger.events).toHaveLength(2);
    expect(ledger.lastSyncedAt).toBe('2026-12-27T13:00:00.000Z');
  });

  // case: S-461.2
  it('returns storageStatus unavailable and NEVER writes or reads registry-cache.json when DB is absent', async () => {
    const repoRoot = makeTempRoot();
    const res = await listReliabilityLedger({ repoRoot, db: null });
    expect(res.storageStatus).toBe('unavailable');
    expect(res.executions).toEqual([]);
    expect(res.attempts).toEqual([]);
    expect(res.events).toEqual([]);
    expect(res.lastSyncedAt).toBeNull();
    expect(existsSync(join(repoRoot, '.kb/release/registry-cache.json'))).toBe(false);
  });

  // case: S-461.1
  it('declares all three reliability collections in manifest permissions', () => {
    const docPerm = (
      manifest.permissions as {
        platform?: { database?: { document?: { owns?: string[] } } };
      }
    ).platform?.database?.document?.owns;

    expect(docPerm).toEqual(
      expect.arrayContaining([
        RELIABILITY_COLLECTIONS.executions,
        RELIABILITY_COLLECTIONS.attempts,
        RELIABILITY_COLLECTIONS.events,
      ]),
    );
  });

  // case: S-462.2
  it('uses a single bulk find per batch instead of N+1 queries and skips unchanged rows', async () => {
    const repoRoot = makeTempRoot();
    const rawDb = createInMemoryReleaseDb();
    let findCalls = 0;
    let updateCalls = 0;
    let insertCalls = 0;
    const db = {
      ...rawDb,
      find: async (...args: Parameters<typeof rawDb.find>) => {
        findCalls += 1;
        return rawDb.find(...args);
      },
      updateById: async (...args: Parameters<typeof rawDb.updateById>) => {
        updateCalls += 1;
        return rawDb.updateById(...args);
      },
      insertOne: async (...args: Parameters<typeof rawDb.insertOne>) => {
        insertCalls += 1;
        return rawDb.insertOne(...args);
      },
    };

    const records = Array.from({ length: 10 }, (_, idx) => ({
      executionId: buildExecutionKey({
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/demo',
        externalRunId: String(5000 + idx),
      }),
      projectScope: 'root',
      provider: 'github-actions' as const,
      repo: 'acme/demo',
      externalRunId: String(5000 + idx),
      workflow: 'Release',
      operation: 'publish' as const,
      track: 'platform' as const,
      channel: 'stable' as const,
      runUrl: `https://github.com/acme/demo/actions/runs/${5000 + idx}`,
      startedAt: '2026-12-26T10:00:00.000Z',
      attemptCount: 1,
      firstAttemptOutcome: 'success' as const,
      finalOutcome: 'success' as const,
      recoveredOnRetry: false,
      isRollback: false,
      syncedAt: '2026-12-27T12:00:00.000Z',
    }));

    await upsertReleaseExecutions({ repoRoot, db }, records);
    expect(findCalls).toBe(1);
    expect(insertCalls).toBe(10);
    expect(updateCalls).toBe(0);

    // Re-upsert identical rows with a newer syncedAt — 1 bulk find and 1 timestamp touch only.
    findCalls = 0;
    insertCalls = 0;
    updateCalls = 0;
    await upsertReleaseExecutions(
      { repoRoot, db },
      records.map((r) => ({ ...r, syncedAt: '2026-12-27T12:05:00.000Z' })),
    );
    expect(findCalls).toBe(1);
    expect(insertCalls).toBe(0);
    expect(updateCalls).toBe(1);
  });
});

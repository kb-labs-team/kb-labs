import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMockContext } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/sdk';
import { createInMemoryReleaseDb } from '../helpers/in-memory-db.js';

let activeRepoRoot = '';
let activeDb: IDocumentDatabase | undefined;
let activeConfig: Record<string, unknown> | undefined;

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useDocumentDatabase: vi.fn(() => activeDb),
    useConfig: vi.fn(async () => activeConfig),
  };
});

import reliabilityHandler from '../../../src/rest/handlers/reliability-handler.js';
import { upsertReleaseAttempts, upsertReleaseExecutions } from '../../../src/core/reliability-db.js';

const tempDirs: string[] = [];

afterEach(() => {
  activeDb = undefined;
  activeConfig = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-rest-rel-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

describe('GET /reliability handler (S-465.2, S-465.3)', () => {
  // case: S-465.2
  it('returns honest degraded state with null metrics when documentDatabase is unavailable', async () => {
    const root = makeRoot();
    activeDb = undefined;
    activeConfig = { repository: 'acme/demo' };

    const ctx = createMockContext({ cwd: root });
    const res = await reliabilityHandler.execute(ctx as never, { query: { window: '30d' } } as never);

    expect(res.storageStatus).toBe('unavailable');
    expect(res.healthState).toBe('degraded');
    expect(res.metrics).toBeNull();
    expect(res.sampleSize).toBe(0);
    expect(res.repo).toBe('acme/demo');
  });

  // case: S-465.3
  it('aggregates executions and filters by channel, operation, and track from query params', async () => {
    const root = makeRoot();
    const db = createInMemoryReleaseDb();
    activeDb = db;
    activeConfig = { repository: 'acme/demo' };

    const nowIso = new Date().toISOString();
    await upsertReleaseExecutions({ repoRoot: root, db }, [
      {
        executionId: 'exec_1',
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/demo',
        externalRunId: '101',
        operation: 'publish',
        track: 'npm',
        channel: 'canary',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 60_000,
        attemptCount: 1,
        firstAttemptOutcome: 'success',
        finalOutcome: 'success',
        recoveredOnRetry: false,
        isRollback: false,
        syncedAt: nowIso,
      },
      {
        executionId: 'exec_2',
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/demo',
        externalRunId: '102',
        operation: 'promote',
        track: 'platform',
        channel: 'stable',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 120_000,
        attemptCount: 2,
        firstAttemptOutcome: 'failure',
        finalOutcome: 'success',
        recoveredOnRetry: true,
        isRollback: false,
        failureClass: 'ci-infrastructure',
        failureSummary: 'Runner lost',
        syncedAt: nowIso,
      },
    ]);
    await upsertReleaseAttempts({ repoRoot: root, db }, [
      {
        attemptId: 'att_1',
        executionId: 'exec_1',
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/demo',
        externalRunId: '101',
        attempt: 1,
        status: 'completed',
        outcome: 'success',
        startedAt: nowIso,
        completedAt: nowIso,
        classifierVersion: '1',
        syncedAt: nowIso,
      },
    ]);

    const ctx = createMockContext({ cwd: root });
    const filtered = await reliabilityHandler.execute(
      ctx as never,
      { query: { window: '30d', channel: 'canary', operation: 'publish', track: 'npm' } } as never,
    );

    expect(filtered.storageStatus).toBe('available');
    expect(filtered.sampleSize).toBe(1);
    expect(filtered.executions.map((e) => e.executionId)).toEqual(['exec_1']);
    expect(filtered.metrics?.firstPassSuccessRate).toEqual({
      value: 1,
      numerator: 1,
      denominator: 1,
    });
  });

  it('rejects invalid query windows', async () => {
    const root = makeRoot();
    activeDb = createInMemoryReleaseDb();
    const ctx = createMockContext({ cwd: root });

    await expect(
      reliabilityHandler.execute(ctx as never, { query: { window: '1000d' } } as never),
    ).rejects.toThrow();
  });
});
